#!/usr/bin/env node

/**
 * CacheBash MCP Server v2 — Slim entry point.
 * Tool registration, HTTP routing, server startup.
 */

import http from "http";
import { initializeFirebase, getFirestore } from "./firebase/client.js";
import { validateAuth, TenantResolutionError, type AuthContext } from "./auth/authValidator.js";
import { checkAuthRateLimit, cleanupRateLimits, loadAuthCounters } from "./middleware/rateLimiter.js";
import { cleanupExpiredRelayMessages } from "./modules/relay.js";
import { handleIsoRequest } from "./iso/isoServer.js";
import { handleMainMcpRequest } from "./transport/buildMcpServer.js";
import { createRestRouter } from "./transport/rest.js";
import { handleGithubWebhook } from "./modules/github-webhook.js";
import { SessionManager } from "./transport/SessionManager.js";
import { emitEvent } from "./modules/events.js";
import { reconcileGitHub } from "./modules/github-reconcile.js";
import { detectStaleSessions } from "./modules/stale-session-detector.js";
import { getBuildIdentity } from "./utils/buildInfo.js";
import { executeSchedulesForUser } from "./modules/schedule-executor.js";
import { handleOAuthMetadata, handleOAuthProtectedResource } from "./oauth/metadata.js";
import { handleOAuthRegister, cleanupDcrRateLimits } from "./oauth/register.js";
import { handleOAuthAuthorize, cleanupOAuthRateLimits } from "./oauth/authorize.js";
import { handleOAuthConsent } from "./oauth/consent.js";
import { handleOAuthCallback } from "./oauth/callback.js";
import { handleOAuthToken, cleanupCcRateLimits } from "./oauth/token.js";
import { handleOAuthRevoke } from "./oauth/revoke.js";
import { handleServiceAccounts } from "./oauth/serviceAccounts.js";
import { validateOidcToken } from "./auth/oidcValidator.js";
import { FieldValue, Timestamp } from "firebase-admin/firestore";

import { credentialPrincipal } from "./auth/ownerAuthz.js";
const SESSION_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024; // 64KB body limit
const PORT = parseInt(process.env.PORT || "3001", 10);

// Session manager for lifecycle tracking (audit trail, not auth)
const sessionManager = new SessionManager(SESSION_TIMEOUT_MS);

function extractBearerToken(header: string | undefined): string | null {
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

function sendJson(res: http.ServerResponse, status: number, data: object): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

/**
 * validateAuth that answers a failed tenant lookup itself: 503 "tenant resolution failed", retryable.
 * Returns `denied: true` when the response is already sent. Never falls back to the raw uid.
 */
async function authenticate(token: string, res: http.ServerResponse): Promise<{ auth: AuthContext | null; denied: boolean }> {
  try {
    return { auth: await validateAuth(token), denied: false };
  } catch (err) {
    if (!(err instanceof TenantResolutionError)) throw err;
    res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "5" });
    res.end(JSON.stringify({ error: "tenant resolution failed", retryable: true }));
    return { auth: null, denied: true };
  }
}

async function nodeToWebRequest(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Request> {
  const protocol = (req.socket as any).encrypted ? "https" : "http";
  const host = req.headers.host || "localhost";
  const url = `${protocol}://${host}${req.url}`;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      req.destroy();
      throw new Error(`Request body exceeds ${maxBytes} byte limit`);
    }
    chunks.push(Buffer.from(chunk));
  }
  const body = chunks.length > 0 ? Buffer.concat(chunks) : null;
  return new Request(url, {
    method: req.method,
    headers: req.headers as Record<string, string>,
    body: body && req.method !== "GET" && req.method !== "HEAD" ? body : undefined,
  });
}

async function getActiveUserIds(): Promise<string[]> {
  try {
    const db = getFirestore();
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const keysSnapshot = await db
      .collection("keyIndex")
      .where("lastUsedAt", ">=", sevenDaysAgo)
      .get();

    const activeUserIds = new Set<string>();
    for (const doc of keysSnapshot.docs) {
      const userId = doc.data().userId;
      if (userId) activeUserIds.add(userId);
    }
    return Array.from(activeUserIds);
  } catch (err) {
    console.error("[Internal] Failed to resolve active users:", err);
    return [];
  }
}

async function main() {
  initializeFirebase();

  // Seed canonical accounts and authorized emails (idempotent, fire-and-forget)
  import("./auth/tenant-resolver.js").then(({ seedCanonicalAccounts, seedAuthorizedEmails }) => {
    seedCanonicalAccounts(getFirestore()).catch((err: unknown) =>
      console.error("[Boot] Failed to seed canonical accounts:", err)
    );
    seedAuthorizedEmails(getFirestore()).catch((err: unknown) =>
      console.error("[Boot] Failed to seed authorized emails:", err)
    );
  });

  // Load persisted auth rate counters from Firestore (survive Cloud Run restarts)
  loadAuthCounters().catch((err) =>
    console.error("[Boot] Failed to load auth rate counters:", err)
  );

  // Seed programs for known tenants (idempotent, fire-and-forget)
  import("./modules/programRegistry.js").then(({ seedPrograms }) => {
    // Seed for active tenants on boot
    getActiveUserIds().then((userIds) => {
      for (const userId of userIds) {
        seedPrograms(userId).catch((err: unknown) =>
          console.error(`[Boot] Failed to seed programs for ${userId}:`, err)
        );
      }
    });
  });

  // Create REST router
  const restRouter = createRestRouter();

  const ALLOWED_ORIGINS = [
    "https://grid-portal.web.app",
    "https://grid-portal.firebaseapp.com",
    "http://localhost:5173",
    "http://localhost:5174",
  ];

  function setCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
    } else {
      res.setHeader("Access-Control-Allow-Origin", "https://grid-portal.web.app");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Session-Id");
    res.setHeader("Access-Control-Max-Age", "86400");
    res.setHeader("Vary", "Origin");
  }

  // HTTP server
  const httpServer = http.createServer(async (req, res) => {
    const url = req.url?.split("?")[0];

    // CORS preflight — must be before all auth/routing
    if (req.method === "OPTIONS") {
      setCorsHeaders(req, res);
      res.writeHead(204);
      res.end();
      return;
    }

    // Attach CORS headers to all responses
    setCorsHeaders(req, res);

    // Health check
    if (url === "/v1/health" && req.method === "GET") {
      return sendJson(res, 200, {
        status: "ok",
        version: "2.0.0",
        ...getBuildIdentity(),
        timestamp: new Date().toISOString(),
        endpoints: {
          mcp: "/v1/mcp",
          rest: "/v1/{resource}",
          health: "/v1/health",
          cleanup: "/v1/internal/cleanup",
          wake: "/v1/internal/wake",
          wakeTarget: "/v1/internal/wake-target",
          healthCheck: "/v1/internal/health-check",
          staleSessions: "/v1/internal/stale-sessions",
          executeSchedules: "/v1/internal/execute-schedules",
        },
        restFallback: {
          description: "If MCP session dies, use REST endpoints with the same Bearer auth",
          baseUrl: `${req.headers["x-forwarded-proto"] || "https"}://${req.headers.host || "api.cachebash.dev"}`,
          docs: "See README for full REST API reference",
        },
      });
    }

    // GitHub webhook (no API key auth — uses HMAC signature verification)
    if (url === "/v1/webhooks/github" && req.method === "POST") {
      return handleGithubWebhook(req, res);
    }

    // OAuth 2.1 + PKCE + DCR — RE-ENABLED for claude.ai web/mobile connectors
    // (SCALAR identity binding via the consent screen). Previously hard-404'd
    // for Claude Code bug #34008. Safety holds because:
    //   1. Bearer-key auth on /v1/mcp is unchanged — a valid cb_ key never
    //      touches OAuth (all Grid CC clients use the stdio proxy with keys).
    //   2. A 401 for an INVALID cb_ key still returns a plain WWW-Authenticate
    //      (no resource_metadata), so a CC client with a bad key won't pivot
    //      into a hanging OAuth flow. See /v1/mcp handler below.
    // See: GitHub #7290, grid/assessments/*mcp-connectivity*

    // Discovery metadata (RFC 8414 + RFC 9728). startsWith covers the
    // path-suffixed variants (e.g. /.well-known/oauth-protected-resource/v1/mcp).
    // Lite tenants SUPPRESS the entire OAuth/Route-A surface (PRD #897: Route A OAuth
    // DEFERRED, Route B cb_ bearer COMMITTED). Without this guard, lite advertises an
    // OAuth AS and Claude Desktop pivots to a broken/unintended OAuth flow. Bearer +
    // /enroll are unaffected. Per SARK assessment (task k6zV3jstFLkr26gCD81j).
    const IS_LITE = (process.env.CACHEBASH_PROFILE ?? "full") === "lite";
    if (!IS_LITE) {
    if (req.method === "GET" && url?.startsWith("/.well-known/oauth-authorization-server")) {
      return handleOAuthMetadata(req, res);
    }
    if (req.method === "GET" && url?.startsWith("/.well-known/oauth-protected-resource")) {
      return handleOAuthProtectedResource(req, res);
    }

    if (url === "/authorize" && req.method === "GET") {
      return handleOAuthAuthorize(req, res);
    }
    if (url === "/token" && req.method === "POST") {
      return handleOAuthToken(req, res);
    }
    if (url === "/register" && req.method === "POST") {
      // Public DCR (RFC 7591). If a Bearer token is presented, resolve it so
      // service-account registration stays tenant-scoped.
      const dcrToken = extractBearerToken(req.headers.authorization);
      const dcr = dcrToken ? await authenticate(dcrToken, res) : { auth: null, denied: false };
      if (dcr.denied) return;
      const dcrAuth = dcr.auth;
      return handleOAuthRegister(req, res, dcrAuth);
    }
    if (url === "/revoke" && req.method === "POST") {
      return handleOAuthRevoke(req, res);
    }
    if (url?.startsWith("/oauth/consent")) {
      return handleOAuthConsent(req, res);
    }
    if (url === "/authorize/callback" && req.method === "GET") {
      return handleOAuthCallback(req, res);
    }
    } // end if (!IS_LITE): OAuth/Route-A surface is suppressed on lite tenants

    // Service account management (requires Bearer auth)
    if (url?.startsWith("/oauth/service-accounts")) {
      const saToken = extractBearerToken(req.headers.authorization);
      if (!saToken) return sendJson(res, 401, { error: "unauthorized", error_description: "Bearer token required" });
      const sa = await authenticate(saToken, res);
      if (sa.denied) return;
      const saAuth = sa.auth;
      if (!saAuth) return sendJson(res, 401, { error: "unauthorized", error_description: "Invalid token" });
      return handleServiceAccounts(req, res, saAuth);
    }

    // REST API

    // MCP heartbeat endpoint (out-of-band session keepalive)
    if (url === "/v1/mcp/heartbeat" && req.method === "POST") {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) return sendJson(res, 401, { error: "Missing Authorization header" });
      const authn = await authenticate(token, res);
      if (authn.denied) return;
      const auth = authn.auth;
      if (!auth) return sendJson(res, 401, { error: "Invalid API key" });

      const mcpSessionId = req.headers['mcp-session-id'] as string | undefined;
      if (!mcpSessionId) return sendJson(res, 400, { error: "Mcp-Session-Id header is required" });

      const validation = await sessionManager.validateSession(mcpSessionId, auth.userId);
      if (!validation.valid) {
        emitEvent(auth.userId, {
          event_type: "SESSION_DEATH",
          session_id: mcpSessionId,
          program_id: credentialPrincipal(auth) || "unknown",
        });
        return sendJson(res, 410, {
          error: "Session expired or invalid",
          detail: validation.error,
          fallback: "Use REST API: POST /v1/{tool_name} with Bearer auth",
        });
      }

      const remainingMs = SESSION_TIMEOUT_MS - (Date.now() - (validation.session!.lastActivity || Date.now()));
      return sendJson(res, 200, {
        status: "alive",
        session_id: mcpSessionId,
        session_expires_in_ms: Math.max(0, remainingMs),
      });
    }
    // REST API — but NOT internal endpoints (those are handled below with separate auth)
    if (url?.startsWith("/v1/") && url !== "/v1/mcp" && url !== "/v1/iso/mcp" && !url?.startsWith("/v1/internal/")) {
      return restRouter(req, res);
    }

    // Auth guard for all /v1/internal/* endpoints — OIDC JWT from Cloud Scheduler SA
    if (url?.startsWith("/v1/internal/")) {
      const internalToken = extractBearerToken(req.headers.authorization);
      if (!internalToken) {
        return sendJson(res, 401, { error: "Missing Authorization header" });
      }
      const verifiedEmail = await validateOidcToken(internalToken);
      if (!verifiedEmail) {
        return sendJson(res, 403, { error: "Invalid or unauthorized OIDC token" });
      }
    }

    // Internal cleanup endpoint (scheduled job)
    if (url === "/v1/internal/cleanup" && req.method === "POST") {
      const startTime = Date.now();

      try {
        const activeUserIds = await getActiveUserIds();

        let totalRelayExpired = 0;
        let totalRelayCleaned = 0;
        let totalSessionsExpired = 0;
        let totalSessionsCleaned = 0;

        // Run cleanup for each active user
        for (const userId of activeUserIds) {
          const relayResult = await cleanupExpiredRelayMessages(userId);
          totalRelayExpired += relayResult.expired;
          totalRelayCleaned += relayResult.cleaned;

          const sessionResult = await sessionManager.cleanupExpiredSessions(userId);
          totalSessionsExpired += sessionResult.expired;
          totalSessionsCleaned += sessionResult.cleaned;
        }

        const duration = Date.now() - startTime;

        // Emit CLEANUP_RUN event for each active user
        for (const userId of activeUserIds) {
          emitEvent(userId, {
            event_type: "CLEANUP_RUN",
            relay_expired: totalRelayExpired,
            sessions_expired: totalSessionsExpired,
            duration_ms: duration,
          });
        }

        return sendJson(res, 200, {
          success: true,
          activeUsers: activeUserIds.length,
          relay: {
            expired: totalRelayExpired,
            cleaned: totalRelayCleaned,
          },
          sessions: {
            expired: totalSessionsExpired,
            cleaned: totalSessionsCleaned,
          },
          duration_ms: duration,
        });
      } catch (error) {
        console.error("[Cleanup] Internal cleanup failed:", error);
        return sendJson(res, 500, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Wake daemon endpoint (scheduled job)
    if (url === "/v1/internal/wake" && req.method === "POST") {
      const startTime = Date.now();

      try {
        const activeUserIds = await getActiveUserIds();

        const { pollAndWake } = await import("./lifecycle/wake-daemon.js");
        const results = [];

        for (const userId of activeUserIds) {
          const result = await pollAndWake(userId);
          results.push({ userId: userId.substring(0, 8) + "...", ...result });
        }

        const duration = Date.now() - startTime;
        return sendJson(res, 200, {
          success: true,
          activeUsers: activeUserIds.length,
          results,
          duration_ms: duration,
        });
      } catch (error) {
        console.error("[WakeDaemon] Wake poll failed:", error);
        return sendJson(res, 500, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // On-demand targeted wake endpoint (called by dispatch() or external triggers)
    if (url === "/v1/internal/wake-target" && req.method === "POST") {
      const startTime = Date.now();

      try {
        // Parse request body
        let body = "";
        for await (const chunk of req) body += chunk;
        const params = JSON.parse(body || "{}");

        if (!params.target) {
          return sendJson(res, 400, { success: false, error: "Missing required field: target" });
        }

        const activeUserIds = await getActiveUserIds();
        if (activeUserIds.length === 0) {
          return sendJson(res, 200, { success: false, error: "No active users" });
        }

        const { wakeTarget } = await import("./modules/wake/onDemandWake.js");

        // Wake for the first active user (single-tenant assumption for now)
        const userId = activeUserIds[0];
        const result = await wakeTarget({
          userId,
          target: params.target,
          waitForAlive: params.waitForAlive ?? true,
          callerSource: params.callerSource || "internal-api",
          taskId: params.taskId,
        });

        const duration = Date.now() - startTime;
        return sendJson(res, 200, {
          success: result.outcome === "success" || result.outcome === "already_alive",
          ...result,
          duration_ms: duration,
        });
      } catch (error) {
        console.error("[WakeTarget] Targeted wake failed:", error);
        return sendJson(res, 500, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // GitHub reconciliation endpoint (scheduled job)
    if (url === "/v1/internal/reconcile-github" && req.method === "POST") {
      const startTime = Date.now();

      try {
        const activeUserIds = await getActiveUserIds();

        const results: any[] = [];
        for (const userId of activeUserIds) {
          const result = await reconcileGitHub(userId);
          if (result.processed > 0) {
            results.push({ userId: userId.substring(0, 8) + "...", ...result });
          }
        }

        // Emit event
        for (const userId of activeUserIds) {
          emitEvent(userId, {
            event_type: "CLEANUP_RUN",
            program_id: "system",
            session_id: "scheduler",
            reconciliation: true,
          });
        }

        const duration = Date.now() - startTime;
        return sendJson(res, 200, {
          success: true,
          activeUsers: activeUserIds.length,
          results,
          duration_ms: duration,
        });
      } catch (error) {
        console.error("[GitHubReconcile] Reconciliation failed:", error);
        return sendJson(res, 500, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Admin MCP endpoint (Bearer auth)
    if (url === "/v1/iso/mcp") {
      const clientIp = req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';

      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        checkAuthRateLimit(clientIp);
        return sendJson(res, 401, { error: "Missing Authorization header" });
      }
      const authn = await authenticate(token, res);
      if (authn.denied) return;
      const auth = authn.auth;
      if (!auth) {
        if (!checkAuthRateLimit(clientIp)) {
          return sendJson(res, 429, { error: "Too many authentication attempts. Try again later." });
        }
        return sendJson(res, 401, { error: "Invalid API key" });
      }

      let webReq: Request;
      try {
        webReq = await nodeToWebRequest(req);
      } catch (err) {
        return sendJson(res, 413, { error: "Request body too large" });
      }
      // Auth passed directly to handleRequest — stateless, no session Map needed
      const webRes = await handleIsoRequest(webReq, auth);

      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      const body = await webRes.text();
      return res.end(body);
    }

    // Health check endpoint (scheduled job)
    if (url === "/v1/internal/health-check" && req.method === "POST") {
      const startTime = Date.now();

      try {
        const { runHealthCheck } = await import("./modules/gridbot-monitor.js");
        const activeUserIds = await getActiveUserIds();

        const results = [];
        for (const userId of activeUserIds) {
          const result = await runHealthCheck(userId);
          results.push({ userId: userId.substring(0, 8) + "...", ...result });
        }

        const duration = Date.now() - startTime;
        return sendJson(res, 200, {
          success: true,
          activeUsers: activeUserIds.length,
          results,
          duration_ms: duration,
        });
      } catch (error) {
        console.error("[HealthCheck] Health check failed:", error);
        return sendJson(res, 500, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Stale session detection endpoint (scheduled job)
    if (url === "/v1/internal/stale-sessions" && req.method === "POST") {
      try {
        const db = getFirestore();
        const activeUserIds = await getActiveUserIds();
        const results: Record<string, any> = {};
        let totalStale = 0;
        let totalArchived = 0;
        let totalIsoAlerts = 0;

        for (const userId of activeUserIds) {
          const result = await detectStaleSessions(userId);
          if (result.stale.length === 0) continue;

          results[userId] = result;
          totalStale += result.stale.length;
          totalArchived += result.archived;
          totalIsoAlerts += result.isoAlertsCreated;

          for (const session of result.stale) {
            const alertType = session.action === "archived" ? "error" : "warning";
            const message = session.action === "archived"
              ? `${session.programId} session archived (no heartbeat for ${session.ageMinutes}min)`
              : `${session.programId} may be hanging (no heartbeat for ${session.ageMinutes}min)`;

            const alertDoc = {
              source: "system",
              target: "admin",
              message_type: "STATUS",
              message,
              alertType,
              priority: session.action === "archived" ? "high" : "normal",
              status: "pending",
              createdAt: FieldValue.serverTimestamp(),
              expiresAt: Timestamp.fromDate(new Date(Date.now() + 3600000)),
            };

            try {
              await db.collection(`tenants/${userId}/relay`).add(alertDoc);
              await db.collection(`tenants/${userId}/tasks`).add({
                ...alertDoc,
                type: "task",
                title: `[Alert: ${alertType}] ${session.programId} stale`,
                // notification mirror: delivered by push, never claimed (ISO ruling, WP-1 review)
                requires_action: false,
              });
            } catch (err) {
              console.error(`[Stale Sessions] Failed alert write for ${userId}/${session.sessionId}:`, err);
            }
          }
        }

        return sendJson(res, 200, {
          success: true,
          totalStale,
          totalArchived,
          totalIsoAlerts,
          activeUsers: activeUserIds.length,
          results,
        });
      } catch (error) {
        console.error("[Stale Sessions] Detection failed:", error);
        return sendJson(res, 500, { error: "Stale session detection failed" });
      }
    }

    // Schedule execution endpoint (scheduled job — every minute)
    if (url === "/v1/internal/execute-schedules" && req.method === "POST") {
      try {
        const activeUserIds = await getActiveUserIds();
        let totalFired = 0;
        let totalErrors = 0;
        const results: Record<string, any> = {};

        for (const userId of activeUserIds) {
          const result = await executeSchedulesForUser(userId);
          if (result.fired.length === 0 && result.errors === 0) continue;

          results[userId] = result;
          totalFired += result.fired.length;
          totalErrors += result.errors;
        }

        return sendJson(res, 200, {
          success: true,
          totalFired,
          totalErrors,
          activeUsers: activeUserIds.length,
          results,
        });
      } catch (error) {
        console.error("[ScheduleExecutor] Execution failed:", error);
        return sendJson(res, 500, { error: "Schedule execution failed" });
      }
    }

    // Main MCP endpoint
    if (url === "/v1/mcp" || url === "/mcp") {
      const clientIp = req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
      const proto = req.headers["x-forwarded-proto"] || "https";
      const host = req.headers.host || "localhost";
      const oauthWwwAuth = `Bearer resource_metadata="${proto}://${host}/.well-known/oauth-protected-resource"`;
      const plainWwwAuth = `Bearer realm="cachebash"`;

      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        checkAuthRateLimit(clientIp);
        // No token — advertise OAuth discovery (RFC 9728 resource_metadata) so
        // claude.ai web/mobile connectors can run the OAuth 2.1 flow.
        // #34008 note: all Grid Claude Code clients send a static cb_ key via
        // the stdio proxy and never hit this branch. A client with a key but
        // an INVALID one still gets the plain header below — it must not be
        // lured into OAuth discovery.
        // LITE: OAuth is suppressed (Route A deferred), so never advertise discovery —
        // otherwise Claude Desktop pivots to the suppressed OAuth flow instead of bearer.
        res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": IS_LITE ? plainWwwAuth : oauthWwwAuth });
        res.end(JSON.stringify({ error: "unauthorized", error_description: "Bearer token required" }));
        return;
      }
      const authn = await authenticate(token, res);
      if (authn.denied) return;
      const auth = authn.auth;
      if (!auth) {
        if (!checkAuthRateLimit(clientIp)) {
          return sendJson(res, 429, { error: "Too many authentication attempts. Try again later." });
        }
        // Static API key (cb_ prefix) failed — don't advertise OAuth discovery.
        // Claude Code follows resource_metadata URLs, abandons the static token, and fails.
        // Only advertise OAuth when an OAuth token (cbo_) was presented.
        const wwwAuth = token.startsWith("cbo_") ? oauthWwwAuth : plainWwwAuth;
        res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": wwwAuth });
        res.end(JSON.stringify({ error: "unauthorized", error_description: "Invalid or expired token" }));
        return;
      }

      let webReq: Request;
      try {
        webReq = await nodeToWebRequest(req);
      } catch (err) {
        return sendJson(res, 413, { error: "Request body too large" });
      }
      const { response: webRes, headers } = await handleMainMcpRequest(webReq, auth);

      res.writeHead(webRes.status, headers);
      const body = await webRes.text();
      return res.end(body);
    }

    // Public: enrollment token exchange (no cb_ key yet — that's what it returns).
    // restRouter (createRestRouter) handles /enroll at its top; the handler enforces
    // POST + all 11 SARK G-4 controls. ⛔ G-4: reviewed before exposure. ⛔ G-1: LB+Armor live.
    if (url === "/enroll") {
      return restRouter(req, res);
    }

    // Liveness probe — Cloud Run startup probe + LB health check. Public, no auth,
    // no sensitive data (topology-free). Must return 2xx before the auth gate.
    if (url === "/health") {
      return sendJson(res, 200, { status: "ok" });
    }

    sendJson(res, 404, { error: "Not found" });
  });

  // Cleanup intervals (rate limiters only — all auth/compliance/billing caches removed)
  setInterval(() => {
    cleanupRateLimits();
    cleanupOAuthRateLimits();
    cleanupDcrRateLimits();
    cleanupCcRateLimits();
  }, 5 * 60 * 1000);

  httpServer.listen(PORT, () => {
    console.log(`[CacheBash] MCP Server v2 listening on port ${PORT}`);
    console.log(`[CacheBash] Endpoints: /v1/mcp, /v1/iso/mcp, /v1/* (REST)`);
  });

  // Graceful shutdown
  const shutdown = () => {
    console.log("[CacheBash] Shutting down...");
    httpServer.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("[CacheBash] Fatal error:", err);
  process.exit(1);
});
