/**
 * VECTOR dispatch_01a2817e: dispatch() read TENSOR 1,014 h stale while Flynn had it running in
 * Claude Desktop. Liveness read one field (lastHeartbeat, written only by update_session) with
 * three different windows. Fix: every authenticated tool call stamps lastSeen, and one rule
 * (modules/liveness.ts, 30 min, newest of lastHeartbeat and lastSeen) feeds all three readers.
 *
 * Emulator-free: real REST router, real handlers, stateful in-memory Firestore.
 * Each test uses its own program id so the per-instance 60 s throttle never leaks between tests.
 */

import type { AuthContext } from "../auth/authValidator";
import * as http from "http";
import { createRestRouter } from "../transport/rest";
import { validateAuth } from "../auth/authValidator.js";
import { queryTargetState } from "../modules/wake/onDemandWake";
import { getFleetHealthHandler } from "../modules/pulse";
import { gspBootstrapHandler } from "../modules/gsp";
import { enforceRateLimit } from "../middleware/rateLimiter.js";

const USER = "uid-live";
const MIN = 60_000;
const programPath = (id: string) => `tenants/${USER}/sessions/_meta/programs/${id}`;
const PROGRAMS_COL = `tenants/${USER}/sessions/_meta/programs`;

let docStore: Record<string, Record<string, unknown>>;
let stampWrites: Array<{ path: string; data: Record<string, unknown> }>;
let failStamp = false;
let clockOffset = 0;
const realNow = Date.now.bind(Date);

/** A Firestore-Timestamp stand-in fixed at `ms` epoch. */
const tsAt = (ms: number) => ({ toDate: () => new Date(ms) });
const tsAgo = (agoMs: number) => tsAt(realNow() + clockOffset - agoMs);

function emptyQuery() {
  const chain: any = {
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    async get() { return { docs: [], empty: true, size: 0 }; },
  };
  return chain;
}

const mockDb = {
  doc: (path: string) => ({
    async get() {
      const data = docStore[path];
      return { exists: data !== undefined, id: path.split("/").pop(), data: () => data };
    },
    set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
      if (failStamp) return Promise.reject(new Error("stamp rejected"));
      stampWrites.push({ path, data });
      docStore[path] = opts?.merge ? { ...(docStore[path] || {}), ...data } : data;
      return Promise.resolve();
    },
  }),
  collection: (path: string) => {
    if (path !== PROGRAMS_COL) return emptyQuery();
    return {
      ...emptyQuery(),
      async get() {
        const docs = Object.keys(docStore)
          .filter((p) => p.startsWith(`${PROGRAMS_COL}/`))
          .map((p) => ({ id: p.split("/").pop()!, data: () => docStore[p] }));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
  },
};

jest.mock("../firebase/client.js", () => ({
  getFirestore: jest.fn(() => mockDb),
  serverTimestamp: jest.fn(() => {
    const t = Date.now();
    return { toDate: () => new Date(t) };
  }),
}));
jest.mock("../middleware/gate.js", () => ({
  verifySource: jest.fn((_c: string, auth: AuthContext) => auth.keyProgramId),
  isAdmin: jest.fn(() => false),
  logAudit: jest.fn(),
  generateCorrelationId: jest.fn(() => "mock-corr-id"),
  createAuditLogger: jest.fn(() => ({ log: jest.fn(), error: jest.fn() })),
}));
jest.mock("../auth/authValidator.js", () => ({ validateAuth: jest.fn() }));
jest.mock("../tools.js", () => ({
  TOOL_HANDLERS: {
    dispatch_get_tasks: jest.fn(async () => ({ content: [{ type: "text", text: JSON.stringify({ success: true, tasks: [] }) }] })),
  },
  TOOL_DEFINITIONS: [],
}));
jest.mock("../modules/ledger.js", () => ({ logToolCall: jest.fn() }));
jest.mock("../modules/trace.js", () => ({ traceToolCall: jest.fn() }));
jest.mock("../modules/events.js", () => ({ emitEvent: jest.fn() }));
jest.mock("../modules/analytics.js", () => ({ emitAnalyticsEvent: jest.fn() }));
jest.mock("../middleware/rateLimiter.js", () => ({
  enforceRateLimit: jest.fn(() => ({ allowed: true })),
  checkAuthRateLimit: jest.fn(() => true),
}));
jest.mock("../middleware/sessionCompliance.js", () => ({
  checkSessionCompliance: jest.fn(async () => ({ allowed: true })),
  resetTransportCompliance: jest.fn(),
}));
jest.mock("../middleware/pricingEnforce.js", () => ({ checkPricing: jest.fn(async () => ({ allowed: true })) }));
jest.mock("../middleware/usage.js", () => ({ incrementUsage: jest.fn(), incrementSeatUsage: jest.fn() }));
jest.mock("../middleware/circuitBreaker.js", () => ({ checkCircuitBreaker: jest.fn(async () => ({ allowed: true })) }));
jest.mock("../modules/openapi.js", () => ({ generateOpenApiSpec: jest.fn(() => ({})) }));
jest.mock("../modules/dream.js", () => ({ dreamPeekHandler: jest.fn(), dreamActivateHandler: jest.fn() }));

const authFor = (programId: string, capabilities: string[]): AuthContext => ({
  userId: USER,
  apiKeyHash: "hash",
  encryptionKey: Buffer.from("abc"),
  keyProgramId: programId as any,
  capabilities,
  rateLimitTier: "paid",
} as AuthContext);

const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("liveness counts every authenticated call", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer(createRestRouter());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  beforeEach(() => {
    docStore = {};
    stampWrites = [];
    failStamp = false;
    clockOffset = 0;
    jest.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    (enforceRateLimit as jest.Mock).mockReturnValue({ allowed: true });
  });
  afterEach(() => jest.restoreAllMocks());

  async function getTasks(programId: string, caps = ["dispatch.read"]) {
    (validateAuth as jest.Mock).mockResolvedValue(authFor(programId, caps));
    const res = await fetch(`${baseUrl}/v1/tasks`, { headers: { Authorization: "Bearer cb_test" } });
    const body = (await res.json()) as any;
    await flush();
    return { status: res.status, body };
  }

  async function fleetEntry(programId: string) {
    const out = parse((await getFleetHealthHandler(authFor("vector", ["fleet.read"]), {})) as never);
    return out.programs.find((p: any) => p.programId === programId);
  }

  it("1. a program whose only activity is a get_tasks call reads alive in queryTargetState and get_fleet_health", async () => {
    const res = await getTasks("tensor");
    expect(res.status).toBe(200);

    const target = await queryTargetState(USER, "tensor");
    expect(target.targetState).toBe("alive");

    const entry = await fleetEntry("tensor");
    expect(entry.state).not.toBe("stale");
    expect(entry.livenessSource).toBe("lastSeen");
  });

  it("2. lastHeartbeat 14 min old and no lastSeen reads alive in fleet health and the gsp fleet block", async () => {
    docStore[programPath("iso")] = { programId: "iso", currentState: "working", lastHeartbeat: tsAgo(14 * MIN) };

    const entry = await fleetEntry("iso");
    expect(entry.state).toBe("working");
    expect(entry.livenessSource).toBe("heartbeat");

    docStore[`tenants/${USER}/programs/iso`] = { programId: "iso", active: true, groups: [], tags: [] };
    const boot = parse((await gspBootstrapHandler(authFor("iso", ["gsp.write"]), { agentId: "iso", depth: "standard" })) as never);
    const gspEntry = boot.payload.context.fleetHealth.programs.find((p: any) => p.programId === "iso");
    expect(gspEntry.state).toBe("working");
  });

  it("3. heartbeat 31 min old and lastSeen 31 min old reads stale in all three readers", async () => {
    docStore[programPath("old")] = { programId: "old", currentState: "working", lastHeartbeat: tsAgo(31 * MIN), lastSeen: tsAgo(31 * MIN) };

    expect((await queryTargetState(USER, "old")).targetState).toBe("stale");
    expect((await fleetEntry("old")).state).toBe("stale");

    docStore[`tenants/${USER}/programs/old`] = { programId: "old", active: true, groups: [], tags: [] };
    const boot = parse((await gspBootstrapHandler(authFor("old", ["gsp.write"]), { agentId: "old", depth: "standard" })) as never);
    expect(boot.payload.context.fleetHealth.programs.find((p: any) => p.programId === "old").state).toBe("stale");
  });

  it("4. two calls 10 s apart write once; a call 61 s after the first writes again", async () => {
    await getTasks("throttled");
    clockOffset += 10_000;
    await getTasks("throttled");
    expect(stampWrites.filter((w) => w.path === programPath("throttled"))).toHaveLength(1);

    clockOffset += 51_000;
    await getTasks("throttled");
    expect(stampWrites.filter((w) => w.path === programPath("throttled"))).toHaveLength(2);
    expect(stampWrites[0].data.programId).toBe("throttled");
    expect(stampWrites[0].data.lastSeen).toBeDefined();
  });

  it("5. a rate-limited call and a capability-denied call write nothing", async () => {
    (enforceRateLimit as jest.Mock).mockReturnValue({ allowed: false, retryAfter: 5, tier: "paid", limit: 1, remaining: 0, resetAt: new Date(), scope: "key" });
    const limited = await getTasks("limited");
    expect(limited.status).toBe(429);

    (enforceRateLimit as jest.Mock).mockReturnValue({ allowed: true });
    const denied = await getTasks("denied", ["fleet.read"]);
    expect(denied.status).toBe(403);

    expect(stampWrites).toHaveLength(0);
  });

  it("6. a stamp write that rejects does not change the tool result", async () => {
    failStamp = true;
    const res = await getTasks("failing");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(stampWrites).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("failing"));
  });
});
