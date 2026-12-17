// Only operational facts cross this boundary. Never pass a request, message or exception.
export type Observation = Readonly<{
  at: string;
  connection: number;
  operation: "handshake" | "close" | "send" | "publish" | "read" | "subscribe" |
    "unsubscribe" | "replay" | "invalid" | "backpressure";
  error?: string;
  requestId?: string;
  messageId?: string;
  seq?: number;
  count?: number;
  queued?: number;
  durationMs?: number;
}>;

export type Observer = (event: Observation) => void | Promise<void>;
type Detail = Omit<Observation, "at" | "connection">;
export type Report = (event: Detail) => void;

// Defer callbacks beyond the operation. A failed or stalled observer cannot
// change its result or accumulate an unbounded number of pending callbacks.
export function reporter(observer?: Observer): (connection: number) => Report {
  if (!observer) return () => () => {};
  let pending = 0;
  const emit = (connection: number, event: Detail) => {
    if (pending >= 1024) return;
    const record = Object.freeze({
      ...event, connection, at: new Date().toISOString(),
      requestId: event.requestId && event.requestId.length <= 128 ? event.requestId : undefined,
      messageId: event.messageId && event.messageId.length <= 128 ? event.messageId : undefined,
    });
    pending++;
    queueMicrotask(async () => {
      try { await observer(record); }
      catch { /* Diagnostic failures never become routing errors. */ }
      finally { pending--; }
    });
  };

  // Count successful fragments per connection before scheduling any async work.
  return connection => {
    let published = 0;
    return event => {
      if (event.operation === "publish") {
        if (event.error) return emit(connection, event);
        if (++published < 4096) return;
      }
      if (published) {
        emit(connection, { operation: "publish", count: published });
        published = 0;
      }
      if (event.operation !== "publish") emit(connection, event);
    };
  };
}
