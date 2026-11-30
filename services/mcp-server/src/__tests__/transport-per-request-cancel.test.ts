/** Every request of a POST gets its reply, whatever else the same POST holds. */
import { gate, handlerGates, sessionGates, sessions, reads, seed, settle, raw, callMsg } from "./transport-per-request.harness";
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
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

type Entry = (r: Request, a: any) => Promise<Response>;
const ENTRIES: [string, Entry][] = [
  ["main", async (r, a) => {
    const { response, headers } = await handleMainMcpRequest(r, a);
    return new Response(response.body, { status: response.status, headers });
  }],
  ["iso", handleIsoRequest],
];

const auth: any = { userId: "tenantA", apiKeyHash: "key-no-reply", keyProgramId: "iso", programId: "iso", capabilities: ALL_MAPPED_CAPABILITIES, rateLimitTier: "internal" };

/** Sends one body and reports whether it was answered while no timer fired. */
async function post(entry: Entry, body: unknown, sessionId: string | null = "s1") {
  const call = { done: false, response: undefined as Response | undefined };
  void entry(raw(sessionId ?? undefined, body), auth).then((r) => { call.done = true; call.response = r; });
  await settle();
  return call;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  for (const m of ["log", "warn", "debug"] as const) jest.spyOn(console, m).mockImplementation(() => {});
  sessionGates.clear(); handlerGates.clear(); sessions.clear(); reads.length = 0;
  seed("tenantA", "s1");
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const cancel = (requestId: unknown) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
const call = (id: number) => callMsg(`t${id}`, id);

describe.each(ENTRIES)("%s endpoint", (_name, entry) => {
  /** Posts and returns the reply ids, after checking the POST was answered with 200 and left no timer. */
  async function replyIds(body: unknown, sessionId: string | null = "s1") {
    const answered = await post(entry, body, sessionId);
    expect(answered.done).toBe(true);
    expect(answered.response!.status).toBe(200);
    expect(jest.getTimerCount()).toBe(0);
    const json = (await answered.response!.json()) as any;
    return (Array.isArray(json) ? json : [json]).map((r) => r.id).sort();
  }

  it.each<[string, unknown, number[]]>([
    ["cancel after the request", [call(1), cancel(1)], [1]],
    ["cancel before the request", [cancel(1), call(1)], [1]],
    ["cancel of 1 of 2", [call(1), call(2), cancel(1)], [1, 2]],
    ["cancel of id 0", [call(0), cancel(0)], [0]],
    ["cancel of a repeated id", [call(1), call(1), cancel(1)], [1, 1]],
    ["cancel of an unknown id", [call(1), cancel(99)], [1]],
    ["a request named notifications/cancelled", { jsonrpc: "2.0", id: 4, method: "notifications/cancelled", params: { requestId: 1 } }, [4]],
  ])("%s", async (_n, body, ids) => {
    expect(await replyIds(body)).toEqual(ids);
  });

  it.each<[string, unknown]>([
    ["ping that names a related task", { jsonrpc: "2.0", id: 6, method: "ping", params: { _meta: { "io.modelcontextprotocol/related-task": { taskId: "x" } } } }],
    ["unknown method that names a related task", { jsonrpc: "2.0", id: 6, method: "nope/x", params: { _meta: { "io.modelcontextprotocol/related-task": { taskId: "x" } } } }],
    ["tool call that asks for a task", { ...call(6), params: { ...call(6).params, task: { ttl: 1 } } }],
  ])("a %s gets its reply", async (_n, body) => {
    expect(await replyIds(body)).toEqual([6]);
  });

  it("another notification in a batch with a request reaches the Server", async () => {
    // The SDK calls `this.oninitialized` when notifications/initialized arrives; a prototype accessor observes it.
    const initialized = jest.fn();
    Object.defineProperty(Server.prototype, "oninitialized", { configurable: true, get: () => initialized, set: () => {} });
    try {
      expect(await replyIds([call(1), { jsonrpc: "2.0", method: "notifications/initialized" }])).toEqual([1]);
      expect(initialized).toHaveBeenCalledTimes(1);
    } finally {
      delete (Server.prototype as { oninitialized?: unknown }).oninitialized;
    }
  });

  it("a request named notifications/cancelled is told the method is not found", async () => {
    const answered = await post(entry, { jsonrpc: "2.0", id: 4, method: "notifications/cancelled" });
    expect(((await answered.response!.json()) as any).error.code).toBe(-32601);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("a batch of request, cancel and null gets 500 at once", async () => {
    const answered = await post(entry, [call(1), cancel(1), null]);
    expect(answered.done).toBe(true);
    expect(answered.response!.status).toBe(500);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("null and 5 after an initialize reach the feed loop and do not stop it", async () => {
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
    expect(await replyIds([init, cancel(1), null, 5], null)).toEqual([1]);
  });
});
