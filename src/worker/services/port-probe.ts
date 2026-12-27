import type { PortTarget } from "../domain/port-checks";

const MAX_GREETING_BYTES = 8 * 1024;
const QUIET_MS = 2_000;

export interface PortSocket {
  opened: Promise<unknown>;
  closed: Promise<unknown>;
  readable: ReadableStream<Uint8Array>;
  close(): Promise<void>;
}

export type PortConnect = (target: PortTarget) => PortSocket | Promise<PortSocket>;

export interface PortOutcome {
  state: "healthy" | "down";
  reason: "healthy" | "timeout" | "network_error" | "assertion_failed";
  message: string;
  /** Only read when a greeting is expected. */
  greeting: string | null;
}

/** Loaded on demand because the module only exists inside the Workers runtime. */
const connectSocket: PortConnect = async ({ host, port, tls }) => {
  const { connect } = await import("cloudflare:sockets");
  return connect({ hostname: host, port }, { secureTransport: tls ? "on" : "off", allowHalfOpen: false });
};

const TIMED_OUT = Symbol("timed out");

async function within<T>(task: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Collects what the server says first. It stops at the expected text, at the size limit, when the
 * server closes the connection, or once the server has said something and gone quiet.
 */
async function readGreeting(socket: PortSocket, expected: string, deadline: number): Promise<string> {
  const reader = socket.readable.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  while (total < MAX_GREETING_BYTES && !text.includes(expected)) {
    const left = deadline - Date.now();
    const chunk = await within(reader.read(), total > 0 ? Math.min(left, QUIET_MS) : left);
    if (chunk === TIMED_OUT || chunk.done) break;
    const bytes = chunk.value.subarray(0, MAX_GREETING_BYTES - total);
    total += bytes.byteLength;
    text += decoder.decode(bytes, { stream: true });
  }
  return text;
}

function failure(error: unknown, { tls }: PortTarget, address: string): string {
  const detail = error instanceof Error ? error.message : "Network error";
  // Workers give this one answer for a refused connection, an unknown host, a bad certificate and their own network.
  if (/proxy request failed|cannot connect to the specified address/i.test(detail)) {
    return `Could not connect to ${address}. ${tls ? "The port may be closed, or its TLS certificate is not valid" : "The port may be closed or the host unknown"}`;
  }
  return `Could not connect to ${address}: ${detail}`;
}

/** Opens one connection, optionally waits for a greeting, sends nothing and always closes it again. */
export async function probePort(
  target: PortTarget,
  expected: string | null,
  options: { timeoutMs: number; connect?: PortConnect },
): Promise<PortOutcome> {
  const address = `${target.host}:${target.port}`;
  const deadline = Date.now() + options.timeoutMs;
  let socket: PortSocket | undefined;
  try {
    socket = await (options.connect ?? connectSocket)(target);
    // A failed connection rejects both promises; only `opened` is awaited.
    socket.closed.catch(() => undefined);
    if ((await within(socket.opened, options.timeoutMs)) === TIMED_OUT) {
      return { state: "down", reason: "timeout", message: `Could not connect to ${address} within ${options.timeoutMs} ms`, greeting: null };
    }
    const connected = target.tls ? "Connected with TLS" : "Connected";
    if (expected === null) return { state: "healthy", reason: "healthy", message: connected, greeting: null };

    const greeting = await readGreeting(socket, expected, deadline);
    if (greeting.includes(expected)) {
      return { state: "healthy", reason: "healthy", message: `${connected} and received the expected greeting`, greeting };
    }
    return {
      state: "down",
      reason: "assertion_failed",
      message: greeting
        ? `${connected}, but the greeting does not contain the expected text`
        : `${connected}, but the server sent no greeting`,
      greeting,
    };
  } catch (error) {
    return { state: "down", reason: "network_error", message: failure(error, target, address), greeting: null };
  } finally {
    // Not awaited: closing can hang while a handshake is still pending.
    void socket?.close().catch(() => undefined);
  }
}
