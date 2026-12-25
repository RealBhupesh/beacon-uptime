import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  createPasswordHash,
  createSessionToken,
  verifyPassword,
  verifySessionToken,
} from "../src/worker/domain/auth";

describe("password authentication", () => {
  it("verifies a password against its salted hash", async () => {
    const stored = await createPasswordHash("correct horse battery staple", new Uint8Array(16).fill(7));
    await expect(verifyPassword("correct horse battery staple", stored)).resolves.toBe(true);
    await expect(verifyPassword("wrong", stored)).resolves.toBe(false);
  });
});

describe("session tokens", () => {
  it("round-trips a signed, expiring session", async () => {
    const now = new Date("2026-06-12T12:00:00.000Z");
    const token = await createSessionToken("secret", now, 60);
    await expect(verifySessionToken(token, "secret", new Date("2026-06-12T12:00:30.000Z"))).resolves.toBe(
      true,
    );
    await expect(verifySessionToken(token, "secret", new Date("2026-06-12T12:02:00.000Z"))).resolves.toBe(
      false,
    );
  });

  it("accepts the output of the password:hash script and the older $ separator", async () => {
    const password = "a long smoke-test password";
    const output = execFileSync("node", ["scripts/hash-password.mjs"], { input: `${password}\n`, encoding: "utf8" });
    const hash = output.match(/pbkdf2\S+/)![0];
    expect(hash).not.toContain("$");
    await expect(verifyPassword(password, hash)).resolves.toBe(true);
    await expect(verifyPassword(password, hash.replaceAll(":", "$"))).resolves.toBe(true);
    await expect(verifyPassword("something else", hash)).resolves.toBe(false);
  });
});
