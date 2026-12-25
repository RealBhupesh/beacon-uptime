import { pbkdf2Sync, randomBytes } from "node:crypto";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";

// Cloudflare Workers rejects PBKDF2 above 100,000 iterations. Keep in sync with domain/auth.ts.
const ITERATIONS = 100_000;

const prompt = createInterface({ input: stdin, output: stdout });
const password = await prompt.question("Admin password: ");
prompt.close();

if (password.length < 12) {
  console.error("Use at least 12 characters.");
  process.exit(1);
}

const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, ITERATIONS, 32, "sha256");
const encode = (value) => value.toString("base64url");
console.log(`pbkdf2-sha256:${ITERATIONS}:${encode(salt)}:${encode(hash)}`);

