import { connect } from "node:net";
import { certificateExpiry } from "../domain/x509";

export interface CertificateInspector {
  inspect(url: string): Promise<string>;
}

const TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_BYTES = 256 * 1024;

const u16 = (value: number) => [(value >> 8) & 255, value & 255];
const vector = (bytes: number[]) => [...u16(bytes.length), ...bytes];
const extension = (type: number, body: number[]) => [...u16(type), ...vector(body)];

/** A TLS 1.2 ClientHello: in 1.2 the server certificate is sent before encryption starts. */
export function clientHello(hostname: string): Uint8Array {
  const name = [...new TextEncoder().encode(hostname)];
  const isAddress = hostname.includes(":") || /^[\d.]+$/.test(hostname);
  const extensions = [
    ...(isAddress ? [] : extension(0, vector([0, ...vector(name)]))),
    ...extension(10, vector([0x001d, 0x0017, 0x0018].flatMap(u16))),
    ...extension(11, [1, 0]),
    ...extension(
      13,
      vector([0x0403, 0x0503, 0x0603, 0x0804, 0x0805, 0x0806, 0x0401, 0x0501, 0x0601].flatMap(u16)),
    ),
    ...extension(23, []),
    ...extension(0xff01, [0]),
  ];
  const ciphers = [
    0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca9, 0xcca8, 0xc009, 0xc013, 0xc00a, 0xc014, 0x009c, 0x009d,
    0x002f, 0x0035,
  ];
  const body = [
    0x03, 0x03,
    ...crypto.getRandomValues(new Uint8Array(32)),
    0,
    ...vector(ciphers.flatMap(u16)),
    1, 0,
    ...vector(extensions),
  ];
  const handshake = [1, 0, ...u16(body.length), ...body];
  return Uint8Array.from([22, 0x03, 0x01, ...vector(handshake)]);
}

/** Returns the leaf certificate once enough bytes have arrived, or null to keep reading. */
export function leafCertificate(received: Uint8Array): Uint8Array | null {
  const handshake: number[] = [];
  let offset = 0;
  while (offset + 5 <= received.length) {
    const type = received[offset];
    const length = (received[offset + 3] << 8) | received[offset + 4];
    if (type !== 21 && type !== 22) throw new Error("Server did not answer with TLS");
    if (offset + 5 + length > received.length) break;
    const payload = received.subarray(offset + 5, offset + 5 + length);
    if (type === 21) throw new Error("Server refused a TLS 1.2 handshake, so its certificate cannot be read");
    for (const byte of payload) handshake.push(byte);
    offset += 5 + length;
  }

  const bytes = Uint8Array.from(handshake);
  const u24 = (at: number) => (bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2];
  let cursor = 0;
  while (cursor + 4 <= bytes.length) {
    const end = cursor + 4 + u24(cursor + 1);
    if (end > bytes.length) return null;
    if (bytes[cursor] === 11) {
      const start = cursor + 10;
      const length = u24(cursor + 7);
      if (length === 0 || start + length > end) throw new Error("Server sent no certificate");
      return bytes.slice(start, start + length);
    }
    cursor = end;
  }
  return null;
}

/**
 * Reads certificate expiry with a minimal TLS 1.2 handshake. Workers does not implement
 * TLSSocket.getPeerCertificate(), and fetch() exposes no certificate metadata. Trust is not
 * evaluated here: the HTTPS check itself fails when the certificate is invalid.
 */
export class TlsCertificateInspector implements CertificateInspector {
  constructor(private readonly timeoutMs = TIMEOUT_MS) {}

  async inspect(value: string): Promise<string> {
    const url = new URL(value);
    if (url.protocol !== "https:") throw new Error("TLS inspection requires HTTPS");
    const hostname = url.hostname.replace(/^\[|\]$/g, "");

    return new Promise<string>((resolve, reject) => {
      const socket = connect({ host: hostname, port: Number(url.port || 443) });
      let received = new Uint8Array(0);
      let settled = false;
      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        action();
      };
      const fail = (error: Error) => finish(() => reject(error));
      const timer = setTimeout(() => fail(new Error("TLS inspection timed out")), this.timeoutMs);

      socket.on("connect", () => socket.write(clientHello(hostname)));
      socket.on("error", (error: Error) => {
        // Workers cannot open raw sockets to Cloudflare's own network.
        fail(
          /cannot connect to the specified address|proxy request failed/i.test(error.message)
            ? new Error("Certificate is managed by Cloudflare or the host is unreachable")
            : error,
        );
      });
      socket.on("close", () => fail(new Error("Connection closed before the certificate was sent")));
      socket.on("data", (chunk: Uint8Array) => {
        try {
          const merged = new Uint8Array(received.length + chunk.length);
          merged.set(received);
          merged.set(chunk, received.length);
          received = merged;
          const leaf = leafCertificate(received);
          if (leaf) finish(() => resolve(certificateExpiry(leaf).toISOString()));
          else if (received.length > MAX_HANDSHAKE_BYTES) fail(new Error("TLS handshake was too large"));
        } catch (error) {
          fail(error instanceof Error ? error : new Error("TLS inspection failed"));
        }
      });
    });
  }
}
