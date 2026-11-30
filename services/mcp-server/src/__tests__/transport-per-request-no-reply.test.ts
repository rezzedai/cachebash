/** A POST that holds no request is answered at once. */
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

const response = { jsonrpc: "2.0", id: 5, result: {} };
const nullId = { method: "x", id: null };

describe.each(ENTRIES)("%s endpoint", (_name, entry) => {
  it.each<[string, unknown]>([
    ["a result response only", response],
    ["an error response only", { jsonrpc: "2.0", id: 5, error: { code: -1, message: "m" } }],
    ["a method with a null id", nullId],
    ["a batch of a response and a notification", [response, { jsonrpc: "2.0", method: "notifications/initialized" }]],
    ["a notification", { jsonrpc: "2.0", method: "notifications/initialized" }],
  ])("%s gets 202 at once", async (_n, body) => {
    const call = await post(entry, body);
    expect(call.done).toBe(true);
    expect(call.response!.status).toBe(202);
    expect(call.response!.headers.get("mcp-session-id")).toBe("s1");
    expect(await call.response!.text()).toBe("");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("an initialize without an id gets 202 at once with the new session id", async () => {
    const call = await post(entry, { jsonrpc: "2.0", method: "initialize" }, null);
    expect(call.done).toBe(true);
    expect(call.response!.status).toBe(202);
    expect(call.response!.headers.get("mcp-session-id")).toMatch(/^[0-9a-f]{32}$/);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("an empty batch gets 204 at once", async () => {
    const call = await post(entry, []);
    expect(call.done).toBe(true);
    expect(call.response!.status).toBe(204);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("a batch of a response and a request waits for the request and returns one reply", async () => {
    handlerGates.set("A", gate());
    const call = await post(entry, [response, callMsg("A", 7)]);
    expect(call.done).toBe(false);
    handlerGates.get("A")!.open(); await settle();
    expect(call.response!.status).toBe(200);
    const reply = (await call.response!.json()) as any;
    expect(Array.isArray(reply)).toBe(false);
    expect(reply.id).toBe(7);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each<[string, string | number]>([["a string id", "abc"], ["the numeric id 0", 0]])(
    "a request with %s gets its reply",
    async (_n, id) => {
      const call = await post(entry, { ...callMsg("A"), id });
      expect(call.response!.status).toBe(200);
      expect(((await call.response!.json()) as any).id).toBe(id);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it.each<[string, unknown]>([["response only", response], ["method with a null id", nullId]])(
    "does not call handleRequest when nothing is awaited (%s)",
    async (_n, body) => {
      const handle = jest.spyOn(CustomHTTPTransport.prototype, "handleRequest");
      const deliver = jest.spyOn(CustomHTTPTransport.prototype, "deliver");
      await post(entry, body);
      expect(handle).not.toHaveBeenCalled();
      expect(deliver).toHaveBeenCalledTimes(1);
    },
  );

  it.each<[string, string]>([
    ["a string", '"x-marker-123"'],
    ["a string with a line that looks like a frame", '"x\\n    at x-marker-123"'],
    ["a batch of a string", '["x-marker-123"]'],
  ])("logs the error name and frames only, without the body (%s)", async (_n, body) => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    const call = await post(entry, body);
    expect(call.response!.status).toBe(500);
    expect(log).toHaveBeenCalledTimes(1);
    const logged = log.mock.calls[0].map(String).join("\n");
    expect(logged).not.toContain("x-marker-123");
    expect(logged).not.toContain("operator");
    expect(logged).toContain("TypeError");
    expect(logged).toMatch(/\n\s*at /);
  });

  it.each(["5", '"x"', "null", "true", "[5]"])("the body %s gets 500 without the runtime error text", async (body) => {
    const call = await post(entry, body);
    expect(call.response!.status).toBe(500);
    expect(await call.response!.json()).toEqual({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  });
});
