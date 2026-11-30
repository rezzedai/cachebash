import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CustomHTTPTransport, requestIds } from "./CustomHTTPTransport.js";
import { SessionManager } from "./SessionManager.js";
import { emitEvent } from "../modules/events.js";
import { TransportConfig, ParsedRequest, TransportResponse, SessionInfo } from "./types.js";
import { parseJsonBody, isInitializeRequest } from "./MessageParser.js";
import {
  jsonResponse,
  jsonRpcError,
  unauthorizedResponse,
  internalErrorResponse,
} from "./ResponseBuilder.js";
import { validateRequestHeaders } from "../security/dns-rebinding.js";
import { FieldValue } from "firebase-admin/firestore";
import type { AuthContext } from "../auth/authValidator.js";
import { credentialPrincipal } from "../auth/ownerAuthz.js";

/** SESSION_DEATH dedupe: one event per invalid session id per process per hour, so the metric counts sessions, not requests. */
const SESSION_DEATH_TTL_MS = 60 * 60 * 1000;
const SESSION_DEATH_MAX_ENTRIES = 10_000;
const sessionDeathSeen = new Map<string, number>();

function shouldEmitSessionDeath(userId: string, sessionId: string, now = Date.now()): boolean {
  const key = `${userId}:${sessionId}`;
  const seenAt = sessionDeathSeen.get(key);
  if (seenAt !== undefined && now - seenAt < SESSION_DEATH_TTL_MS) return false;
  if (sessionDeathSeen.size >= SESSION_DEATH_MAX_ENTRIES) {
    for (const [k, t] of sessionDeathSeen) {
      if (now - t >= SESSION_DEATH_TTL_MS) sessionDeathSeen.delete(k);
    }
    // Still full of live entries: drop the oldest (Map iterates in insertion order).
    if (sessionDeathSeen.size >= SESSION_DEATH_MAX_ENTRIES) {
      const oldest = sessionDeathSeen.keys().next().value;
      if (oldest !== undefined) sessionDeathSeen.delete(oldest);
    }
  }
  sessionDeathSeen.delete(key);
  sessionDeathSeen.set(key, now);
  return true;
}

/** Telemetry must not throw: an empty keyProgramId reads as "unknown" here. */
function telemetryPrincipal(auth: AuthContext): string {
  try {
    return credentialPrincipal(auth);
  } catch {
    return "unknown";
  }
}

export const MCP_TRANSPORT_CONFIG: TransportConfig = {
  sessionTimeout: 60 * 60 * 1000,
  enableDnsRebindingProtection: false,
  strictAcceptHeader: false,
  responseQueueTimeout: 120_000,
};

/** Makes the Server that answers one POST, bound to that POST's auth context. */
export type ServerBuilder = (auth: AuthContext) => Server;

/** HTTP entry of an MCP endpoint (POST, DELETE and the 405 methods). */
export async function handleMcpPost(
  request: Request,
  authContext: AuthContext | undefined,
  build: ServerBuilder,
  config: TransportConfig = MCP_TRANSPORT_CONFIG
): Promise<Response> {
  try {
    const parsed = await parseRequest(request);
    const headerCheck = validateHeaders(config, parsed);
    if (!headerCheck.valid) return toResponse(headerCheck.response!);

    switch (parsed.method) {
      case "POST":
        return await handlePost(config, parsed, build, authContext);
      case "DELETE":
        return await handleDelete(config, parsed, authContext);
      case "GET":
        // MCP Streamable HTTP spec: clients send GET with Accept: text/event-stream
        // to open an SSE stream. We don't support SSE — return 405 so the client
        // skips SSE gracefully. Returning 200 with JSON here causes the client to
        // hang trying to parse JSON as an SSE event stream.
        return new Response(null, {
          status: 405,
          headers: { Allow: "POST, DELETE" },
        });
      default:
        return new Response(null, {
          status: 405,
          headers: { Allow: "POST, DELETE" },
        });
    }
  } catch (error) {
    // A TypeError here comes from a body of the wrong shape, or from a defect of ours. Its text can hold the body,
    // so it is neither sent nor logged: the log gets the name and the frames.
    if (error instanceof TypeError) console.error(`[Transport] ${error.name}\n${frames(error)}`);
    return toResponse(internalErrorResponse(error instanceof TypeError ? "Internal error" : error instanceof Error ? error.message : String(error)));
  }
}

/** The "at ..." lines of a stack. The message is cut out first, since one of its lines can look like a frame. */
function frames(error: Error): string {
  const stack = error.stack ?? "";
  const at = stack.indexOf(error.message);
  if (at === -1) return "";
  return stack.slice(at + error.message.length).split("\n").filter((line) => line.trimStart().startsWith("at ")).join("\n");
}

async function connectOne(
  config: TransportConfig,
  sessionId: string,
  build: ServerBuilder,
  auth: AuthContext
): Promise<CustomHTTPTransport> {
  const transport = new CustomHTTPTransport(sessionId, config.responseQueueTimeout || 2000);
  await build(auth).connect(transport);
  return transport;
}

async function parseRequest(request: Request): Promise<ParsedRequest> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
  let body: string | null = null;
  if (request.method === "POST") body = await request.text() || null;
  return {
    method: request.method,
    sessionId: headers["mcp-session-id"],
    contentType: headers["content-type"],
    accept: headers["accept"],
    host: headers["host"],
    origin: headers["origin"],
    body,
    headers,
  };
}

function validateHeaders(config: TransportConfig, parsed: ParsedRequest): { valid: boolean; response?: TransportResponse } {
  if (config.enableDnsRebindingProtection) {
    const dns = validateRequestHeaders(parsed.host, parsed.origin, config.allowedOrigins);
    if (!dns.valid) return { valid: false, response: unauthorizedResponse(dns.error!) };
  }
  if (parsed.method === "POST" && !parsed.contentType?.includes("application/json")) {
    return { valid: false, response: jsonRpcError(-32600, "Content-Type must be application/json", null) };
  }
  return { valid: true };
}

async function handlePost(
  config: TransportConfig,
  parsed: ParsedRequest,
  build: ServerBuilder,
  authContext?: AuthContext
): Promise<Response> {
  if (!authContext) return toResponse(unauthorizedResponse("Missing authentication"));

  const parseResult = parseJsonBody(parsed.body);
  if (!parseResult.success) {
    return toResponse(jsonRpcError(parseResult.error!.code, parseResult.error!.message, null));
  }

  const messages = Array.isArray(parseResult.message) ? parseResult.message : [parseResult.message!];
  const hasInit = messages.some((m) => isInitializeRequest(m));

  const sessionManager = new SessionManager(config.sessionTimeout);
  let session: SessionInfo;
  if (hasInit) {
    if (parsed.sessionId) {
      return toResponse(jsonRpcError(-32600, "Initialize must not include Mcp-Session-Id", null));
    }
    session = await sessionManager.createSession(authContext.userId, authContext);
  } else {
    if (!parsed.sessionId) {
      return toResponse(jsonRpcError(-32600, "Mcp-Session-Id header is required", null));
    }
    const validation = await sessionManager.validateSession(parsed.sessionId, authContext.userId);
    if (!validation.valid) {
      // Emit session death telemetry (keep for monitoring)
      if (shouldEmitSessionDeath(authContext.userId, parsed.sessionId)) {
        emitEvent(authContext.userId, {
          event_type: "SESSION_DEATH",
          session_id: parsed.sessionId,
          program_id: telemetryPrincipal(authContext),
        });
      }
      console.warn(`[Transport] Session ${parsed.sessionId} invalid but proceeding with Bearer auth`);
      // DO NOT return error — auth comes from Bearer token, not session state
    }
    session = validation.session || { sessionId: parsed.sessionId, userId: authContext.userId, lastActivity: Date.now(), createdAt: Date.now() };

  // Heartbeat recognition: notifications/heartbeat refreshes session, returns immediately
  const isHeartbeat = messages.every((m: any) => m.method === "notifications/heartbeat");
  if (isHeartbeat) {
    // Update Firestore sessions document lastHeartbeat to prevent false stale session detection
    const db = (await import("../firebase/client.js")).getFirestore();
    const admin = await import("firebase-admin");
    await db.doc(`tenants/${authContext.userId}/sessions/${session.sessionId}`).update({
      lastHeartbeat: FieldValue.serverTimestamp(),
    }).catch((err) => {
      // Session may not exist in sessions collection (e.g., MCP client without Grid program)
      // This is not an error — only Grid programs create entries in the sessions collection
      console.debug(`[Heartbeat] Session ${session.sessionId} not in sessions collection (expected for non-Grid MCP clients)`);
    });
    return new Response(null, { status: 204, headers: { "Mcp-Session-Id": session.sessionId } });
  }

  // Notification recognition: messages without an `id` field are fire-and-forget per JSON-RPC spec.
  // Accept immediately with 202, dispatch async. No response expected by the client.
  const allNotifications = messages.every((m: any) => !("id" in m));
  if (allNotifications) {
    const transport = await connectOne(config, session.sessionId, build, authContext);
    await transport.deliver(messages);
    return new Response(null, { status: 202, headers: { "Mcp-Session-Id": session.sessionId } });
  }
  }

  // One transport and one Server for this POST. Both hold this caller's context only and are closed when it ends.
  const sid = session.sessionId;
  const transport = await connectOne(config, sid, build, authContext);
  if (requestIds(messages).length === 0) {
    await transport.deliver(messages);
    return new Response(null, { status: 202, headers: { "Mcp-Session-Id": sid } });
  }
  const responses = await transport.handleRequest(messages);

  if (responses.length === 0) {
    return new Response(null, { status: 204, headers: { "Mcp-Session-Id": sid } });
  }
  const payload = responses.length === 1 ? responses[0] : responses;
  return toResponse(jsonResponse(payload, 200, sid));
}

async function handleDelete(
  config: TransportConfig,
  parsed: ParsedRequest,
  authContext?: AuthContext
): Promise<Response> {
  if (!authContext) return toResponse(unauthorizedResponse("Missing authentication"));
  if (!parsed.sessionId) {
    return toResponse(jsonRpcError(-32600, "Mcp-Session-Id header is required", null));
  }
  // Emit session ended telemetry
  emitEvent(authContext.userId, {
    event_type: "SESSION_ENDED",
    session_id: parsed.sessionId,
    program_id: telemetryPrincipal(authContext),
  });
  await new SessionManager(config.sessionTimeout).deleteSession(parsed.sessionId, authContext.userId);
  return new Response(null, { status: 200, headers: { "Content-Type": "application/json" } });
}

function toResponse(tr: TransportResponse): Response {
  return new Response(tr.body, { status: tr.status, headers: tr.headers });
}
