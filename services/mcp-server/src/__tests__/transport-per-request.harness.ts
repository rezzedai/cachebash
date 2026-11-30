/** Test fixture (not a testMatch file): in-memory session store and gates the test controls. */
export type Gate = { promise: Promise<void>; open: () => void };
export function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

/** session id -> gate that holds the session write, so a test controls when validation ends */
export const sessionGates = new Map<string, Gate>();
/** tool call tag -> gate that holds the tool handler */
export const handlerGates = new Map<string, Gate>();
export const sessions = new Map<string, any>();
export const reads: { tag: string; who: string }[] = [];

export const fakeDb = {
  doc: (path: string) => ({
    set: async (v: any) => void sessions.set(path, v),
    get: async () => ({ exists: sessions.has(path), data: () => sessions.get(path) }),
    update: async () => { await sessionGates.get(path.split("/").pop()!)?.promise; },
    delete: async () => void sessions.delete(path),
  }),
  collection: () => ({ add: async () => ({}) }),
};

/** The mocked tool: records and returns the auth context it was given. */
export async function tool(auth: any, args: any) {
  const who = `${auth.userId}/${auth.apiKeyHash}`;
  reads.push({ tag: args.tag, who });
  await handlerGates.get(args.tag)?.promise;
  return { content: [{ type: "text", text: `tag=${args.tag} who=${who}` }] };
}

export function seed(userId: string, sessionId: string): void {
  sessions.set(`tenants/${userId}/mcp_sessions/${sessionId}`, { sessionId, userId, lastActivity: Date.now(), createdAt: Date.now() });
}

export const settle = async () => {
  for (let i = 0; i < 20; i++) {
    for (let j = 0; j < 100; j++) await Promise.resolve();
    await new Promise((r) => setImmediate(r));
  }
};

export function raw(sessionId: string | undefined, body: unknown, method = "POST", extra: Record<string, string> = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", ...extra };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  return new Request("http://localhost/v1/mcp", {
    method,
    headers,
    body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
}

export const callMsg = (tag: string, id: number = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "dispatch_get_tasks", arguments: { tag } } });
