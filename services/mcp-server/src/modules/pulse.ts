/**
 * Pulse Module — Session CRUD + heartbeat.
 * Collection: tenants/{uid}/sessions
 */

import { getFirestore, serverTimestamp } from "../firebase/client.js";
import { AuthContext } from "../auth/authValidator.js";
import { holdsCapability } from "../middleware/capabilities.js";
import { credentialPrincipal, hasFleetAdminCapability, hasFleetObserveCapability } from "../auth/ownerAuthz.js";
import { transition, type LifecycleStatus } from "../lifecycle/engine.js";
import { z } from "zod";
import { PROGRAM_REGISTRY } from "../config/programs.js";
import { isProgramRegistered } from "./programRegistry.js";
import { emitAnalyticsEvent } from "./analytics.js";
import { programLiveness, PULSE_REGISTRY_SKIP } from "./liveness.js";
import { getComplianceConfig, validateSessionId } from "../config/compliance.js";
import { FieldValue, Timestamp } from "firebase-admin/firestore";

import { logDenial, denialPrincipal } from "../auth/denialLog.js";
/** Maximum context history entries per session (rolling window) */
const MAX_CONTEXT_HISTORY = 1000;

const CreateSessionSchema = z.object({
  name: z.string().max(200),
  sessionId: z.string().max(100).optional(),
  programId: z.string().max(50).optional(),
  status: z.string().max(200).optional(),
  state: z.enum(["working", "blocked", "complete", "pinned"]).optional(),
  progress: z.number().min(0).max(100).optional(),
  projectName: z.string().max(100).optional(),
  bootType: z.enum(["orchestrator", "builder"]).optional(),
});

const UpdateSessionSchema = z.object({
  // Optional only for heartbeat/context-only updates (enforced in updateSessionHandler).
  status: z.string().max(200).optional(),
  sessionId: z.string().max(100).optional(),
  state: z.enum(["working", "blocked", "complete", "pinned"]).optional(),
  progress: z.number().min(0).max(100).optional(),
  projectName: z.string().max(100).optional(),
  lastHeartbeat: z.boolean().optional(), // When true, also update heartbeat timestamp
  // contextBytes: % remaining (0–100). Legacy callers may send raw byte counts (>100) —
  // those are accepted and silently discarded for contextUsedPct derivation so the heartbeat
  // is never dropped over a range violation. New callers should use contextUsedPct directly.
  contextBytes: z.number().min(0).optional(),
  contextUsedPct: z.number().min(0).max(100).optional(), // % used (canonical); alias for 100 - contextBytes
  handoffRequired: z.boolean().optional(),
});

const ListSessionsSchema = z.object({
  state: z.enum(["working", "blocked", "pinned", "complete", "all"]).default("all"),
  programId: z.string().max(50).optional(),
  limit: z.number().min(1).max(50).default(10),
  includeArchived: z.boolean().default(false),
});

class AuthzDenied extends Error {}

type ToolResult = { content: Array<{ type: string; text: string }> };

function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

/** Map v1 state names to lifecycle status */
function stateToLifecycle(state: string): LifecycleStatus {
  switch (state) {
    case "working": return "active";
    case "blocked": return "blocked";
    case "complete": return "done";
    case "pinned": return "blocked";
    default: return "active";
  }
}

/**
 * Program that owns a session id: "iso" from "iso.task123", "basher" from
 * "basher-g2.task". This is the SAME derivation the SARK C2 cross-session
 * write check already trusts to tell a program's own session from someone
 * else's -- reused here so the registry-mirror key can never disagree with
 * the security check three lines above it.
 */
function sessionOwnerProgramId(sessionId: string): string {
  return sessionId.split(".")[0].split("-")[0];
}

/** Principals that create, update and read any program's sessions (amendment 3 PULSE-PRIV). An empty principal is never one. */
const PULSE_PRIV = ["mobile", "dispatcher"] as const;
// PULSE_REGISTRY_SKIP (session owners with no program-registry mirror; plan 20 L-D11: `legacy` is an ordinary program) lives in liveness.ts.
const inList = (list: readonly string[], name: string): boolean => name !== "" && list.includes(name);

/**
 * Bound to credentialPrincipal(auth) (RD-5 PR-L). Session writes: the principal's own subject, or PULSE_PRIV.
 * Session reads add the literal fleet.observe capability on the foreign branch only.
 */
function authorizePulse(auth: AuthContext, subject: string, kind: "write" | "read"): { allowed: boolean; principal: string } {
  const principal = credentialPrincipal(auth);
  if (subject === principal || inList(PULSE_PRIV, principal)) return { allowed: true, principal };
  return { allowed: kind === "read" && hasFleetObserveCapability(auth), principal };
}

/** Program control (pause, quarantine): the principal itself, or the literal fleet.admin capability. */
function authorizePulseControl(auth: AuthContext, subject: string): { allowed: boolean; principal: string; self: boolean } {
  const principal = credentialPrincipal(auth);
  const self = subject === principal;
  return { allowed: self || hasFleetAdminCapability(auth), principal, self };
}

export async function createSessionHandler(auth: AuthContext, rawArgs: unknown): Promise<ToolResult> {
  const args = CreateSessionSchema.parse(rawArgs);
  const db = getFirestore();

  const sessionId = args.sessionId || `session_${Date.now()}`;

  // RD-5 PR-L rows 1 and 2: a supplied session id must carry the principal's own prefix; the program defaults to the principal.
  const principal = credentialPrincipal(auth);
  const privileged = inList(PULSE_PRIV, principal);
  if (args.sessionId && !privileged && sessionOwnerProgramId(sessionId) !== principal) {
    logDenial({ principal, tool: "pulse_create_session", subject: sessionOwnerProgramId(sessionId), code: "FOREIGN_SUBJECT" });
    return jsonResult({ success: false, error: `Access denied: "${principal}" cannot create session "${sessionId}"`, sessionId });
  }
  const targetProgram = args.programId ?? (privileged ? sessionId.split(".")[0] : principal);
  if (targetProgram !== principal && !privileged) {
    logDenial({ principal, tool: "pulse_create_session", subject: targetProgram, code: "FOREIGN_SUBJECT" });
    return jsonResult({ success: false, error: `Access denied: "${principal}" cannot create a session for "${targetProgram}"`, sessionId });
  }

  // W1.2.1: Session ID format validation
  const complianceConfig = getComplianceConfig(auth.userId);
  const validation = validateSessionId(sessionId);

  if (!validation.valid) {
    if (complianceConfig.sessionIdValidation.enforceFormat) {
      return jsonResult({
        success: false,
        error: `Invalid session ID format: ${validation.reason}`,
        sessionId,
      });
    }
  }

  if (validation.legacy && !complianceConfig.sessionIdValidation.allowLegacy) {
    return jsonResult({
      success: false,
      error: `Legacy session ID format not allowed: ${sessionId}. Use format: {program}[-{env}].{task}`,
      sessionId,
    });
  }

  // Log warning for legacy format
  if (validation.legacy) {
    console.warn(`[W1.2.1] Legacy session ID format used: ${sessionId}. Consider using: {program}[-{env}].{task}`);
  }

  const programId = targetProgram;
  const now = serverTimestamp();
  const lifecycleStatus = stateToLifecycle(args.state || "working");

  const sessionData: Record<string, unknown> = {
    name: args.name,
    programId,
    status: lifecycleStatus,
    bootType: args.bootType || null,
    currentAction: args.status || args.name,
    progress: args.progress ?? null,
    projectName: args.projectName || null,
    lastUpdate: now,
    createdAt: now,
    lastHeartbeat: now,
    archived: false,
  };

  await db.doc(`tenants/${auth.userId}/sessions/${sessionId}`).set(sessionData);

  // Add initial update to history
  await db.collection(`tenants/${auth.userId}/sessions/${sessionId}/updates`).add({
    status: args.status || args.name,
    lifecycleStatus,
    progress: args.progress ?? null,
    createdAt: now,
  });

  // Piggyback program registry write
  if (programId && !inList(PULSE_REGISTRY_SKIP, programId)) {
    const meta = PROGRAM_REGISTRY[programId as keyof typeof PROGRAM_REGISTRY];
    const programData: Record<string, unknown> = {
      programId,
      lastHeartbeat: now,
      currentState: args.state || "working",
      currentSessionId: sessionId,
    };
    if (meta) {
      programData.displayName = meta.displayName;
      programData.color = meta.color;
      programData.role = meta.role;
    }
    await db.doc(`tenants/${auth.userId}/sessions/_meta/programs/${programId}`).set(programData, { merge: true });
  }

  // Analytics: session_lifecycle create
  emitAnalyticsEvent(auth.userId, {
    eventType: "session_lifecycle",
    programId,
    sessionId,
    toolName: "create_session",
    success: true,
  });

  return jsonResult({ success: true, sessionId, message: `Session created: "${args.name}"` });
}

export async function updateSessionHandler(auth: AuthContext, rawArgs: unknown): Promise<ToolResult> {
  const args = UpdateSessionSchema.parse(rawArgs);
  const db = getFirestore();

  const sessionId = args.sessionId || `session_${Date.now()}`;

  // W1.2.1: Session ID format validation
  const complianceConfig = getComplianceConfig(auth.userId);
  const validation = validateSessionId(sessionId);

  if (!validation.valid) {
    if (complianceConfig.sessionIdValidation.enforceFormat) {
      return jsonResult({
        success: false,
        error: `Invalid session ID format: ${validation.reason}`,
        sessionId,
      });
    }
  }

  if (validation.legacy && !complianceConfig.sessionIdValidation.allowLegacy) {
    return jsonResult({
      success: false,
      error: `Legacy session ID format not allowed: ${sessionId}. Use format: {program}[-{env}].{task}`,
      sessionId,
    });
  }

  // Log warning for legacy format
  if (validation.legacy) {
    console.warn(`[W1.2.1] Legacy session ID format used: ${sessionId}. Consider using: {program}[-{env}].{task}`);
  }

  // SARK C2 (#847): Bind update_session to the authenticating key's program.
  // Reject cross-session writes to prevent a confused-deputy attack where any
  // key with pulse.write could set handoffRequired on a sibling's session.
  // Admin keys (legacy/mobile/dispatcher) retain full access for supervision.
  const callerProgramId = credentialPrincipal(auth);
  if (!inList(PULSE_PRIV, callerProgramId)) {
    const sessionPrefix = sessionOwnerProgramId(sessionId);
    if (sessionPrefix !== callerProgramId) {
      logDenial({ principal: denialPrincipal(auth), tool: "pulse_update_session", subject: sessionPrefix, code: "FOREIGN_SUBJECT" });
      return jsonResult({
        success: false,
        error: `Cannot update another program's session. Caller "${callerProgramId}" cannot write to session "${sessionId}".`,
        sessionId,
      });
    }
  }

  // Heartbeat/context-only update (squO9AGj): no status text. It must never blank
  // or overwrite name/currentAction/status/progress/projectName, so it is rejected
  // if it tries to carry them, and it never creates a session.
  const heartbeatOnly = args.status === undefined;
  if (heartbeatOnly) {
    const hasHeartbeatOrContext = args.lastHeartbeat !== undefined
      || args.contextBytes !== undefined
      || args.contextUsedPct !== undefined
      || args.handoffRequired !== undefined;
    if (!hasHeartbeatOrContext) {
      return jsonResult({
        success: false,
        error: "status is required unless the update is heartbeat or context only",
        sessionId,
      });
    }
    if (args.state !== undefined || args.progress !== undefined || args.projectName !== undefined) {
      return jsonResult({
        success: false,
        error: "state, progress and projectName require status; omit them for a heartbeat or context only update",
        sessionId,
      });
    }
    const existing = await db.doc(`tenants/${auth.userId}/sessions/${sessionId}`).get();
    if (!existing.exists) {
      return jsonResult({
        success: false,
        error: "session not found; send status to create it",
        sessionId,
      });
    }
  }

  const now = serverTimestamp();
  const lifecycleStatus = stateToLifecycle(args.state || "working");

  // W1.2.2: Derez gate — check pattern extraction before completion
  let patternExtractionMissing = false;
  if (args.state === "complete" && complianceConfig.derezGate.requirePatternExtraction) {
    const sessionRef = db.doc(`tenants/${auth.userId}/sessions/${sessionId}`);
    const sessionDoc = await sessionRef.get();

    if (sessionDoc.exists) {
      const sessionData = sessionDoc.data()!;
      const sessionCreatedAt = sessionData.createdAt?.toDate?.()?.getTime();
      const programId = callerProgramId;

      if (sessionCreatedAt && programId && !inList(PULSE_REGISTRY_SKIP, programId)) {
        // Check if program_state.learnedPatterns was updated since session start
        const programStateRef = db.doc(`tenants/${auth.userId}/sessions/_meta/program_state/${programId}`);
        const programStateDoc = await programStateRef.get();

        let patternsUpdated = false;
        if (programStateDoc.exists) {
          const programStateData = programStateDoc.data()!;
          const lastUpdatedAt = programStateData.lastUpdatedAt;
          const stateTimestamp = typeof lastUpdatedAt === "string"
            ? new Date(lastUpdatedAt).getTime()
            : lastUpdatedAt?.toDate?.()?.getTime() || 0;

          patternsUpdated = stateTimestamp > sessionCreatedAt;
        }

        if (!patternsUpdated) {
          const message = `[W1.2.2] Session "${sessionId}" completing without pattern extraction. Program "${programId}" has not updated learnedPatterns since session start.`;

          if (complianceConfig.derezGate.mode === "strict") {
            // Still archive to free the budget slot; surface miss as warning flag
            console.warn(message);
            patternExtractionMissing = true;
          } else {
            // Lenient mode: log warning
            console.warn(message);
          }
        }
      }
    }
  }

  const updateData: Record<string, unknown> = heartbeatOnly
    ? { lastUpdate: now }
    : {
        name: args.status,
        currentAction: args.status,
        status: lifecycleStatus,
        progress: args.progress ?? null,
        lastUpdate: now,
        archived: lifecycleStatus === "done",
      };

  if (args.projectName) updateData.projectName = args.projectName;
  if (args.lastHeartbeat) updateData.lastHeartbeat = now;

  // contextBytes: store verbatim for legacy readers. Values >100 are raw byte counts (old contract) —
  // accepted to keep the heartbeat alive, but not used for contextUsedPct derivation.
  const contextBytesIsLegacyBytes = args.contextBytes !== undefined && args.contextBytes > 100;
  if (args.contextBytes !== undefined) updateData.contextBytes = args.contextBytes;
  if (args.handoffRequired !== undefined) updateData.handoffRequired = args.handoffRequired;
  // Derive contextUsedPct: caller may supply it directly, or we compute from contextBytes (% remaining).
  // Skip derivation when contextBytes looks like a raw byte count (>100) to avoid negative/bogus pcts.
  const contextUsedPct = args.contextUsedPct !== undefined
    ? args.contextUsedPct
    : (!contextBytesIsLegacyBytes && args.contextBytes !== undefined
        ? Math.round((100 - args.contextBytes) * 100) / 100
        : undefined);
  if (contextUsedPct !== undefined) updateData.contextUsedPct = contextUsedPct;

  await db.doc(`tenants/${auth.userId}/sessions/${sessionId}`).set(updateData, { merge: true });

  // Story 2E: Append context utilization to contextHistory when contextBytes provided
  if (args.contextBytes !== undefined && !contextBytesIsLegacyBytes) {
    // Only append history when contextBytes is a valid % remaining (0-100).
    // Legacy raw-byte callers are skipped — their value can't be meaningfully stored as pct.
    const contextEntry = {
      timestamp: new Date().toISOString(),
      contextBytes: args.contextBytes,
      contextUsedPct: contextUsedPct ?? Math.round((100 - args.contextBytes) * 100) / 100,
    };

    const sessionRef = db.doc(`tenants/${auth.userId}/sessions/${sessionId}`);
    const sessionDoc = await sessionRef.get();
    const existingHistory: Array<Record<string, unknown>> = (sessionDoc.data()?.contextHistory as Array<Record<string, unknown>>) || [];

    // Rolling window: cap at MAX_CONTEXT_HISTORY entries
    const updatedHistory = [...existingHistory, contextEntry];
    const trimmedHistory = updatedHistory.length > MAX_CONTEXT_HISTORY
      ? updatedHistory.slice(updatedHistory.length - MAX_CONTEXT_HISTORY)
      : updatedHistory;

    await sessionRef.update({ contextHistory: trimmedHistory });
  }

  // Add to history (a heartbeat carries no status text, and fires on every tool call)
  if (!heartbeatOnly) {
    await db.collection(`tenants/${auth.userId}/sessions/${sessionId}/updates`).add({
      status: args.status,
      lifecycleStatus,
      progress: args.progress ?? null,
      createdAt: now,
    });
  }

  // Piggyback program registry write.
  // R-pulse-1 (dispatch_01a061e4): key the mirror on the SESSION'S OWN
  // program, not the caller. A privileged caller (the dispatcher, chiefly)
  // updates every program's session constantly; keying on auth.programId
  // stamped the CALLER's own registry doc with whichever session it last
  // touched (via currentSessionId below) and never refreshed the session's
  // real owner -- so fleet_health read the owning program as permanently
  // stale while the dispatcher's doc silently acquired other programs'
  // session ids. A genuine self-update is unaffected: caller and session
  // owner coincide.
  const programId = sessionOwnerProgramId(sessionId) || callerProgramId;
  if (programId && !inList(PULSE_REGISTRY_SKIP, programId)) {
    const meta = PROGRAM_REGISTRY[programId as keyof typeof PROGRAM_REGISTRY];
    const programData: Record<string, unknown> = {
      programId,
      currentSessionId: sessionId,
    };
    // A heartbeat must not reset a program's blocked/pinned state to "working".
    if (!heartbeatOnly) programData.currentState = args.state || "working";
    // Heartbeat semantics: mirror the session-doc rule above (`if
    // (args.lastHeartbeat) updateData.lastHeartbeat = now`) instead of
    // stamping unconditionally. The two writes used to skew in both
    // directions -- an update that never claimed to be a heartbeat must not
    // manufacture one here either, or a dead session keeps reading alive on
    // fleet_health via this doc even though its session doc goes silent.
    if (args.lastHeartbeat) programData.lastHeartbeat = now;
    if (meta) {
      programData.displayName = meta.displayName;
      programData.color = meta.color;
      programData.role = meta.role;
    }
    // Mirror context fields so fleet_health can read contextUsedPct without querying sessions.
    if (args.contextBytes !== undefined) programData.contextBytes = args.contextBytes;
    if (contextUsedPct !== undefined) programData.contextUsedPct = contextUsedPct;
    if (args.handoffRequired !== undefined) programData.handoffRequired = args.handoffRequired;
    await db.doc(`tenants/${auth.userId}/sessions/_meta/programs/${programId}`).set(programData, { merge: true });
  }

  // Analytics: session_lifecycle update
  emitAnalyticsEvent(auth.userId, {
    eventType: "session_lifecycle",
    programId: callerProgramId,
    sessionId,
    toolName: "update_session",
    success: true,
  });

  return jsonResult({
    success: true,
    sessionId,
    message: heartbeatOnly ? "Heartbeat recorded" : `Status updated: "${args.status}"`,
    ...(patternExtractionMissing && { patternExtractionMissing: true }),
  });
}

/** Max concurrent sessions (hardcoded MVP — will move to config) */
const MAX_SESSIONS = 16;
/**
 * A session silent longer than this is presumed dead/wedged and stops holding a
 * budget slot (it is still archived:false and still surfaced as stale — it is
 * reaped separately by the dispatcher). Decouples the budget from the reaper so
 * dead sessions don't lock out new spawns. See grid decision
 * vector-fleet-session-pruning. Generous so a long single op still counts.
 */
const BUDGET_STALE_MINUTES = 30;
/** Context threshold for "above threshold" classification */
const CONTEXT_THRESHOLD_PERCENT = 60;

const GetFleetHealthSchema = z.object({
  detail: z.enum(["summary", "full"]).default("summary"),
});

export async function getFleetHealthHandler(auth: AuthContext, rawArgs: unknown): Promise<ToolResult> {
  // Capability gate: fleet.read (the name-list admin path is gone, RD-5 PR-L)
  if (!holdsCapability(auth.capabilities, "fleet.read")) {
    logDenial({ principal: denialPrincipal(auth), tool: "pulse_get_fleet_health", subject: null, code: "MISSING_CAPABILITY" });
    return jsonResult({
      success: false,
      error: `get_fleet_health requires fleet.read capability (caller "${denialPrincipal(auth)}").`,
    });
  }

  const args = GetFleetHealthSchema.parse(rawArgs || {});
  const db = getFirestore();
  const now = Date.now();

  // Core queries (both summary and full modes)
  const [programsSnap, pendingRelaySnap, pendingTasksSnap, activeSessionsSnap] = await Promise.all([
    db.collection(`tenants/${auth.userId}/sessions/_meta/programs`).get(),
    db.collection(`tenants/${auth.userId}/relay`).where("status", "==", "pending").get(),
    db.collection(`tenants/${auth.userId}/tasks`).where("status", "==", "created").get(),
    db.collection(`tenants/${auth.userId}/sessions`).where("archived", "==", false).get(),
  ]);

  // Count pending messages by target
  const pendingMsgsByTarget = new Map<string, number>();
  for (const doc of pendingRelaySnap.docs) {
    const target = doc.data().target || "unknown";
    pendingMsgsByTarget.set(target, (pendingMsgsByTarget.get(target) || 0) + 1);
  }

  // Count pending tasks by target
  const pendingTasksByTarget = new Map<string, number>();
  for (const doc of pendingTasksSnap.docs) {
    const target = doc.data().target || "unknown";
    pendingTasksByTarget.set(target, (pendingTasksByTarget.get(target) || 0) + 1);
  }

  const summary = { working: 0, blocked: 0, idle: 0, stale: 0 };
  const programs = programsSnap.docs.map((doc) => {
    const data = doc.data();
    const heartbeatTime = data.lastHeartbeat?.toDate?.() ? data.lastHeartbeat.toDate().getTime() : 0;
    const heartbeatAgeMinutes = heartbeatTime ? Math.round((now - heartbeatTime) / 60000) : null;
    // State is self-declared and sticky; only recent activity earns it. Activity is the newer of
    // lastHeartbeat and lastSeen (modules/liveness.ts). No activity at all is NOT alive: it is
    // unknown, bucketed with stale (a program that never wrote either must not read as "working").
    const liveness = programLiveness(data, now);
    const isStale = liveness.state !== "alive";

    const lastReportedState = data.currentState || "idle";
    const state = isStale ? "stale" : lastReportedState;
    if (isStale) summary.stale++;
    else if (state === "working") summary.working++;
    else if (state === "blocked") summary.blocked++;
    else summary.idle++;

    return {
      programId: doc.id,
      state,
      // Preserved so "stale" stays diagnosable: stale (last self-reported:
      // working, N min ago) — per the fleet-review recommendation.
      lastReportedState,
      sessionId: data.currentSessionId || null,
      lastHeartbeat: data.lastHeartbeat?.toDate?.()?.toISOString() || null,
      heartbeatAgeMinutes,
      heartbeatAgeSeconds: heartbeatTime ? Math.round((now - heartbeatTime) / 1000) : null,
      lastSeen: data.lastSeen?.toDate?.()?.toISOString() || null,
      lastActiveAgeMinutes: liveness.lastActiveMs === null ? null : Math.round(liveness.ageMs / 60000),
      livenessSource: liveness.source,
      pendingMessages: pendingMsgsByTarget.get(doc.id) || 0,
      pendingTasks: pendingTasksByTarget.get(doc.id) || 0,
      contextBytes: data.contextBytes ?? null,
      // contextUsedPct: canonical field (% used, higher = fuller). Falls back to deriving from
      // legacy contextBytes (% remaining) only when contextBytes <= 100 — raw byte counts (>100)
      // would produce negative/bogus pcts and poison avgContextPercent.
      contextUsedPct: data.contextUsedPct !== undefined
        ? data.contextUsedPct
        : (data.contextBytes !== undefined && Number(data.contextBytes) <= 100
            ? Math.round((100 - Number(data.contextBytes)) * 100) / 100
            : null),
      handoffRequired: data.handoffRequired || false,
    };
  });

  // === subscriptionBudget (both modes) ===
  // Count only LIVE sessions against the budget: archived==false alone is
  // liveness-blind, so dead/wedged sessions that never self-completed used to
  // hold slots forever (observed 14/16 with working:0). A session whose
  // heartbeat is stale beyond BUDGET_STALE_MINUTES no longer counts; it stays
  // archived:false and reap-eligible. See grid decision vector-fleet-session-pruning.
  const byModelTier: Record<string, number> = {};
  let activeSessionCount = 0;
  for (const doc of activeSessionsSnap.docs) {
    const sdata = doc.data();
    const hbTime = sdata.lastHeartbeat?.toDate?.()?.getTime()
      ?? sdata.lastUpdate?.toDate?.()?.getTime()
      ?? 0;
    const ageMinutes = hbTime ? (now - hbTime) / 60000 : Infinity;
    if (ageMinutes > BUDGET_STALE_MINUTES) continue; // dead/wedged — excluded from budget, still reaped separately
    activeSessionCount++;
    const model = sdata.model as string | undefined;
    const tier = model?.includes("opus") ? "opus" : "sonnet";
    byModelTier[tier] = (byModelTier[tier] || 0) + 1;
  }
  const staleSessionsExcluded = activeSessionsSnap.size - activeSessionCount;
  const subscriptionBudget = {
    activeSessionCount,
    byModelTier,
    maxSessions: MAX_SESSIONS,
    utilizationPercent: Math.round((activeSessionCount / MAX_SESSIONS) * 10000) / 100,
    // archived==false but heartbeat-stale beyond BUDGET_STALE_MINUTES — not
    // counted against the cap; pending reap. Surfaced for diagnosability.
    staleSessionsExcluded,
  };

  // Summary mode: return early
  if (args.detail === "summary") {
    return jsonResult({
      success: true,
      detail: "summary",
      programs,
      summary,
      subscriptionBudget,
    });
  }

  // === Full mode: add contextHealth + taskContention + rateLimits ===

  const oneHourAgo = Timestamp.fromMillis(now - 60 * 60 * 1000);

  // Parallel telemetry queries for full mode
  const [claimEventsSnap, rateLimitEventsSnap] = await Promise.all([
    db.collection(`tenants/${auth.userId}/claim_events`)
      .where("timestamp", ">=", oneHourAgo)
      .get(),
    db.collection(`tenants/${auth.userId}/rate_limit_events`)
      .where("timestamp", ">=", oneHourAgo)
      .get(),
  ]);

  // --- contextHealth ---
  const contextSessions: Array<{
    sessionId: string;
    programId: string | null;
    contextBytes: number;       // % remaining (legacy field name)
    contextUsedPct: number;     // % used (canonical; higher = fuller)
  }> = [];

  for (const doc of activeSessionsSnap.docs) {
    const data = doc.data();
    if (data.contextBytes !== undefined && data.contextBytes !== null) {
      const contextRemainingPct = Number(data.contextBytes);
      // contextBytes stores % remaining (0-100). Only derive contextUsedPct via 100-contextBytes
      // when the value is in-range; raw byte counts (>100) from legacy records must not produce
      // negative or out-of-range pcts that poison avgContextPercent.
      const contextUsedPctVal = data.contextUsedPct !== undefined
        ? Number(data.contextUsedPct)
        : (contextRemainingPct <= 100 ? Math.round((100 - contextRemainingPct) * 100) / 100 : null);
      if (contextUsedPctVal === null) continue; // skip legacy raw-byte records with no canonical pct
      contextSessions.push({
        sessionId: doc.id,
        programId: data.programId || null,
        contextBytes: contextRemainingPct,
        contextUsedPct: contextUsedPctVal,
      });
    }
  }

  const avgContextPercent = contextSessions.length > 0
    ? Math.round(contextSessions.reduce((sum, s) => sum + s.contextUsedPct, 0) / contextSessions.length * 100) / 100
    : 0;
  const sessionsAboveThreshold = contextSessions.filter((s) => s.contextUsedPct > CONTEXT_THRESHOLD_PERCENT).length;

  const contextHealth = {
    sessions: contextSessions,
    avgContextPercent,
    sessionsAboveThreshold,
  };

  // --- taskContention ---
  let claimsAttempted = 0;
  let claimsWon = 0;
  let contentionEvents = 0;
  const claimedTaskIds: string[] = [];

  for (const doc of claimEventsSnap.docs) {
    const data = doc.data();
    claimsAttempted++;
    if (data.outcome === "claimed") {
      claimsWon++;
      if (data.taskId) claimedTaskIds.push(data.taskId as string);
    } else if (data.outcome === "contention") {
      contentionEvents++;
    }
  }

  // Compute mean time to claim
  let meanTimeToClaimMs: number | null = null;
  if (claimedTaskIds.length > 0) {
    const uniqueTaskIds = [...new Set(claimedTaskIds)].slice(0, 100);
    const taskRefs = uniqueTaskIds.map((id) => db.doc(`tenants/${auth.userId}/tasks/${id}`));
    const taskDocs = await db.getAll(...taskRefs);

    const taskCreatedMap = new Map<string, number>();
    for (const taskDoc of taskDocs) {
      if (taskDoc.exists) {
        const data = taskDoc.data()!;
        const createdAt = data.createdAt?.toDate?.()?.getTime();
        if (createdAt) taskCreatedMap.set(taskDoc.id, createdAt);
      }
    }

    let totalClaimLatencyMs = 0;
    let latencySamples = 0;
    for (const doc of claimEventsSnap.docs) {
      const data = doc.data();
      if (data.outcome === "claimed" && data.taskId && data.timestamp) {
        const taskCreatedMs = taskCreatedMap.get(data.taskId as string);
        const claimTimestamp = data.timestamp?.toDate?.()?.getTime();
        if (taskCreatedMs && claimTimestamp && claimTimestamp > taskCreatedMs) {
          totalClaimLatencyMs += claimTimestamp - taskCreatedMs;
          latencySamples++;
        }
      }
    }

    if (latencySamples > 0) {
      meanTimeToClaimMs = Math.round(totalClaimLatencyMs / latencySamples);
    }
  }

  const taskContention = {
    contentionRate: claimsAttempted > 0
      ? Math.round((contentionEvents / claimsAttempted) * 10000) / 100
      : 0,
    meanTimeToClaimMs,
    claimsAttempted,
    claimsWon,
  };

  // --- rateLimits ---
  const endpointCounts = new Map<string, number>();
  for (const doc of rateLimitEventsSnap.docs) {
    const endpoint = doc.data().endpoint as string || "unknown";
    endpointCounts.set(endpoint, (endpointCounts.get(endpoint) || 0) + 1);
  }

  const eventsByEndpoint = Array.from(endpointCounts.entries())
    .map(([endpoint, count]) => ({ endpoint, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const rateLimits = {
    eventsLastHour: rateLimitEventsSnap.size,
    eventsByEndpoint,
  };

  return jsonResult({
    success: true,
    detail: "full",
    programs,
    summary,
    subscriptionBudget,
    contextHealth,
    taskContention,
    rateLimits,
  });
}

export async function listSessionsHandler(auth: AuthContext, rawArgs: unknown): Promise<ToolResult> {
  const args = ListSessionsSchema.parse(rawArgs);
  const db = getFirestore();

  let query: FirebaseFirestore.Query = db.collection(`tenants/${auth.userId}/sessions`);

  // RD-5 PR-L row 4 (L-D1): a named program needs self, PULSE_PRIV or fleet.observe; no program means the principal's own sessions.
  const listPrincipal = credentialPrincipal(auth);
  let listProgram = args.programId;
  if (listProgram !== undefined) {
    if (!authorizePulse(auth, listProgram, "read").allowed) {
      logDenial({ principal: listPrincipal, tool: "pulse_list_sessions", subject: listProgram, code: "FOREIGN_SUBJECT" });
      return jsonResult({ success: false, error: `Access denied: "${listPrincipal}" cannot read sessions for "${listProgram}"` });
    }
  } else if (!inList(PULSE_PRIV, listPrincipal) && !hasFleetObserveCapability(auth)) {
    listProgram = listPrincipal;
  }

  if (args.state && args.state !== "all") {
    const lifecycle = stateToLifecycle(args.state);
    query = query.where("status", "==", lifecycle);
  }
  if (!args.includeArchived) {
    query = query.where("archived", "==", false);
  }
  if (listProgram) {
    query = query.where("programId", "==", listProgram);
  }

  query = query.orderBy("lastUpdate", "desc").limit(args.limit);
  const snapshot = await query.get();

  // Session state is whatever the program last self-declared — sticky
  // forever ("working" observed at 364414s stale). Derive an effective
  // state from lastUpdate age at read time; raw state is preserved.
  const STALE_AFTER_SECONDS = 30 * 60;
  const nowMs = Date.now();
  const sessions = snapshot.docs.map((doc) => {
    const data = doc.data();
    const lastUpdateMs = data.lastUpdate?.toDate?.()?.getTime() ?? null;
    const lastUpdateAgeSeconds = lastUpdateMs !== null ? Math.round((nowMs - lastUpdateMs) / 1000) : null;
    const isLive = data.status === "active" || data.status === "blocked";
    const isStale = isLive && (lastUpdateAgeSeconds === null || lastUpdateAgeSeconds > STALE_AFTER_SECONDS);
    return {
      sessionId: doc.id,
      name: data.name,
      programId: data.programId,
      status: data.currentAction || data.name,
      state: data.status, // lifecycle status, as last self-reported
      effectiveState: isStale ? "stale" : data.status,
      lastUpdateAgeSeconds,
      progress: data.progress,
      projectName: data.projectName,
      lastUpdate: data.lastUpdate?.toDate?.()?.toISOString() || null,
      archived: data.archived || false,
      // Expose handoffRequired so the dispatcher's getSessions() can trigger managed recycle.
      handoffRequired: data.handoffRequired || false,
      lastHeartbeat: data.lastHeartbeat?.toDate?.()?.toISOString() || null,
      contextBytes: data.contextBytes ?? null,
    };
  });

  return jsonResult({ success: true, count: sessions.length, sessions });
}

// === Story 2E: Context Utilization Query ===

const GetContextUtilizationSchema = z.object({
  sessionId: z.string().max(100).optional(),
  period: z.enum(["today", "this_week", "this_month"]).default("today"),
});

function contextPeriodStart(period: string): Date {
  const now = new Date();
  switch (period) {
    case "today": {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      return d;
    }
    case "this_week": {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - d.getDay());
      return d;
    }
    case "this_month": {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      d.setDate(1);
      return d;
    }
    default:
      return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
}

export async function getContextUtilizationHandler(auth: AuthContext, rawArgs: unknown): Promise<ToolResult> {
  const args = GetContextUtilizationSchema.parse(rawArgs || {});
  const db = getFirestore();

  const start = contextPeriodStart(args.period);

  // RD-5 PR-L row 5: the subject is the session's owner, decided before the read; the aggregate keeps the principal's own sessions unless privileged.
  const ctxPrincipal = credentialPrincipal(auth);
  const ctxSeesAll = inList(PULSE_PRIV, ctxPrincipal) || hasFleetObserveCapability(auth);
  if (args.sessionId) {
    const owner = sessionOwnerProgramId(args.sessionId);
    if (!authorizePulse(auth, owner, "read").allowed) {
      logDenial({ principal: ctxPrincipal, tool: "pulse_get_context_utilization", subject: owner, code: "FOREIGN_SUBJECT" });
      return jsonResult({ success: false, error: `Access denied: "${ctxPrincipal}" cannot read context for session "${args.sessionId}"` });
    }
    // Return specific session's contextHistory
    const sessionDoc = await db.doc(`tenants/${auth.userId}/sessions/${args.sessionId}`).get();

    if (!sessionDoc.exists) {
      return jsonResult({ success: false, error: "Session not found." });
    }

    const data = sessionDoc.data()!;
    const fullHistory: Array<Record<string, unknown>> = (data.contextHistory as Array<Record<string, unknown>>) || [];

    // Filter by period
    const filtered = fullHistory.filter((entry) => {
      const ts = entry.timestamp as string;
      if (!ts) return false;
      return new Date(ts).getTime() >= start.getTime();
    });

    const curRemaining = data.contextBytes !== undefined ? Number(data.contextBytes) : null;
    // currentContextUsedPct: prefer the stored canonical field; otherwise derive from contextBytes
    // (% remaining) only when in-range (<=100). Legacy raw-byte records (>100) yield null, never a
    // negative pct — same guard as the fleet_health derivation sites (F-2).
    const curUsedPct = data.contextUsedPct !== undefined
      ? Number(data.contextUsedPct)
      : (curRemaining !== null && curRemaining <= 100 ? Math.round((100 - curRemaining) * 100) / 100 : null);
    return jsonResult({
      success: true,
      sessionId: args.sessionId,
      period: args.period,
      count: filtered.length,
      contextHistory: filtered,
      currentContextBytes: curRemaining,
      currentContextUsedPct: curUsedPct,
    });
  }

  // Aggregate across all active sessions
  const sessionsSnap = await db
    .collection(`tenants/${auth.userId}/sessions`)
    .where("archived", "==", false)
    .get();

  const sessionSummaries: Array<Record<string, unknown>> = [];

  for (const doc of sessionsSnap.docs) {
    const data = doc.data();
    if (!ctxSeesAll && data.programId !== ctxPrincipal) continue;
    const fullHistory: Array<Record<string, unknown>> = (data.contextHistory as Array<Record<string, unknown>>) || [];

    // Filter by period
    const filtered = fullHistory.filter((entry) => {
      const ts = entry.timestamp as string;
      if (!ts) return false;
      return new Date(ts).getTime() >= start.getTime();
    });

    if (filtered.length > 0 || data.contextBytes !== undefined) {
      const remaining = data.contextBytes !== undefined ? Number(data.contextBytes) : null;
      // Same F-2 guard: prefer canonical contextUsedPct; derive from contextBytes only when in-range.
      const usedPct = data.contextUsedPct !== undefined
        ? Number(data.contextUsedPct)
        : (remaining !== null && remaining <= 100 ? Math.round((100 - remaining) * 100) / 100 : null);
      sessionSummaries.push({
        sessionId: doc.id,
        programId: data.programId || null,
        currentContextBytes: remaining,
        currentContextUsedPct: usedPct,
        historyCount: filtered.length,
        latestEntry: filtered.length > 0 ? filtered[filtered.length - 1] : null,
      });
    }
  }

  return jsonResult({
    success: true,
    period: args.period,
    activeSessions: sessionSummaries.length,
    sessions: sessionSummaries,
  });
}

// ─── PAUSE/RESUME PROGRAM ─────────────────────────────────────────────────────

const PauseProgramSchema = z.object({
  programId: z.string().max(50),
  reason: z.string().max(500),
});

const ResumeProgramSchema = z.object({
  programId: z.string().max(50),
});

/**
 * Pause a program — suspends task intake but keeps session alive.
 * Paused programs continue sending heartbeats but won't receive dispatched tasks.
 */
export async function pauseProgramHandler(auth: AuthContext, rawArgs: unknown): Promise<ToolResult> {
  const args = PauseProgramSchema.parse(rawArgs);
  const db = getFirestore();

  // RD-5 PR-L row 7 (L-D3): the principal pauses itself; a foreign program needs the literal fleet.admin capability.
  const pz = authorizePulseControl(auth, args.programId);
  if (!pz.allowed) {
    logDenial({ principal: pz.principal, tool: "pulse_pause_program", subject: args.programId, code: "MISSING_CAPABILITY" });
    return jsonResult({ success: false, error: `Access denied: "${pz.principal}" cannot pause "${args.programId}"` });
  }

  // Validate program exists
  const programExists = await isProgramRegistered(auth.userId, args.programId);
  if (!programExists) {
    return jsonResult({ success: false, error: `Unknown program: "${args.programId}"` });
  }

  const programRef = db.doc(`tenants/${auth.userId}/programs/${args.programId}`);

  try {
    await db.runTransaction(async (tx) => {
      const doc = await tx.get(programRef);

      // Create or update program doc
      tx.set(
        programRef,
        {
          paused: true,
          pausedAt: FieldValue.serverTimestamp(),
          pauseReason: args.reason,
          pausedBy: pz.principal,
        },
        { merge: true }
      );
    });

    // Emit telemetry event
    await db.collection(`tenants/${auth.userId}/telemetry`).add({
      event_type: "PROGRAM_PAUSED",
      program_id: args.programId,
      paused_by: pz.principal,
      reason: args.reason,
      timestamp: FieldValue.serverTimestamp(),
    });

    emitAnalyticsEvent(auth.userId, {
      eventType: "program_control",
      programId: pz.principal,
      toolName: "pause_program",
      success: true,
    });

    return jsonResult({
      success: true,
      programId: args.programId,
      paused: true,
      reason: args.reason,
      message: `Program "${args.programId}" paused. Task intake suspended.`,
    });
  } catch (error) {
    return jsonResult({
      success: false,
      error: `Failed to pause program: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

/**
 * Resume a paused program — re-enables task intake.
 */
export async function resumeProgramHandler(auth: AuthContext, rawArgs: unknown): Promise<ToolResult> {
  const args = ResumeProgramSchema.parse(rawArgs);
  const db = getFirestore();

  // RD-5 PR-L row 8 (L-D3): fleet.admin resumes any program; the principal resumes itself only when it paused itself (checked in the transaction).
  const rz = authorizePulseControl(auth, args.programId);
  if (!rz.allowed) {
    logDenial({ principal: rz.principal, tool: "pulse_resume_program", subject: args.programId, code: "MISSING_CAPABILITY" });
    return jsonResult({ success: false, error: `Access denied: "${rz.principal}" cannot resume "${args.programId}"` });
  }

  // Validate program exists
  const programExists = await isProgramRegistered(auth.userId, args.programId);
  if (!programExists) {
    return jsonResult({ success: false, error: `Unknown program: "${args.programId}"` });
  }

  const programRef = db.doc(`tenants/${auth.userId}/programs/${args.programId}`);

  try {
    await db.runTransaction(async (tx) => {
      const doc = await tx.get(programRef);

      if (!doc.exists || !doc.data()?.paused) {
        throw new Error(`Program "${args.programId}" is not paused.`);
      }
      if (!hasFleetAdminCapability(auth) && doc.data()?.pausedBy !== rz.principal) {
        throw new AuthzDenied(`Access denied: "${rz.principal}" cannot resume "${args.programId}" (paused by "${doc.data()?.pausedBy}")`);
      }

      tx.update(programRef, {
        paused: false,
        resumedAt: FieldValue.serverTimestamp(),
        resumedBy: rz.principal,
        pauseReason: FieldValue.delete(),
        pausedAt: FieldValue.delete(),
        pausedBy: FieldValue.delete(),
      });
    });

    // Emit telemetry event
    await db.collection(`tenants/${auth.userId}/telemetry`).add({
      event_type: "PROGRAM_RESUMED",
      program_id: args.programId,
      resumed_by: rz.principal,
      timestamp: FieldValue.serverTimestamp(),
    });

    emitAnalyticsEvent(auth.userId, {
      eventType: "program_control",
      programId: rz.principal,
      toolName: "resume_program",
      success: true,
    });

    return jsonResult({
      success: true,
      programId: args.programId,
      paused: false,
      message: `Program "${args.programId}" resumed. Task intake re-enabled.`,
    });
  } catch (error) {
    if (error instanceof AuthzDenied) {
      logDenial({ principal: rz.principal, tool: "pulse_resume_program", subject: args.programId, code: "NOT_OWNER" });
      return jsonResult({ success: false, error: error.message });
    }
    return jsonResult({
      success: false,
      error: `Failed to resume program: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

/**
 * Check if a program is paused.
 * Used by dispatch governance to prevent task dispatch to paused programs.
 */
export async function isProgramPaused(userId: string, programId: string): Promise<boolean> {
  const db = getFirestore();
  const doc = await db.doc(`tenants/${userId}/programs/${programId}`).get();
  return doc.exists && doc.data()?.paused === true;
}

/**
 * Check if a program is quarantined.
 * Used by dispatch governance to prevent task dispatch to quarantined programs.
 */
export async function isProgramQuarantined(userId: string, programId: string): Promise<boolean> {
  const db = getFirestore();
  const doc = await db.doc(`tenants/${userId}/programs/${programId}`).get();
  return doc.exists && doc.data()?.quarantined === true;
}
