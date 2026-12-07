import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";

import { afterAll, beforeAll, expect, test } from "vitest";

import { createDashboardFixture, type DashboardFixture } from "../helpers/dashboard-fixture.js";

const execFileAsync = promisify(execFile);
let fixture: DashboardFixture;

beforeAll(async () => {
  fixture = await createDashboardFixture();
});

afterAll(async () => {
  await fixture.cleanup();
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => { resolve(port); });
    });
    server.on("error", reject);
  });
}

test("memstore dashboard help lists the subcommands", async () => {
  const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", "src/cli/main.ts", "dashboard", "help"]);
  for (const action of ["serve", "install", "uninstall", "status", "restart", "open"]) {
    expect(stdout).toContain(`memstore dashboard ${action}`);
  }
  const main = await execFileAsync(process.execPath, ["--import", "tsx", "src/cli/main.ts", "--help"]);
  expect(main.stdout).toContain("memstore dashboard install");
});

test("--help after any subcommand prints the help instead of an unknown-option error", async () => {
  for (const command of [["dream", "--help"], ["recall", "show", "-h"], ["project", "list", "--help"]]) {
    const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", "src/cli/main.ts", ...command]);
    expect(stdout).toContain("memstore dream run --project-id ID");
    expect(stdout).toContain("memstore recall show M:123");
  }
});

test("memstore dashboard serve refuses non-loopback hosts", async () => {
  await expect(execFileAsync(process.execPath, [
    "--import", "tsx", "src/cli/main.ts", "dashboard", "serve",
    "--vault", fixture.vaultRoot, "--runtime", fixture.runtimeRoot, "--host", "0.0.0.0", "--json"
  ])).rejects.toMatchObject({ stderr: expect.stringContaining("invalid_host") as unknown });
});

test("memstore dashboard serve answers on the requested loopback port and stops on SIGTERM", async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [
    "--import", "tsx", "src/cli/main.ts", "dashboard", "serve",
    "--vault", fixture.vaultRoot, "--runtime", fixture.runtimeRoot, "--port", String(port)
  ], { stdio: ["ignore", "ignore", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error("dashboard did not start")); }, 20_000);
      child.stderr.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("serving")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", () => { reject(new Error("dashboard exited early")); });
    });
    const response = await fetch(`http://127.0.0.1:${String(port)}/api/health`, { headers: { "X-MemStore-Dashboard": "1" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, result: { ok: true } });
  } finally {
    const exited = new Promise<number | null>((resolve) => { child.once("exit", (code) => { resolve(code); }); });
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
  }
});
