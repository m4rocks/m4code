import { expect, test } from "vite-plus/test";

import { redact } from "./redact.ts";

// Put together here, so no scanner takes the test's own text for a leak.
const fake = (...parts: string[]) => parts.join("");

test.each([
  ["export OPENAI_API_KEY=", fake("abc", "123def")],
  ["DB_PASSWORD=", "hunter2"],
  ["password: ", "'correct horse battery'"],
  ['{"client_secret": ', '"s3cr3t-value"'],
  ['{\\"access_token\\":', '\\"s3cr3t-value\\"'],
  ["x-api-key: ", "0123456789"],
  ["Authorization: Bearer ", "abcdefgh12345678"],
  ["curl -H 'Authorization: token ", "abcdefgh12345678"],
  ["mysql --password ", "hunter2"],
  ["curl -u admin:", "hunter2"],
  ["AWS_SECRET_ACCESS_KEY=", "wJalrXUtnFEMI/K7MDENG"],
  ["", fake("sk-", "ant-api03-abcdefghijklmnop")],
  ["", fake("ghp_", "abcdefghijklmnopqrstuvwxyz0123456789")],
  ["", fake("AKIA", "IOSFODNN7EXAMPLE")],
  ["", fake("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0In0", ".dozjgNryP4J3jVmNHl0w5N")],
  ["", fake("-----BEGIN RSA PRIVATE ", "KEY-----\nMIIEow\nIBAAK\n-----END RSA PRIVATE KEY-----")],
])("%s keeps its secret to itself", (lead, secret) => {
  const said = redact(`${lead}${secret} and on`);
  expect(said).toContain("[redacted]");
  for (const part of secret.replaceAll(/[\\"']/g, "").split(/\s+/)) expect(said).not.toContain(part);
  expect(said).toContain("and on");
});

test("a password in an address goes, and the rest of the address stays", () => {
  expect(redact("postgres://app:hunter2@db:5432/x")).toBe("postgres://app:[redacted]@db:5432/x");
});

test("escaped quotes and truncated quoted secrets stay hidden", () => {
  const escaped = redact('password="abc\\"def" and on');
  expect(escaped).toBe("password=[redacted] and on");
  const truncated = redact('password="unclosed-secret\nnext line');
  expect(truncated).toBe("password=[redacted]\nnext line");
});

test("ordinary output stays as it is", () => {
  const said =
    "42 passed, 0 failed. max_tokens: 4096, input_tokens=12. Bypass: true. https://github.com/a/b git@github.com:a/b " +
    "src/tokens/index.ts:3 The password is checked in auth.ts.";
  expect(redact(said)).toBe(said);
});
