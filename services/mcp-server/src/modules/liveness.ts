/**
 * Program liveness: one rule, one window, two stamps.
 *
 * A program is alive when its newest sign of life is under LIVENESS_WINDOW_MS old.
 * Signs of life: `lastHeartbeat` (update_session with lastHeartbeat:true, sent by CLI hooks)
 * and `lastSeen` (stamped by touchProgramLastSeen on every authenticated tool call).
 *
 * Known limit: any client that uses a program's key counts as that program being seen.
 * A local script calling CacheBash with the `iso` key keeps `iso` alive while the ISO
 * session is dead. `source: "lastSeen"` in the result shows when the session heartbeat is old.
 */

import { getFirestore, serverTimestamp } from "../firebase/client.js";

/**
 * 30 min. A CLI program idle at its prompt makes no call and may go 15 to 25 min between
 * hook heartbeats, so the earlier 10 min fleet-health rule marked live programs stale.
 */
export const LIVENESS_WINDOW_MS = 30 * 60 * 1000;

/** Session owners that get no program-registry doc (plan 20 L-D11). Shared with pulse.ts. */
export const PULSE_REGISTRY_SKIP = ["mobile"] as const;

export interface ProgramLiveness {
  state: "alive" | "stale" | "absent";
  lastActiveMs: number | null;
  ageMs: number;
  source: "heartbeat" | "lastSeen" | "none";
}

function toMs(value: unknown): number | null {
  const ms = (value as { toDate?: () => Date } | null | undefined)?.toDate?.()?.getTime();
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function programLiveness(data: Record<string, unknown> | undefined, nowMs: number): ProgramLiveness {
  const heartbeatMs = toMs(data?.lastHeartbeat);
  const lastSeenMs = toMs(data?.lastSeen);
  if (heartbeatMs === null && lastSeenMs === null) {
    return { state: "absent", lastActiveMs: null, ageMs: Infinity, source: "none" };
  }
  const seenWins = lastSeenMs !== null && (heartbeatMs === null || lastSeenMs > heartbeatMs);
  const lastActiveMs = seenWins ? lastSeenMs : heartbeatMs;
  const ageMs = nowMs - (lastActiveMs as number);
  return {
    state: ageMs < LIVENESS_WINDOW_MS ? "alive" : "stale",
    lastActiveMs: lastActiveMs as number,
    ageMs,
    source: seenWins ? "lastSeen" : "heartbeat",
  };
}

/** Minimum gap between lastSeen writes for one program on one instance. */
const TOUCH_THROTTLE_MS = 60_000;
const TOUCH_MAP_MAX = 1000;
const TOUCH_MAP_TTL_MS = 10 * 60_000;
const lastTouch = new Map<string, number>();

/** Test hook: clears the per-instance throttle. */
export function resetLivenessThrottle(): void {
  lastTouch.clear();
}

/**
 * Stamp lastSeen on the caller's own program doc. Fire and forget: a failed stamp
 * never fails the tool call. programId is the key's own program, never a request argument.
 */
export function touchProgramLastSeen(userId: string, programId: string | undefined): void {
  if (!userId || !programId) return;
  if ((PULSE_REGISTRY_SKIP as readonly string[]).includes(programId)) return;
  const now = Date.now();
  const key = `${userId}:${programId}`;
  const prev = lastTouch.get(key);
  if (prev !== undefined && now - prev < TOUCH_THROTTLE_MS) return;
  lastTouch.set(key, now);
  if (lastTouch.size > TOUCH_MAP_MAX) {
    for (const [k, t] of lastTouch) if (now - t > TOUCH_MAP_TTL_MS) lastTouch.delete(k);
  }
  try {
    void getFirestore()
      .doc(`tenants/${userId}/sessions/_meta/programs/${programId}`)
      .set({ programId, lastSeen: serverTimestamp() }, { merge: true })
      .catch((err: unknown) => {
        console.warn(`[liveness] lastSeen stamp failed for ${programId}: ${err instanceof Error ? err.message : String(err)}`);
      });
  } catch (err) {
    console.warn(`[liveness] lastSeen stamp failed for ${programId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
