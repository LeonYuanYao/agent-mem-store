import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import {
  directoryRootAllowed,
  evidenceLineSensitive,
  isAutoloadPath,
  isSecretFileName,
  isWithinOrEqual,
  matchesPathspec,
  sanitizeEvidenceLine,
  translatePosixEre
} from "../../../src/dreaming/directory-evidence.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test("isWithinOrEqual enforces path-segment boundaries", () => {
  expect(isWithinOrEqual("/Users/a/MemStore", "/Users/a/MemStore")).toBe(true);
  expect(isWithinOrEqual("/Users/a/MemStore/Memories", "/Users/a/MemStore")).toBe(true);
  expect(isWithinOrEqual("/Users/a/MemStore2", "/Users/a/MemStore")).toBe(false);
  expect(isWithinOrEqual("/Users/a/MemStore2/sub", "/Users/a/MemStore")).toBe(false);
});

test("directoryRootAllowed blocks catch-all, temp, Library, vault and runtime while allowing sibling user projects", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-dir-allow-"));
  dirs.push(root);
  const home = join(root, "home");
  const vault = join(home, "Documents", "MemStore");
  const runtime = join(home, "Library", "Application Support", "MemStore");
  const copilot = join(vault, "personal-copilot");
  const siblingVaultName = join(home, "Documents", "MemStore2");
  const project = join(home, "Documents", "projects", "demo");
  const appData = join(home, "Library", "Caches", "demo");
  await Promise.all([
    mkdir(join(vault, "Memories"), { recursive: true }),
    mkdir(join(vault, "_MemStore"), { recursive: true }),
    mkdir(runtime, { recursive: true }),
    mkdir(copilot, { recursive: true }),
    mkdir(siblingVaultName, { recursive: true }),
    mkdir(project, { recursive: true }),
    mkdir(appData, { recursive: true })
  ]);
  const options = { home, vaultRoot: vault, runtimeRoot: runtime, allowTemporaryRoots: true };

  // Blocked roots
  expect(await directoryRootAllowed(home, options)).toBe(false);
  expect(await directoryRootAllowed("/", options)).toBe(false);
  expect(await directoryRootAllowed(join(home, "Documents"), options)).toBe(false);
  expect(await directoryRootAllowed(vault, options)).toBe(false);
  expect(await directoryRootAllowed(join(vault, "Memories"), options)).toBe(false);
  expect(await directoryRootAllowed(join(vault, "_MemStore"), options)).toBe(false);
  expect(await directoryRootAllowed(runtime, options)).toBe(false);
  expect(await directoryRootAllowed(appData, options)).toBe(false);
  // Temp root blocked when allowTemporaryRoots is not set
  expect(await directoryRootAllowed(project, { home, vaultRoot: vault, runtimeRoot: runtime })).toBe(false);

  // Allowed roots (including personal-copilot beside Memories/_MemStore, and segment-adjacent MemStore2)
  expect(await directoryRootAllowed(project, options)).toBe(true);
  expect(await directoryRootAllowed(copilot, options)).toBe(true);
  expect(await directoryRootAllowed(siblingVaultName, options)).toBe(true);
});

test("evidenceLineSensitive catches secrets, uncertain tokens and common prefixes without false positives on normal code", () => {
  expect(evidenceLineSensitive("Authorization: Bearer abcdef1234567890")).toBe(true);
  expect(evidenceLineSensitive("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe(true);
  expect(evidenceLineSensitive("GITHUB_TOKEN=ghp_1234567890abcdef1234567890")).toBe(true);
  expect(evidenceLineSensitive("key=github_pat_11ABCDEFGH0123456789_xyz")).toBe(true);
  expect(evidenceLineSensitive("OPENAI_API_KEY=sk-proj1234567890abcdefghij")).toBe(true);
  expect(evidenceLineSensitive("SLACK=xoxb-1234567890-abcdef")).toBe(true);
  expect(evidenceLineSensitive("AWS=AKIAIOSFODNN7EXAMPLE")).toBe(true);
  expect(evidenceLineSensitive("jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV")).toBe(true);
  expect(evidenceLineSensitive("access_token: a1b2c3d4e5f6g7h8i9j0")).toBe(true);
  expect(evidenceLineSensitive("credential header 0123456789abcdefXYZ987654321")).toBe(true);
  expect(sanitizeEvidenceLine("GITHUB_TOKEN=ghp_1234567890abcdef1234567890")).toBe("[redacted: sensitive content]");

  // Normal code & placeholders stay untouched
  expect(evidenceLineSensitive("const token = 0;")).toBe(false);
  expect(evidenceLineSensitive("max_tokens = 4096")).toBe(false);
  expect(evidenceLineSensitive("access_token = MY_ACCESS_TOKEN_KEY")).toBe(false);
  expect(evidenceLineSensitive("api_token = process.env.MY_API_TOKEN_VALUE")).toBe(false);
  expect(evidenceLineSensitive("token = ${AUTH_TOKEN_SECRET_VALUE}")).toBe(false);
  expect(sanitizeEvidenceLine("const max_tokens = 4096;")).toBe("const max_tokens = 4096;");
});

test("isSecretFileName skips credential files while keeping env templates readable", () => {
  for (const blocked of [
    ".env", ".env.local", ".env.production", "certs/server.pem", "tls.key", "trace.har",
    "apple.p8", "infra.tfstate", "infra.tfstate.backup", "secrets.tfvars", ".npmrc",
    ".netrc", ".pypirc", ".git-credentials", "id_ed25519", "id_rsa.pub", "auth.json",
    "google-credentials.json", "service-account-prod.json", "cookies.txt", "cookies-dev.json"
  ]) {
    expect(isSecretFileName(blocked), blocked).toBe(true);
  }
  for (const allowed of [".env.example", ".env.sample", ".env.template", "src/auth.ts", "docs/readme.md"]) {
    expect(isSecretFileName(allowed), allowed).toBe(false);
  }
});

test("matchesPathspec implements git-style prefix and cross-slash wildcard semantics", () => {
  expect(matchesPathspec("docs/guide.md", "docs")).toBe(true);
  expect(matchesPathspec("docs/sub/guide.md", "docs")).toBe(true);
  expect(matchesPathspec("docs2/guide.md", "docs")).toBe(false);
  expect(matchesPathspec("docs/sub/guide.md", "docs/*.md")).toBe(true);
  expect(matchesPathspec("docs/sub/guide.ts", "docs/*.md")).toBe(false);
});

test("isAutoloadPath and translatePosixEre cover shared guidance files and POSIX classes", () => {
  for (const path of [
    "AGENTS.md", "sub/AGENTS.override.md", "CLAUDE.md", "CLAUDE.local.md",
    ".ai/bootstrap.md", ".ai/context.md", ".agents/skills/demo/SKILL.md"
  ]) {
    expect(isAutoloadPath(path), path).toBe(true);
  }
  expect(isAutoloadPath("README.md")).toBe(false);
  expect(new RegExp(translatePosixEre("[[:alpha:]]+[[:digit:]]+"), "u").test("abc123")).toBe(true);
});
