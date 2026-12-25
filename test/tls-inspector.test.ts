import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type TlsOptions } from "node:tls";
import { X509Certificate } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { certificateExpiry } from "../src/worker/domain/x509";
import { TlsCertificateInspector } from "../src/worker/services/tls-inspector";

let directory: string;
const identities: Record<string, { key: string; cert: string }> = {};

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "beacon-tls-"));
  const variants: Record<string, string[]> = {
    rsa: ["-newkey", "rsa:2048", "-days", "20"],
    // Expiry after 2049 switches the encoding from UTCTime to GeneralizedTime.
    ec: ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-days", "10000"],
  };
  for (const [name, args] of Object.entries(variants)) {
    const key = join(directory, `${name}.key`);
    const cert = join(directory, `${name}.pem`);
    execFileSync("openssl", ["req", "-x509", "-nodes", ...args, "-keyout", key, "-out", cert, "-subj", "/CN=localhost"], { stdio: "ignore" });
    identities[name] = { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  }
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

async function withServer<T>(options: TlsOptions, task: (url: string) => Promise<T>): Promise<T> {
  const server = createServer(options, (socket) => socket.end());
  server.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await task(`https://localhost:${(server.address() as AddressInfo).port}/`);
  } finally {
    server.close();
  }
}

describe("TLS certificate inspection", () => {
  it.each(["rsa", "ec"])("reads the expiry of a live %s certificate", async (name) => {
    const expected = new Date(new X509Certificate(identities[name].cert).validTo).toISOString();
    await expect(withServer(identities[name], (url) => new TlsCertificateInspector().inspect(url))).resolves.toBe(expected);
  });

  it("explains servers that refuse TLS 1.2", async () => {
    await expect(
      withServer({ ...identities.rsa, minVersion: "TLSv1.3" }, (url) => new TlsCertificateInspector().inspect(url)),
    ).rejects.toThrow("TLS 1.2");
  });

  it("times out on silent servers and rejects non-TLS answers", async () => {
    const serve = async (banner: string | null) => {
      const server = createTcpServer((socket) => {
        socket.on("error", () => undefined);
        if (banner) socket.write(banner);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { url: `https://localhost:${(server.address() as AddressInfo).port}/`, server };
    };
    const silent = await serve(null);
    await expect(new TlsCertificateInspector(50).inspect(silent.url)).rejects.toThrow("timed out");
    const plain = await serve("HTTP/1.1 400 Bad Request\r\n\r\n");
    await expect(new TlsCertificateInspector(1000).inspect(plain.url)).rejects.toThrow("TLS");
    silent.server.close();
    plain.server.close();
  });

  it("rejects truncated certificates", () => {
    const der = new Uint8Array(new X509Certificate(identities.rsa.cert).raw);
    expect(certificateExpiry(der)).toBeInstanceOf(Date);
    expect(() => certificateExpiry(der.subarray(0, 60))).toThrow();
  });
});
