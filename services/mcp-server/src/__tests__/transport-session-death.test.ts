/**
 * GRIDBOT false critical: SESSION_DEATH must carry the credential principal and
 * count sessions, not requests.
 */
const emitEvent = jest.fn();
jest.mock("../modules/events.js", () => ({ emitEvent: (...a: unknown[]) => emitEvent(...a) }));
const validateSession = jest.fn();
jest.mock("../transport/SessionManager.js", () => ({
  SessionManager: jest.fn().mockImplementation(() => ({
    validateSession: (...a: unknown[]) => validateSession(...a),
    createSession: jest.fn(),
    deleteSession: jest.fn(),
  })),
}));
jest.mock("../firebase/client.js", () => ({ getFirestore: jest.fn() }));

import { handleMcpPost } from "../transport/handleMcpPost";

const auth: any = { userId: "u1", keyProgramId: "vector", apiKeyHash: "h", capabilities: [], rateLimitTier: "free" };

function req(sessionId: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "mcp-session-id": sessionId },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/foo" }),
  });
}

const config = { responseQueueTimeout: 10, enableDnsRebindingProtection: false } as any;
const server = (): any => ({ connect: async (t: any) => { t.onmessage = () => {}; } });
const send = (sessionId: string) => handleMcpPost(req(sessionId), auth, server, config);

describe("SESSION_DEATH telemetry", () => {
  beforeEach(() => {
    emitEvent.mockClear();
    validateSession.mockReset().mockResolvedValue({ valid: false, error: "Session not found" });
  });

  it("(a) program_id is the credential principal, not unknown", async () => {
    await send("sess-a");
    const deaths = emitEvent.mock.calls.filter((c) => c[1].event_type === "SESSION_DEATH");
    expect(deaths).toHaveLength(1);
    expect(deaths[0][1].program_id).toBe("vector");
  });

  it("(b) 3 requests with the same invalid id emit 1 event", async () => {
    for (let i = 0; i < 3; i++) await send("sess-b");
    expect(emitEvent.mock.calls.filter((c) => c[1].event_type === "SESSION_DEATH")).toHaveLength(1);
  });

  it("distinct invalid ids each emit once", async () => {
    await send("sess-c1");
    await send("sess-c2");
    expect(emitEvent.mock.calls.filter((c) => c[1].event_type === "SESSION_DEATH")).toHaveLength(2);
  });
});
