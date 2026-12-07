import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { errorEnvelope, MemStoreCommandError, successEnvelope } from "../contracts/envelope.js";
import {
  builtCliEntryPoint,
  inspectDashboardLaunchAgent,
  installDashboardLaunchAgent,
  installedDashboardPort,
  restartDashboardLaunchAgent,
  uninstallDashboardLaunchAgent
} from "./launch-agent.js";
import { defaultDashboardHost, defaultDashboardPort } from "./constants.js";
import { startDashboardServer } from "./server.js";

export const dashboardHelp = `memstore dashboard — 记忆宫殿·Dashboard, the local web memory manager

  memstore dashboard serve [--port 7788]
      Run the dashboard in the foreground on http://127.0.0.1:PORT/.
  memstore dashboard install [--port 7788] [--apply]
      Preview, or with --apply install a LaunchAgent that starts the dashboard
      now and at every login.
  memstore dashboard uninstall [--apply]
  memstore dashboard status
  memstore dashboard restart
      Restart the installed dashboard, for example after pnpm build.
  memstore dashboard open
      Open the dashboard in the default browser.
`;

const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1"]);

function parse(arguments_: readonly string[]) {
  return parseArgs({
    args: [...arguments_],
    allowPositionals: true,
    strict: true,
    options: {
      vault: { type: "string" },
      runtime: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      apply: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false }
    }
  });
}

function roots(values: { readonly vault?: string | undefined; readonly runtime?: string | undefined }) {
  const vaultRoot = values.vault ?? process.env.MEMSTORE_VAULT_ROOT;
  const runtimeRoot = values.runtime ?? process.env.MEMSTORE_RUNTIME_ROOT;
  if (vaultRoot === undefined || runtimeRoot === undefined) {
    throw new MemStoreCommandError(
      "roots_required",
      "Provide --vault and --runtime, or set MEMSTORE_VAULT_ROOT and MEMSTORE_RUNTIME_ROOT."
    );
  }
  return { vaultRoot: resolve(vaultRoot), runtimeRoot: resolve(runtimeRoot) };
}

function port(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new MemStoreCommandError("invalid_port", "--port must be an integer from 1 to 65535.");
  }
  return parsed;
}

function write(command: string, result: unknown, json: boolean, text: string): void {
  process.stdout.write(json ? `${JSON.stringify(successEnvelope(command, result))}\n` : `${text}\n`);
}

/** Entry for `memstore dashboard …`; loaded lazily so hooks never pay for it. */
export async function runDashboardCommand(arguments_: readonly string[]): Promise<void> {
  const parsed = parse(arguments_);
  const action = parsed.positionals[0];
  const json = parsed.values.json;
  const homeRoot = homedir();
  if (action === undefined || parsed.values.help || action === "help") {
    process.stdout.write(dashboardHelp);
    return;
  }
  if (action === "serve") {
    const location = roots(parsed.values);
    const host = parsed.values.host ?? defaultDashboardHost;
    if (!loopbackHosts.has(host)) {
      throw new MemStoreCommandError("invalid_host", "The dashboard only listens on this machine (127.0.0.1, localhost or ::1).");
    }
    const server = await startDashboardServer({
      ...location,
      host,
      port: port(parsed.values.port, defaultDashboardPort)
    });
    process.stderr.write(`memstore-dashboard: serving ${server.url}\n`);
    await new Promise<void>((resolveStop) => {
      const stop = () => { resolveStop(); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    await server.close();
    return;
  }
  if (action === "install") {
    const location = roots(parsed.values);
    const result = await installDashboardLaunchAgent({
      ...location,
      homeRoot,
      port: port(parsed.values.port, await installedDashboardPort(homeRoot) ?? defaultDashboardPort),
      nodeExecutable: process.execPath,
      cliEntryPoint: builtCliEntryPoint(),
      ...(process.env.MEMSTORE_EMBEDDING_MODEL_DIR === undefined
        ? {}
        : { embeddingModelDirectory: process.env.MEMSTORE_EMBEDDING_MODEL_DIR }),
      apply: parsed.values.apply
    });
    write("dashboard.install", result, json, result.dryRun
      ? `Preview: would install ${result.launchAgentPath}\n  serving ${result.url} at every login.\nRe-run with --apply to install and start it.`
      : `记忆宫殿·Dashboard ${result.state}: ${result.url}\n  LaunchAgent ${result.launchAgentPath} starts it at every login.`);
    return;
  }
  if (action === "uninstall") {
    const result = await uninstallDashboardLaunchAgent({ homeRoot, apply: parsed.values.apply });
    write("dashboard.uninstall", result, json, result.dryRun
      ? result.state === "absent"
        ? "The dashboard LaunchAgent is not installed."
        : `Preview: would stop the dashboard and remove ${result.launchAgentPath}. Re-run with --apply.`
      : `Dashboard LaunchAgent ${result.state}.`);
    return;
  }
  if (action === "status") {
    const explicitPort = parsed.values.port === undefined ? undefined : port(parsed.values.port, defaultDashboardPort);
    const result = await inspectDashboardLaunchAgent({ homeRoot, ...(explicitPort === undefined ? {} : { port: explicitPort }) });
    write("dashboard.status", result, json, [
      `installed: ${String(result.installed)}`,
      `loaded:    ${String(result.loaded)}`,
      `running:   ${String(result.running)}`,
      `url:       ${result.url}`
    ].join("\n"));
    return;
  }
  if (action === "restart") {
    const result = await restartDashboardLaunchAgent({ homeRoot });
    write("dashboard.restart", result, json, `Dashboard restarted: ${result.url} (running: ${String(result.running)})`);
    return;
  }
  if (action === "open") {
    const status = await inspectDashboardLaunchAgent({ homeRoot });
    if (!status.running) {
      throw new MemStoreCommandError(
        "dashboard_not_running",
        "The dashboard is not running. Start it with memstore dashboard install --apply, or memstore dashboard serve."
      );
    }
    await new Promise<void>((resolveOpen, rejectOpen) => {
      execFile("/usr/bin/open", [status.url], (error) => {
        if (error === null) resolveOpen();
        else rejectOpen(new Error(error.message));
      });
    });
    write("dashboard.open", { url: status.url }, json, `Opened ${status.url}`);
    return;
  }
  throw new MemStoreCommandError("unknown_command", `Unknown dashboard action ${action}. Run memstore dashboard help.`);
}

/** Process entry from cli/main.ts: runs the command and reports failures like the other commands. */
export async function runDashboardMain(arguments_: readonly string[]): Promise<void> {
  try {
    await runDashboardCommand(arguments_);
  } catch (error) {
    if (arguments_.includes("--json")) {
      const action = arguments_.find((argument) => !argument.startsWith("-")) ?? "help";
      process.stderr.write(`${JSON.stringify(errorEnvelope(`dashboard.${action}`, error))}\n`);
    } else {
      const code = error instanceof MemStoreCommandError ? `${error.code}: ` : "";
      const message = error instanceof Error ? error.message : "Unknown MemStore error.";
      process.stderr.write(`memstore: ${code}${message}\n`);
    }
    process.exitCode = 2;
  }
}
