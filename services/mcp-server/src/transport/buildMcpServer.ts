import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AuthContext } from "../auth/authValidator.js";
import { generateCorrelationId, createAuditLogger } from "../middleware/gate.js";
import { enforceRateLimit, type RateLimitResult } from "../middleware/rateLimiter.js";
import { logToolCall } from "../modules/ledger.js";
import { traceToolCall } from "../modules/trace.js";
import { generateSpanId } from "../utils/trace.js";
import { TOOL_DEFINITIONS, TOOL_HANDLERS } from "../tools.js";
import { resolveToolAlias } from "../tools/tool-aliases.js";
import { checkSessionCompliance, resetTransportCompliance } from "../middleware/sessionCompliance.js";
import { checkPricing } from "../middleware/pricingEnforce.js";
import { checkCircuitBreaker } from "../middleware/circuitBreaker.js";
import { incrementUsage, incrementSeatUsage } from "../middleware/usage.js";
import { logDenial, denialPrincipal } from "../auth/denialLog.js";
import { credentialPrincipal } from "../auth/ownerAuthz.js";
import { touchProgramLastSeen } from "../modules/liveness.js";
import { handleMcpPost } from "./handleMcpPost.js";

/** The /v1/mcp Server for one POST. `authContext` is the caller of that POST; `onRateLimit` receives its limit state. */
export function buildMcpServer(authContext: AuthContext, onRateLimit: (result: RateLimitResult) => void): Server {
  // Create MCP server
  const server = new Server(
    { name: "cachebash-mcp", version: "2.0.0" },
    { capabilities: { tools: {} } }
  );

  // G-2: Per-tier tools/list topology hiding.
  // Every key sees only the tools whose capability it holds by name (RD-5 PR-N).
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const auth = authContext as AuthContext | null;
    if (!auth) {
      return { tools: TOOL_DEFINITIONS };
    }
    const { filterToolsByCapabilities } = await import("../middleware/capabilities.js");
    return { tools: filterToolsByCapabilities(TOOL_DEFINITIONS, auth.capabilities) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    const sessionId = extra?.sessionId;
    const auth = authContext as AuthContext | null;
    const correlationId = generateCorrelationId();
    const audit = createAuditLogger(correlationId, auth?.userId || "unknown");
    const startTime = Date.now();

    if (!auth) {
      return { content: [{ type: "text", text: "Error: Not authenticated." }], isError: true };
    }

    console.log(`[TENANT] Tool=${name} userId=${auth.userId} programId=${auth.keyProgramId}`);

    // Per-key + per-tenant + per-tool rate limiting (tier-aware sliding window)
    const rateResult = enforceRateLimit(auth.userId, auth.apiKeyHash, name, auth.rateLimitTier, credentialPrincipal(auth));
    if (sessionId) onRateLimit(rateResult);
    if (!rateResult.allowed) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            error: "RATE_LIMIT_EXCEEDED",
            message: `Rate limit exceeded. Retry after ${rateResult.retryAfter} seconds.`,
            tier: rateResult.tier,
            retryAfter: rateResult.retryAfter,
            limit: rateResult.limit,
            remaining: 0,
            resetAt: rateResult.resetAt.toISOString(),
            scope: rateResult.scope,
          }),
        }],
        isError: true,
      };
    }
    // Phase 4: Capability gate
    const { checkToolCapability } = await import("../middleware/capabilities.js");
    const capCheck = checkToolCapability(name, auth.capabilities);
    if (!capCheck.allowed) {
      audit.error(name, `Insufficient capability: requires "${capCheck.required}"`, { tool: name, programId: auth.keyProgramId, source: auth.keyProgramId, endpoint: "mcp" });
      logDenial({ principal: denialPrincipal(auth), tool: name, subject: null, code: "MISSING_CAPABILITY" });
      return { content: [{ type: "text", text: `Insufficient capability: ${name} requires "${capCheck.required}" but key has [${auth.capabilities.join(", ")}]` }], isError: true };
    }
    // Liveness: an authenticated, rate-allowed, capability-allowed call proves the key's program is active.
    touchProgramLastSeen(auth.userId, auth.keyProgramId);

    // WS-3: Boundary circuit breaker — server-measured mutation ceilings, fail-closed.
    // No-op (and no Firestore read) for read-only tools; only mutating calls pay this cost.
    const breakerResult = await checkCircuitBreaker(auth, name);
    if (!breakerResult.allowed) {
      audit.error(name, `${breakerResult.code}: ${breakerResult.message}`, { tool: name, programId: auth.keyProgramId, source: auth.keyProgramId, endpoint: "mcp" });
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            error: breakerResult.code,
            message: breakerResult.message,
            retryAfterMs: breakerResult.retryAfterMs,
          }),
        }],
        isError: true,
      };
    }

    // OAuth scope enforcement — only applies to OAuth tokens
    if (auth.oauthScopes) {
      const { checkToolScope } = await import("../oauth/scopes.js");
      const scopeError = checkToolScope(name, auth.oauthScopes);
      if (scopeError) {
        audit.error(name, scopeError, { tool: name, programId: auth.keyProgramId, source: auth.keyProgramId, endpoint: "mcp" });
        return { content: [{ type: "text", text: JSON.stringify({ error: "insufficient_scope", error_description: scopeError }) }], isError: true };
      }
    }

    let complianceWarning: string | undefined;
    try {
      const complianceResult = await checkSessionCompliance(auth, name, (args || {}) as Record<string, unknown>, {
        sessionId,
        endpoint: "mcp",
      });
      if (!complianceResult.allowed) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: false,
              error: complianceResult.reason,
              code: complianceResult.code,
            }),
          }],
          isError: true,
        };
      }
      complianceWarning = complianceResult.warning;
    } catch (err) {
      console.error("[Compliance] Check failed, failing open:", err);
    }

    let pricingWarning: string | undefined;
    try {
      const pricingResult = await checkPricing(auth, name);
      if (!pricingResult.allowed) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: false,
              error: pricingResult.reason,
              code: "PRICING_LIMIT_REACHED",
            }),
          }],
          isError: true,
        };
      }
      pricingWarning = pricingResult.warning;
    } catch (err) {
      console.error("[Pricing] Check failed, failing open:", err);
    }

    // Agent Trace L1: auto-inject trace context on every tool call
    const tracedArgs = Object.assign({}, args || {}, {
      traceId: (args as Record<string, unknown>)?.traceId || generateSpanId(),
      spanId: generateSpanId(),
    });

    const canonicalName = resolveToolAlias(name);
    const handler = TOOL_HANDLERS[canonicalName];
    if (!handler) {
      return { content: [{ type: "text", text: `Unknown tool: ${name}${name !== canonicalName ? ` (resolved to ${canonicalName})` : ""}` }], isError: true };
    }

    try {
      const result = await handler(auth, tracedArgs);
      if ((complianceWarning || pricingWarning) && result?.content?.[0]?.text) {
        try {
          const parsed = JSON.parse(result.content[0].text);
          if (complianceWarning) parsed._compliance = { warning: complianceWarning };
          if (pricingWarning) parsed._pricing = { warning: pricingWarning };
          result.content[0].text = JSON.stringify(parsed);
        } catch {
          // Not JSON payload; skip warning injection.
        }
      }
      // Usage counters (fire-and-forget)
      incrementUsage(auth.userId, "total_tool_calls");
      if (auth.seatId) incrementSeatUsage(auth.userId, auth.seatId, "total_tool_calls");
      if (name === "create_task") incrementUsage(auth.userId, "tasks_created");
      if (name === "send_message") incrementUsage(auth.userId, "messages_sent");
      if (name === "create_session") {
        incrementUsage(auth.userId, "sessions_started");
        // Reset compliance for this MCP transport session so a DEREZED
        // session can start fresh without requiring a new MCP connection
        if (sessionId) resetTransportCompliance(auth.userId, sessionId);
      }

      logToolCall(auth.userId, name, credentialPrincipal(auth), "mcp", sessionId, Date.now() - startTime, true);
      traceToolCall(auth.userId, name, credentialPrincipal(auth), "mcp", sessionId, tracedArgs,
        JSON.stringify(result).substring(0, 500), Date.now() - startTime, true);
      audit.log(name, { tool: name, programId: auth.keyProgramId, source: auth.keyProgramId, endpoint: "mcp" });
      return result;
    } catch (err) {
      logToolCall(auth.userId, name, credentialPrincipal(auth), "mcp", sessionId, Date.now() - startTime, false,
        err instanceof Error ? err.message : String(err));
      traceToolCall(auth.userId, name, credentialPrincipal(auth), "mcp", sessionId, tracedArgs,
        "", Date.now() - startTime, false, err instanceof Error ? err.message : String(err));
      audit.error(name, err instanceof Error ? err.message : String(err), { tool: name, programId: auth.keyProgramId, source: auth.keyProgramId, endpoint: "mcp" });
      return { content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  });

  return server;
}

/** /v1/mcp: the response of one request plus the headers to write with it. */
export async function handleMainMcpRequest(
  request: Request,
  auth: AuthContext
): Promise<{ response: Response; headers: Record<string, string> }> {
  const mcpSessionId = request.headers.get("mcp-session-id");
  let rl: RateLimitResult | undefined;
  const response = await handleMcpPost(request, auth, (a) => buildMcpServer(a, (result) => { rl = result; }));

  // Inject rate limit headers (SPEC 2)
  const headers: Record<string, string> = Object.fromEntries(response.headers.entries());
  if (mcpSessionId && rl) {
    headers["X-RateLimit-Limit"] = String(rl.limit);
    headers["X-RateLimit-Remaining"] = String(rl.remaining);
    headers["X-RateLimit-Reset"] = String(Math.ceil(rl.resetAt.getTime() / 1000));
  }
  return { response, headers };
}
