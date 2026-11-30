import { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isJSONRPCNotification, isJSONRPCRequest, JSONRPCMessage, MessageExtraInfo, RequestId } from "@modelcontextprotocol/sdk/types.js";

/** The ids a POST gets replies for: those of its requests. A POST with none has nothing to wait for. */
export function requestIds(messages: JSONRPCMessage[]): RequestId[] {
  return messages.filter(isJSONRPCRequest).map((m) => m.id);
}

/**
 * A cancel notification is not given to the Server: the SDK sends no reply for a cancelled request, so this POST
 * would wait for it until the timeout. The protocol lets a receiver ignore a cancel. A request of the same name is
 * not a notification and gets its reply.
 */
function isCancelNotification(message: JSONRPCMessage): boolean {
  return isJSONRPCNotification(message) && message.method === "notifications/cancelled";
}

/**
 * Transport for exactly one POST. handleMcpPost makes a new one, with a new Server, for each POST and closes both
 * when the POST is answered. The session id is fixed at construction.
 */
export class CustomHTTPTransport implements Transport {
  private used = false;
  private closed = false;
  /** Request ids of this POST that have no reply yet (one entry per request, so a repeated id needs two replies). */
  private awaiting: RequestId[] = [];
  private replies: JSONRPCMessage[] = [];
  private finish?: () => void;

  public onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void;
  public onerror?: (error: Error) => void;
  public onclose?: () => void;

  constructor(public readonly sessionId: string, private readonly responseTimeoutMs: number) {}

  async start(): Promise<void> {}

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.finish?.();
    this.onclose?.();
  }

  /** Keeps a reply to one of this POST's requests. Anything else, and anything after close, is dropped. */
  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed || "method" in message || !("id" in message)) return;
    const index = this.awaiting.indexOf(message.id as RequestId);
    if (index === -1) return;
    this.awaiting.splice(index, 1);
    this.replies.push(message);
    if (this.awaiting.length === 0) this.finish?.();
  }

  /**
   * Feeds the messages to the Server and resolves with the replies: when every request has one, or with those that
   * arrived when the timeout ends. The transport is closed before this resolves. One call per instance.
   */
  async handleRequest(messages: JSONRPCMessage[]): Promise<JSONRPCMessage[]> {
    if (this.used) throw new Error("CustomHTTPTransport handles one request only");
    this.used = true;
    this.awaiting = requestIds(messages);

    let timer: NodeJS.Timeout | undefined;
    const answered = new Promise<void>((resolve) => { this.finish = resolve; });
    try {
      for (const message of messages) {
        if (isCancelNotification(message)) continue;
        this.onmessage?.(message);
      }
      timer = setTimeout(() => this.finish?.(), this.responseTimeoutMs);
      await answered;
      return this.replies;
    } finally {
      clearTimeout(timer);
      await this.close();
    }
  }

  /** For a POST without a request: delivers the messages without waiting for anything. */
  async deliver(messages: JSONRPCMessage[]): Promise<void> {
    if (this.used) throw new Error("CustomHTTPTransport handles one request only");
    this.used = true;
    try {
      for (const message of messages) {
        this.onmessage?.(message);
      }
    } finally {
      await this.close();
    }
  }
}
