import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { setSystemProbes } from "../../../src/dashboard/api/system.js";
import type { DashboardServer } from "../../../src/dashboard/server.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureMemories,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

// Values that must never reach the browser: the Jev proxy (with credentials), keys and tokens in
// any section, a secrets table, and the key file under <runtime>/secrets.
const secrets = ["proxy-user", "proxy-pass", "10.9.8.7", "sk-fake-jev-key", "ghp_fakeAdapterToken", "ghp_fakeSecretsTable",
  "codex-private-home", "FAKE-SECRET-FILE-KEY", "abcdefgh12345678"];

const configToml = `schema_version = 1

[jev]
enabled = true
threshold = 0.6
timeout_ms = 900
proxy = "http://proxy-user:proxy-pass@10.9.8.7:8080"
api_key = "sk-fake-jev-key"

[dreaming]
enabled = true
mode = "apply"
model = "api_key=abcdefgh12345678"
codex_home = "~/codex-private-home"
host_instruction_files = ["~/.claude/CLAUDE.md"]

[adapters]
session_start_injection = true
excluded_roots = ["/tmp/eval-runs"]
token = "ghp_fakeAdapterToken"

[secrets]
github = "ghp_fakeSecretsTable"
`;

let fixture: DashboardFixture;
let server: DashboardServer;
let restoreProbes: () => void;
let home: string;
const loadedServices: string[] = [];

beforeAll(async () => {
  fixture = await createDashboardFixture();
  await writeFile(join(fixture.runtimeRoot, "config.toml"), configToml);
  await mkdir(join(fixture.runtimeRoot, "secrets"), { recursive: true });
  await writeFile(join(fixture.runtimeRoot, "secrets", "jev-api-key"), "FAKE-SECRET-FILE-KEY\n", { mode: 0o600 });
  // A temporary HOME with the dashboard LaunchAgent installed on port 7999 and no Worker plist.
  home = join(fixture.root, "home");
  await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
  await writeFile(join(home, "Library", "LaunchAgents", "com.leonyuanyaoyao.memstore.dashboard.plist"),
    "<plist><dict><key>ProgramArguments</key><array><string>--port</string><string>7999</string></array></dict></plist>\n");
  restoreProbes = setSystemProbes({
    homeRoot: () => home,
    userId: () => 501,
    isLoaded: (service) => {
      loadedServices.push(service);
      return Promise.resolve(service.endsWith(".worker"));
    },
    probeDashboard: () => Promise.resolve(false),
    socketReachable: () => Promise.resolve(true)
  });
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  restoreProbes();
  await server.close();
  await fixture.cleanup();
});

interface SystemResult {
  dashboard: Record<string, unknown>;
  launchAgent: Record<string, unknown>;
  worker: Record<string, unknown>;
  status: Record<string, unknown> | null;
  statusError: string | null;
  schemaVersion: number;
  storage: { databaseBytes: number; tables: { table: string; rows: number }[] };
  config: { present: boolean; error: string | null; entries: { section: string; key: string; value: unknown; source: string; hidden?: string }[] };
}

describe("system API", () => {
  test("reports the service, LaunchAgents, status, schema and storage", async () => {
    const response = await callDashboard(server, "/api/system");
    expect(response.status).toBe(200);
    const result = response.body.result as SystemResult;
    expect(result.dashboard).toMatchObject({
      pid: process.pid, nodeVersion: process.version, uptimeSeconds: 0,
      runtimeRoot: fixture.runtimeRoot, vaultRoot: fixture.vaultRoot, rssMB: expect.any(Number) as unknown
    });
    expect(result.launchAgent).toMatchObject({ installed: true, loaded: false, running: false, url: "http://127.0.0.1:7999/" });
    expect(result.worker).toMatchObject({ installed: false, launchAgentLoaded: true, foregroundSocket: true });
    expect(loadedServices).toEqual(expect.arrayContaining([
      "gui/501/com.leonyuanyaoyao.memstore.dashboard", "gui/501/com.leonyuanyaoyao.memstore.worker"
    ]));

    expect(result.statusError).toBeNull();
    expect(result.status).toMatchObject({
      foreground: expect.objectContaining({ socketState: expect.any(String) as unknown }) as unknown,
      index: expect.objectContaining({ publishedGeneration: expect.any(Number) as unknown }) as unknown,
      capture: expect.objectContaining({ inbox: expect.objectContaining({ pending_count: 0 }) as unknown }) as unknown,
      corpusRetention: expect.any(Object) as unknown,
      receiptRetention: expect.objectContaining({ receipt_count: 6, retention_days: 30 }) as unknown
    });

    const latest = (await readdir(new URL("../../../migrations/", import.meta.url))).filter((name) => name.endsWith(".sql")).sort().at(-1);
    expect(result.schemaVersion).toBe(Number.parseInt(latest ?? "", 10));
    expect(result.storage.databaseBytes).toBeGreaterThan(0);
    expect(result.storage.tables).toContainEqual({ table: "memory_catalog", rows: fixtureMemories.length });
    expect(result.storage.tables).toContainEqual({ table: "dream_runs", rows: 2 });
  });

  test("shows only allowlisted configuration and never a secret", async () => {
    const response = await callDashboard(server, "/api/system");
    const text = JSON.stringify(response.body);
    for (const secret of secrets) expect(text, secret).not.toContain(secret);
    const { config } = (response.body.result as SystemResult);
    expect(config).toMatchObject({ present: true, error: null });
    const keys = config.entries.map((entry) => `${entry.section}.${entry.key}`);
    expect(keys.some((key) => /proxy|api_key|token|secret|codex_home|host_instruction_files/u.test(key))).toBe(false);
    expect(new Set(config.entries.map((entry) => entry.section))).toEqual(new Set(["dreaming", "jev", "adapters", "projects"]));
    const entry = (key: string) => config.entries.find((item) => `${item.section}.${item.key}` === key);
    expect(entry("projects.container_roots")).toMatchObject({ value: [], source: "default" });
    expect(entry("jev.enabled")).toEqual({ section: "jev", key: "enabled", value: true, source: "file" });
    expect(entry("jev.threshold")).toMatchObject({ value: 0.6, source: "file" });
    expect(entry("jev.timeout_ms")).toMatchObject({ value: 900, source: "file" });
    expect(entry("dreaming.mode")).toMatchObject({ value: "apply", source: "file" });
    expect(entry("dreaming.judge_model")).toMatchObject({ source: "default", value: expect.any(String) as unknown });
    // An allowlisted key whose value looks like a credential is withheld.
    expect(entry("dreaming.model")).toMatchObject({ value: null, hidden: "sensitive", source: "file" });
    expect(entry("adapters.session_start_injection")).toMatchObject({ value: true, source: "file" });
    expect(entry("adapters.session_start_item_limit")).toMatchObject({ value: 12, source: "default" });
    expect(entry("adapters.excluded_roots")).toMatchObject({ value: ["/tmp/eval-runs"], source: "file" });
    expect(entry("adapters.exec_sessions_enabled")).toMatchObject({ value: true, source: "default" });
  });

  test("runs doctor checks, quick and deep", async () => {
    const quick = await callDashboard(server, "/api/system/doctor");
    expect(quick.status).toBe(200);
    const quickResult = quick.body.result as { deep: boolean; state: string; repaired: boolean; checks: { name: string; state: string; detail: string }[] };
    expect(quickResult).toMatchObject({ deep: false, repaired: false, state: expect.stringMatching(/^(healthy|observing|degraded|error)$/u) as unknown });
    const names = quickResult.checks.map((check) => check.name);
    expect(names).toEqual(expect.arrayContaining(["configuration", "foreground_retrieval", "capture_inbox", "sqlite_integrity"]));
    expect(names).not.toContain("vault_catalog");
    for (const check of quickResult.checks) {
      expect(["ok", "info", "warning", "error"]).toContain(check.state);
      expect(typeof check.detail).toBe("string");
    }
    // The fixture's unknown [jev] and [adapters] keys are named; their values never leave the server.
    const runtimeConfig = quickResult.checks.find((check) => check.name === "runtime_config");
    expect(runtimeConfig?.state).toBe("warning");
    expect(runtimeConfig?.detail).toContain("[jev].api_key: unknown key");
    expect(runtimeConfig?.detail).toContain("[adapters].token: unknown key");
    for (const secret of secrets) expect(JSON.stringify(quick.body), secret).not.toContain(secret);

    const deep = (await callDashboard(server, "/api/system/doctor?deep=1")).body.result as { deep: boolean; checks: { name: string; state: string }[] };
    expect(deep.deep).toBe(true);
    expect(deep.checks).toContainEqual(expect.objectContaining({ name: "vault_catalog", state: "ok" }));

    expect((await callDashboard(server, "/api/system/doctor?deep=2")).status).toBe(400);
  });

  test("still answers when a machine probe fails", async () => {
    const restore = setSystemProbes({
      isLoaded: () => Promise.reject(new Error("launchctl missing")),
      socketReachable: () => Promise.reject(new Error("socket probe failed"))
    });
    try {
      const response = await callDashboard(server, "/api/system");
      expect(response.status).toBe(200);
      const result = response.body.result as SystemResult;
      expect(result.worker).toMatchObject({ launchAgentLoaded: false, foregroundSocket: false });
      expect(result.launchAgent).toMatchObject({ installed: true, loaded: false, running: false });
    } finally {
      restore();
    }
  });
});
