/** One Server and one transport per POST. */
import { gate, sessionGates, handlerGates, sessions, reads, seed, settle, raw, callMsg } from "./transport-per-request.harness";
import { ALL_MAPPED_CAPABILITIES } from "./allCapabilities";

jest.mock("../firebase/client", () => ({ getFirestore: () => require("./transport-per-request.harness").fakeDb, serverTimestamp: () => 0 }));
jest.mock("@octokit/rest", () => ({ Octokit: class {} }));
jest.mock("../modules/events", () => ({ emitEvent: jest.fn() }));
jest.mock("../middleware/gate", () => ({ generateCorrelationId: () => "c", createAuditLogger: () => ({ log: jest.fn(), error: jest.fn() }) }));
jest.mock("../modules/ledger", () => ({ logToolCall: jest.fn() }));
jest.mock("../modules/trace", () => ({ traceToolCall: jest.fn(), queryTracesHandler: jest.fn() }));
jest.mock("../middleware/usage", () => ({ incrementUsage: jest.fn(), incrementSeatUsage: jest.fn() }));
jest.mock("../middleware/sessionCompliance", () => ({ checkSessionCompliance: async () => ({ allowed: true }), resetTransportCompliance: jest.fn() }));
jest.mock("../middleware/pricingEnforce", () => ({ checkPricing: async () => ({ allowed: true }) }));
jest.mock("../tools", () => ({ TOOL_DEFINITIONS: [], TOOL_HANDLERS: { dispatch_get_tasks: (a: any, b: any) => require("./transport-per-request.harness").tool(a, b) } }));
jest.mock("../modules/dispatch/index", () => ({
  getTasksHandler: (a: any, b: any) => require("./transport-per-request.harness").tool(a, b),
  createTaskHandler: jest.fn(), claimTaskHandler: jest.fn(), completeTaskHandler: jest.fn(),
}));

import { handleIsoRequest } from "../iso/isoServer";
import { handleMainMcpRequest } from "../transport/buildMcpServer";
import { CustomHTTPTransport } from "../transport/CustomHTTPTransport";

type Entry = (r: Request, a: any) => Promise<Response>;
const ENTRIES: Record<string, Entry> = {
  main: async (r, a) => {
    const { response, headers } = await handleMainMcpRequest(r, a);
    return new Response(response.body, { status: response.status, headers });
  },
  iso: handleIsoRequest,
};
const PATHS = (process.env.ENTRY_PATHS || "main,iso").split(",");

let keyCounter = 0;
const auth = (userId: string, key = `key-${userId}`): any => ({ userId, apiKeyHash: key, keyProgramId: "iso", programId: "iso", capabilities: ALL_MAPPED_CAPABILITIES, rateLimitTier: "internal" });
const text = async (r: Response) => (r.status === 204 ? "204" : JSON.stringify(await r.json()));

/** Starts a call and tracks whether it has been answered without any timer firing. */
function start(entry: Entry, request: Request, a: any) {
  const call = { done: false, response: undefined as unknown as Promise<Response> };
  call.response = entry(request, a).then((r) => { call.done = true; return r; });
  return call;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  for (const m of ["log", "warn", "debug"] as const) jest.spyOn(console, m).mockImplementation(() => {});
  sessionGates.clear(); handlerGates.clear(); sessions.clear(); reads.length = 0;
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe.each(PATHS)("%s endpoint", (path) => {
  const entry: Entry = (r, a) => ENTRIES[path](r, a);

  describe.each([
    ["same session", "tenantA", "s1", "tenantA", "s1"],
    ["same tenant, two sessions", "tenantA", "s1", "tenantA", "s2"],
    ["two tenants", "tenantA", "s1", "tenantB", "s2"],
  ])("two overlapping POSTs, %s", (_n, tA, sA, tB, sB) => {
    it.each([["B", "A"], ["A", "B"]])("%s finishes first", async (first, second) => {
      seed(tA, sA); seed(tB, sB);
      handlerGates.set("A", gate()); handlerGates.set("B", gate());
      const calls: any = {};
      calls.A = start(entry, raw(sA, callMsg("A")), auth(tA, "keyA")); await settle();
      calls.B = start(entry, raw(sB, callMsg("B")), auth(tB, "keyB")); await settle();
      handlerGates.get(first)!.open(); await settle();
      expect([calls[first].done, calls[second].done]).toEqual([true, false]);
      handlerGates.get(second)!.open(); await settle();
      expect(calls[second].done).toBe(true);
      expect(await text(await calls.A.response)).toContain(`tag=A who=${tA}/keyA`);
      expect(await text(await calls.B.response)).toContain(`tag=B who=${tB}/keyB`);
    });
  });

  it.each([["two tenants", "tenantB"], ["same tenant, two keys", "tenantA"]])(
    "two POSTs released together, %s",
    async (_n, tB) => {
      seed("tenantA", "s1"); seed(tB, "s2");
      sessionGates.set("s1", gate()); sessionGates.set("s2", gate());
      const a = start(entry, raw("s1", callMsg("A")), auth("tenantA", "keyA"));
      const b = start(entry, raw("s2", callMsg("B")), auth(tB, "keyB")); await settle();
      sessionGates.get("s1")!.open(); sessionGates.get("s2")!.open(); await settle();
      expect([a.done, b.done]).toEqual([true, true]);
      expect(reads.map((r) => `${r.tag} ${r.who}`).sort()).toEqual(["A tenantA/keyA", `B ${tB}/keyB`]);
      expect(await text(await a.response)).toContain("tag=A who=tenantA/keyA");
      expect(await text(await b.response)).toContain(`tag=B who=${tB}/keyB`);
    },
  );

  it("a batch of two requests gets two replies, after the slower one", async () => {
    seed("tenantA", "s1");
    handlerGates.set("A", gate());
    const call = start(entry, raw("s1", [callMsg("A", 1), callMsg("B", 2)]), auth("tenantA")); await settle();
    expect(call.done).toBe(false);
    handlerGates.get("A")!.open(); await settle();
    const replies = (await (await call.response).json()) as any[];
    expect(replies.map((r: any) => r.id).sort()).toEqual([1, 2]);
  });

  it("the 120 s fallback answers 204 and closes the transport", async () => {
    seed("tenantA", "s1");
    handlerGates.set("A", gate()); handlerGates.set("B", gate());
    const send = jest.spyOn(CustomHTTPTransport.prototype, "send");
    const a = start(entry, raw("s1", callMsg("A")), auth("tenantA")); await settle();
    await jest.advanceTimersByTimeAsync(120_000); await settle();
    expect((await a.response).status).toBe(204);
    const b = start(entry, raw("s1", callMsg("B")), auth("tenantA")); await settle();
    handlerGates.get("A")!.open(); await settle();
    expect(b.done).toBe(false);
    handlerGates.get("B")!.open(); await settle();
    const body = await text(await b.response);
    expect(body).toContain("tag=B");
    expect(body).not.toContain("tag=A");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a heartbeat", { jsonrpc: "2.0", method: "notifications/heartbeat" }, 204],
    ["notifications/cancelled", { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, 202],
  ])("%s in a second POST while a call is open", async (_n, message, status) => {
    seed("tenantA", "s1"); seed("tenantB", "s2");
    handlerGates.set("A", gate());
    const a = start(entry, raw("s1", callMsg("A")), auth("tenantA", "keyA")); await settle();
    expect((await entry(raw("s2", message), auth("tenantB"))).status).toBe(status);
    handlerGates.get("A")!.open(); await settle();
    expect(a.done).toBe(true);
    expect(await text(await a.response)).toContain("tag=A who=tenantA/keyA");
  });

  it("routing does not depend on the session header", async () => {
    seed("tenantA", "s1");
    handlerGates.set("A", gate()); handlerGates.set("B", gate());
    const a = start(entry, raw("s1", callMsg("A")), auth("tenantA", "keyA")); await settle();
    const b = start(entry, raw("s1", callMsg("B")), auth("tenantB", "keyB")); await settle();
    handlerGates.get("A")!.open(); await settle();
    expect([a.done, b.done]).toEqual([true, false]);
    handlerGates.get("B")!.open(); await settle();
    expect(await text(await a.response)).toContain("who=tenantA/keyA");
    expect(await text(await b.response)).toContain("who=tenantB/keyB");
  });

  it("keeps the status and headers of the other methods and errors", async () => {
    seed("tenantA", "s1");
    const a = auth("tenantA", `parity-${keyCounter++}`);
    const init = await entry(raw(undefined, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }), a);
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toMatch(/^[0-9a-f]{32}$/);
    const rows: [Request, number][] = [
      [raw("s1", { jsonrpc: "2.0", method: "notifications/initialized" }), 202],
      [raw("s1", { jsonrpc: "2.0", method: "notifications/heartbeat" }), 204],
      [raw("s1", "{not json"), 500],
      [raw(undefined, callMsg("x")), 400],
      [raw("s1", { jsonrpc: "2.0", id: 1, method: "initialize" }), 400],
      [raw("s1", callMsg("x"), "POST", { "content-type": "text/plain" }), 400],
      [raw("s1", undefined, "GET"), 405],
      [raw("s1", undefined, "PUT"), 405],
      [raw("s1", undefined, "DELETE"), 200],
    ];
    for (const [request, status] of rows) expect((await entry(request, a)).status).toBe(status);
    const unknown = await entry(raw("s1", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "no_such_tool", arguments: {} } }), a);
    expect(await text(unknown)).toMatch(/Unknown tool|not available|Insufficient capability/);
  });
});

(PATHS.includes("main") ? describe : describe.skip)("rate limit headers", () => {
  it("are returned with the POST that produced them", async () => {
    seed("tenantA", "s1");
    handlerGates.set("A", gate());
    const key = `rl-${keyCounter++}`;
    const a = start(ENTRIES.main, raw("s1", callMsg("A")), auth("tenantA", key)); await settle();
    const b = await ENTRIES.main(raw("s1", callMsg("B")), auth("tenantA", key));
    handlerGates.get("A")!.open(); await settle();
    const ra = Number((await a.response).headers.get("x-ratelimit-remaining"));
    const rb = Number(b.headers.get("x-ratelimit-remaining"));
    expect(ra).toBe(rb + 1);
  });
});

describe("CustomHTTPTransport instance", () => {
  it("handles one request only", async () => {
    const t = new CustomHTTPTransport("s1", 10);
    await t.deliver([]);
    await expect(t.handleRequest([])).rejects.toThrow("one request only");
    const u = new CustomHTTPTransport("s1", 10);
    const first = u.handleRequest([]);
    await expect(u.handleRequest([])).rejects.toThrow("one request only");
    await jest.advanceTimersByTimeAsync(10);
    await expect(first).resolves.toEqual([]);
  });

  it("send after close is a no-op", async () => {
    const t = new CustomHTTPTransport("s1", 10);
    await t.close();
    await expect(t.send({ jsonrpc: "2.0", id: 1, result: {} })).resolves.toBeUndefined();
  });
});
