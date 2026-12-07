import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, test } from "vitest";

import {
  dashboardLaunchAgentLabel,
  dashboardLaunchAgentPath,
  inspectDashboardLaunchAgent,
  installDashboardLaunchAgent,
  installedDashboardPort,
  renderDashboardLaunchAgent,
  restartDashboardLaunchAgent,
  uninstallDashboardLaunchAgent,
  type LaunchAgentAdapters
} from "../../../src/dashboard/launch-agent.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A fake launchd that records calls; the loaded job answers health checks on its plist's port. */
function fakeLaunchd(options: { readonly loaded?: boolean; readonly healthy?: boolean } = {}) {
  const calls: string[] = [];
  let loaded = options.loaded ?? false;
  let servedPort: number | undefined;
  const adapters: LaunchAgentAdapters = {
    isLoaded: (service) => {
      calls.push(`isLoaded ${service}`);
      return Promise.resolve(loaded);
    },
    bootstrap: async (domain, path) => {
      calls.push(`bootstrap ${domain} ${path}`);
      loaded = true;
      servedPort = Number(/<string>--port<\/string><string>(\d+)<\/string>/u.exec(await readFile(path, "utf8"))?.[1]);
    },
    bootout: (service) => {
      calls.push(`bootout ${service}`);
      loaded = false;
      return Promise.resolve();
    },
    kickstart: (service) => {
      calls.push(`kickstart ${service}`);
      return Promise.resolve();
    },
    probe: (port) => {
      calls.push(`probe ${String(port)}`);
      return Promise.resolve(loaded && port === servedPort && (options.healthy ?? true));
    },
    userId: () => 501
  };
  return { adapters, calls };
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "memstore-dashboard-agent-"));
  roots.push(root);
  const homeRoot = join(root, "home");
  const repository = join(root, "repo");
  const cliEntryPoint = join(repository, "dist", "cli", "main.js");
  await mkdir(join(repository, "dist", "cli"), { recursive: true });
  await writeFile(cliEntryPoint, "// built CLI\n");
  return {
    homeRoot,
    request: {
      runtimeRoot: join(root, "runtime & state"),
      vaultRoot: join(root, "vault"),
      homeRoot,
      port: 7788,
      nodeExecutable: "/usr/local/bin/node",
      cliEntryPoint
    }
  };
}

describe("dashboard LaunchAgent", () => {
  test("renders a valid plist that serves the dashboard at login and restarts it", async () => {
    const { request } = await setup();
    const plist = renderDashboardLaunchAgent(request);
    expect(plist).toContain(`<string>${dashboardLaunchAgentLabel}</string>`);
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(plist).toContain("<string>dashboard</string><string>serve</string>");
    expect(plist).toContain("runtime &amp; state");
    const file = join(request.homeRoot, "check.plist");
    await mkdir(request.homeRoot, { recursive: true });
    await writeFile(file, plist);
    // plutil is the system's own plist validator.
    const { stdout } = await execFileAsync("/usr/bin/plutil", ["-lint", file]);
    expect(stdout).toContain("OK");
  });

  test("preview writes nothing; apply installs, bootstraps and waits for health", async () => {
    const { request, homeRoot } = await setup();
    const fake = fakeLaunchd();
    const preview = await installDashboardLaunchAgent({ ...request, apply: false }, fake.adapters);
    expect(preview).toMatchObject({ dryRun: true, state: "preview", url: "http://127.0.0.1:7788/" });
    await expect(stat(dashboardLaunchAgentPath(homeRoot))).rejects.toThrow();
    expect(fake.calls).toEqual([]);

    const installed = await installDashboardLaunchAgent({ ...request, apply: true }, fake.adapters);
    expect(installed).toMatchObject({ dryRun: false, state: "installed", running: true });
    expect(await readFile(dashboardLaunchAgentPath(homeRoot), "utf8")).toBe(renderDashboardLaunchAgent(request));
    expect(fake.calls).toContain(`bootstrap gui/501 ${dashboardLaunchAgentPath(homeRoot)}`);
    expect(await installedDashboardPort(homeRoot)).toBe(7788);

    // Re-running with the same definition only restarts the loaded job.
    fake.calls.length = 0;
    const again = await installDashboardLaunchAgent({ ...request, apply: true }, fake.adapters);
    expect(again.state).toBe("unchanged");
    expect(fake.calls).toContain(`kickstart gui/501/${dashboardLaunchAgentLabel}`);
    expect(fake.calls.some((call) => call.startsWith("bootstrap"))).toBe(false);

    // A new port rewrites the plist and reloads the job so launchd picks it up.
    fake.calls.length = 0;
    const moved = await installDashboardLaunchAgent({ ...request, port: 7790, apply: true }, fake.adapters);
    expect(moved.state).toBe("updated");
    expect(fake.calls.indexOf(`bootout gui/501/${dashboardLaunchAgentLabel}`))
      .toBeLessThan(fake.calls.findIndex((call) => call.startsWith("bootstrap")));
    expect(await installedDashboardPort(homeRoot)).toBe(7790);
  });

  test("apply fails clearly when the dashboard never answers", async () => {
    const { request } = await setup();
    const fake = fakeLaunchd({ healthy: false });
    await expect(installDashboardLaunchAgent({ ...request, apply: true }, fake.adapters))
      .rejects.toThrow(/did not answer/u);
  });

  test("install refuses when another process already serves the port", async () => {
    const { request, homeRoot } = await setup();
    const fake = fakeLaunchd();
    const occupied: LaunchAgentAdapters = { ...fake.adapters, probe: () => Promise.resolve(true) };
    await expect(installDashboardLaunchAgent({ ...request, apply: true }, occupied))
      .rejects.toMatchObject({ code: "dashboard_port_in_use" });
    await expect(stat(dashboardLaunchAgentPath(homeRoot))).rejects.toThrow();
    expect(fake.calls.some((call) => call.startsWith("bootstrap"))).toBe(false);
  });

  test("install refuses before the CLI is built", async () => {
    const { request } = await setup();
    await expect(installDashboardLaunchAgent({ ...request, cliEntryPoint: join(request.homeRoot, "missing.js"), apply: true }, fakeLaunchd().adapters))
      .rejects.toThrow(/pnpm build/u);
  });

  test("status, restart and uninstall follow the installed job", async () => {
    const { request, homeRoot } = await setup();
    const fake = fakeLaunchd();
    expect(await inspectDashboardLaunchAgent({ homeRoot }, fake.adapters))
      .toMatchObject({ installed: false, loaded: false, running: false });
    await expect(restartDashboardLaunchAgent({ homeRoot }, fake.adapters)).rejects.toThrow(/not loaded/u);

    await installDashboardLaunchAgent({ ...request, port: 7791, apply: true }, fake.adapters);
    expect(await inspectDashboardLaunchAgent({ homeRoot }, fake.adapters))
      .toMatchObject({ installed: true, loaded: true, running: true, url: "http://127.0.0.1:7791/" });
    expect(await restartDashboardLaunchAgent({ homeRoot }, fake.adapters))
      .toMatchObject({ state: "restarted", running: true, url: "http://127.0.0.1:7791/" });

    expect(await uninstallDashboardLaunchAgent({ homeRoot, apply: false }, fake.adapters))
      .toMatchObject({ dryRun: true, state: "preview" });
    expect(await stat(dashboardLaunchAgentPath(homeRoot))).toBeTruthy();
    expect(await uninstallDashboardLaunchAgent({ homeRoot, apply: true }, fake.adapters))
      .toMatchObject({ dryRun: false, state: "removed" });
    await expect(stat(dashboardLaunchAgentPath(homeRoot))).rejects.toThrow();
    expect(fake.calls).toContain(`bootout gui/501/${dashboardLaunchAgentLabel}`);
    expect(await uninstallDashboardLaunchAgent({ homeRoot, apply: true }, fake.adapters))
      .toMatchObject({ state: "absent" });
  });
});
