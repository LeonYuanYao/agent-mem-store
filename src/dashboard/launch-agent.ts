import { execFile } from "node:child_process";
import { access, mkdir, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { writeFileAtomically } from "../contracts/atomic-file.js";
import { MemStoreCommandError } from "../contracts/envelope.js";
import { dashboardWriteHeader, defaultDashboardHost, defaultDashboardPort } from "./constants.js";

const execFileAsync = promisify(execFile);

export const dashboardLaunchAgentLabel = "com.leonyuanyaoyao.memstore.dashboard";

export interface DashboardInstallRequest {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly homeRoot: string;
  readonly port: number;
  readonly nodeExecutable: string;
  /** The built CLI entry point (`dist/cli/main.js`) the LaunchAgent runs. */
  readonly cliEntryPoint: string;
  readonly embeddingModelDirectory?: string;
}

/** Process control the LaunchAgent lifecycle needs; tests replace it. */
export interface LaunchAgentAdapters {
  isLoaded(service: string): Promise<boolean>;
  bootstrap(domain: string, plistPath: string): Promise<void>;
  bootout(service: string): Promise<void>;
  kickstart(service: string): Promise<void>;
  /** Resolves true once the dashboard answers its health check. */
  probe(port: number, timeoutMilliseconds: number): Promise<boolean>;
  userId(): number;
}

export function dashboardLaunchAgentPath(homeRoot: string): string {
  return join(resolve(homeRoot), "Library", "LaunchAgents", `${dashboardLaunchAgentLabel}.plist`);
}

export function dashboardLogPath(runtimeRoot: string): string {
  return join(resolve(runtimeRoot), "state", "dashboard.log");
}

export function dashboardUrl(port: number): string {
  return `http://${defaultDashboardHost}:${String(port)}/`;
}

/** The repository's built CLI, resolved from this module's location. */
export function builtCliEntryPoint(): string {
  return resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "dist", "cli", "main.js");
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

export function dashboardProgramArguments(request: DashboardInstallRequest): readonly string[] {
  return [
    request.nodeExecutable,
    resolve(request.cliEntryPoint),
    "dashboard",
    "serve",
    "--vault",
    resolve(request.vaultRoot),
    "--runtime",
    resolve(request.runtimeRoot),
    "--port",
    String(request.port)
  ];
}

export function renderDashboardLaunchAgent(request: DashboardInstallRequest): string {
  const arguments_ = dashboardProgramArguments(request);
  const environment: Record<string, string> = {
    ...(request.embeddingModelDirectory === undefined
      ? {}
      : { MEMSTORE_EMBEDDING_MODEL_DIR: resolve(request.embeddingModelDirectory) }),
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  };
  const log = xmlEscape(dashboardLogPath(request.runtimeRoot));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${dashboardLaunchAgentLabel}</string>
  <key>ProgramArguments</key><array>${arguments_.map((value) => `<string>${xmlEscape(value)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([key, value]) => `<key>${xmlEscape(key)}</key><string>${xmlEscape(value)}</string>`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

/** Resolves true when the dashboard on `port` answers its health check within the timeout. */
export function probeDashboard(port: number, timeoutMilliseconds: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMilliseconds;
  const once = () => new Promise<boolean>((resolveProbe) => {
    const request = httpRequest({
      host: defaultDashboardHost,
      port,
      path: "/api/health",
      headers: { Host: `${defaultDashboardHost}:${String(port)}`, [dashboardWriteHeader]: "1" },
      timeout: 1_000
    }, (response) => {
      response.resume();
      resolveProbe(response.statusCode === 200);
    });
    request.on("timeout", () => { request.destroy(); });
    request.on("error", () => { resolveProbe(false); });
    request.end();
  });
  return (async () => {
    do {
      if (await once()) return true;
      if (Date.now() >= deadline) return false;
      await new Promise<void>((resolveWait) => { setTimeout(resolveWait, 300); });
    } while (Date.now() < deadline);
    return false;
  })();
}

export const systemLaunchAgentAdapters: LaunchAgentAdapters = {
  isLoaded: async (service) => {
    try {
      await execFileAsync("/bin/launchctl", ["print", service]);
      return true;
    } catch {
      return false;
    }
  },
  bootstrap: async (domain, plistPath) => {
    await execFileAsync("/bin/launchctl", ["bootstrap", domain, plistPath]);
  },
  bootout: async (service) => {
    await execFileAsync("/bin/launchctl", ["bootout", service]);
  },
  kickstart: async (service) => {
    await execFileAsync("/bin/launchctl", ["kickstart", "-k", service]);
  },
  probe: probeDashboard,
  userId: () => {
    const uid = process.getuid?.();
    if (uid === undefined) {
      throw new MemStoreCommandError("dashboard_launch_agent_failed", "Cannot determine the current macOS user ID.");
    }
    return uid;
  }
};

function service(adapters: LaunchAgentAdapters): { readonly domain: string; readonly service: string } {
  const domain = `gui/${String(adapters.userId())}`;
  return { domain, service: `${domain}/${dashboardLaunchAgentLabel}` };
}

/** Reads the port an installed LaunchAgent serves on, if one is installed. */
export async function installedDashboardPort(homeRoot: string): Promise<number | undefined> {
  const plist = await readFile(dashboardLaunchAgentPath(homeRoot), "utf8").catch(() => undefined);
  if (plist === undefined) return undefined;
  const match = /<string>--port<\/string><string>(\d+)<\/string>/u.exec(plist);
  return match === null ? undefined : Number(match[1]);
}

export interface DashboardInstallPlan {
  readonly dryRun: boolean;
  readonly state: "preview" | "installed" | "updated" | "unchanged";
  readonly label: string;
  readonly launchAgentPath: string;
  readonly url: string;
  readonly logPath: string;
  readonly programArguments: readonly string[];
  readonly running?: boolean;
}

export async function installDashboardLaunchAgent(
  request: DashboardInstallRequest & { readonly apply: boolean },
  adapters: LaunchAgentAdapters = systemLaunchAgentAdapters
): Promise<DashboardInstallPlan> {
  if (!(await exists(request.cliEntryPoint))) {
    throw new MemStoreCommandError(
      "dashboard_build_missing",
      `Build MemStore first (pnpm build); ${request.cliEntryPoint} does not exist.`
    );
  }
  const plistPath = dashboardLaunchAgentPath(request.homeRoot);
  const content = renderDashboardLaunchAgent(request);
  const previous = await readFile(plistPath, "utf8").catch(() => undefined);
  const programArguments = dashboardProgramArguments(request);
  const base = {
    label: dashboardLaunchAgentLabel,
    launchAgentPath: plistPath,
    url: dashboardUrl(request.port),
    logPath: dashboardLogPath(request.runtimeRoot),
    programArguments
  };
  const state = previous === undefined ? "installed" : previous === content ? "unchanged" : "updated";
  if (!request.apply) return { ...base, dryRun: true, state: "preview" };

  const { domain, service: name } = service(adapters);
  const loaded = await adapters.isLoaded(name);
  const previousPort = previous === undefined ? undefined : /<string>--port<\/string><string>(\d+)<\/string>/u.exec(previous)?.[1];
  // Something else answering on the port (say a foreground `dashboard serve`) would make the job
  // crash-loop on EADDRINUSE while the health check still passed; refuse before changing anything.
  const portHeldByThisJob = loaded && previousPort === String(request.port);
  if (!portHeldByThisJob && await adapters.probe(request.port, 0)) {
    throw new MemStoreCommandError(
      "dashboard_port_in_use",
      `Another process already serves ${base.url}. Stop it (for example a foreground memstore dashboard serve) or choose --port.`
    );
  }
  await mkdir(dirname(plistPath), { recursive: true });
  await mkdir(dirname(base.logPath), { recursive: true, mode: 0o700 });
  if (state !== "unchanged") await writeFileAtomically(plistPath, content, 0o644);
  if (loaded && state !== "unchanged") {
    // A loaded job keeps its old definition until it is booted out and bootstrapped again.
    await adapters.bootout(name);
  }
  if (!loaded || state !== "unchanged") await adapters.bootstrap(domain, plistPath);
  else await adapters.kickstart(name);
  const running = await adapters.probe(request.port, 15_000);
  if (!running) {
    throw new MemStoreCommandError(
      "dashboard_not_running",
      `The LaunchAgent is installed but the dashboard did not answer on ${base.url} within 15 s. See ${base.logPath}.`
    );
  }
  return { ...base, dryRun: false, state, running };
}

export async function uninstallDashboardLaunchAgent(
  request: { readonly homeRoot: string; readonly apply: boolean },
  adapters: LaunchAgentAdapters = systemLaunchAgentAdapters
): Promise<{ readonly dryRun: boolean; readonly state: "preview" | "removed" | "absent"; readonly launchAgentPath: string }> {
  const plistPath = dashboardLaunchAgentPath(request.homeRoot);
  const present = await exists(plistPath);
  const { service: name } = service(adapters);
  const loaded = await adapters.isLoaded(name);
  if (!request.apply) {
    return { dryRun: true, state: present || loaded ? "preview" : "absent", launchAgentPath: plistPath };
  }
  if (loaded) await adapters.bootout(name);
  if (present) await rm(plistPath, { force: true });
  return { dryRun: false, state: present || loaded ? "removed" : "absent", launchAgentPath: plistPath };
}

export async function inspectDashboardLaunchAgent(
  request: { readonly homeRoot: string; readonly port?: number },
  adapters: LaunchAgentAdapters = systemLaunchAgentAdapters
): Promise<{
  readonly installed: boolean;
  readonly loaded: boolean;
  readonly running: boolean;
  readonly url: string;
  readonly launchAgentPath: string;
}> {
  const plistPath = dashboardLaunchAgentPath(request.homeRoot);
  const port = request.port ?? await installedDashboardPort(request.homeRoot) ?? defaultDashboardPort;
  const { service: name } = service(adapters);
  const [installed, loaded, running] = await Promise.all([
    exists(plistPath),
    adapters.isLoaded(name),
    adapters.probe(port, 0)
  ]);
  return { installed, loaded, running, url: dashboardUrl(port), launchAgentPath: plistPath };
}

export async function restartDashboardLaunchAgent(
  request: { readonly homeRoot: string },
  adapters: LaunchAgentAdapters = systemLaunchAgentAdapters
): Promise<{ readonly state: "restarted"; readonly url: string; readonly running: boolean }> {
  const { service: name } = service(adapters);
  if (!(await adapters.isLoaded(name))) {
    throw new MemStoreCommandError(
      "dashboard_not_installed",
      "The dashboard LaunchAgent is not loaded; run memstore dashboard install --apply first."
    );
  }
  await adapters.kickstart(name);
  const port = await installedDashboardPort(request.homeRoot) ?? defaultDashboardPort;
  return { state: "restarted", url: dashboardUrl(port), running: await adapters.probe(port, 15_000) };
}
