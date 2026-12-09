import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, resolve, sep } from "node:path";

import { errorEnvelope, successEnvelope } from "../contracts/envelope.js";
import { dashboardRoutes } from "./api/index.js";
import { DashboardContext, type DashboardContextOptions } from "./context.js";
import { dashboardWriteHeader, defaultDashboardHost, defaultDashboardPort } from "./constants.js";
import { describeError, HttpError, Router } from "./http.js";

export { dashboardWriteHeader, defaultDashboardHost, defaultDashboardPort } from "./constants.js";
const maximumBodyBytes = 1_048_576;

const contentTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2"
};

const securityHeaders: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join("; ")
};

export interface DashboardServerOptions extends Omit<DashboardContextOptions, "webRoot"> {
  readonly host?: string;
  /** 0 picks a free port, which tests use. */
  readonly port?: number;
  readonly webRoot?: string;
}

export interface DashboardServer {
  readonly url: string;
  readonly port: number;
  readonly context: DashboardContext;
  close(): Promise<void>;
}

/** The browser assets ship as source files next to this module, outside the TypeScript build. */
export function defaultWebRoot(): string {
  // dist/dashboard/server.js and src/dashboard/server.ts both resolve to src/dashboard/web.
  return resolve(new URL(".", import.meta.url).pathname, "..", "..", "src", "dashboard", "web");
}

/**
 * Third-party browser modules served from the installed package rather than copied into
 * `web/`: a fixed list of paths, each mapped to one file, so nothing else under
 * `node_modules` is reachable. Three.js draws the 3D palace; `three.module.js` imports
 * `./three.core.js`, so both sit under one URL directory.
 */
function vendorFiles(): ReadonlyMap<string, string> {
  const files = new Map<string, string>();
  try {
    const build = dirname(createRequire(import.meta.url).resolve("three"));
    for (const name of ["three.module.js", "three.core.js"]) files.set(`/vendor/three/${name}`, join(build, name));
  } catch {
    // Not installed: the paths answer 404 and the 3D view reports that it cannot load.
  }
  return files;
}

function allowedHosts(host: string, port: number): ReadonlySet<string> {
  const names = new Set(["127.0.0.1", "localhost", "[::1]"]);
  if (host !== "0.0.0.0" && host !== "::") names.add(host.includes(":") ? `[${host}]` : host);
  return new Set([...names].map((name) => `${name}:${String(port)}`));
}

function send(
  response: ServerResponse,
  status: number,
  body: string | Buffer,
  headers: Readonly<Record<string, string>>
): void {
  response.writeHead(status, { ...securityHeaders, ...headers, "Content-Length": String(Buffer.byteLength(body)) });
  response.end(body);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  send(response, status, JSON.stringify(value), {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.byteLength;
    if (size > maximumBodyBytes) throw new HttpError(413, "body_too_large", "Request body exceeds 1 MB.");
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "invalid_json", "Request body is not valid JSON.");
  }
}

/**
 * Rejects requests a web page on another origin could forge: an unexpected
 * Host (DNS rebinding) for every request; for every API request a missing
 * custom header (some reads have side effects or cost CPU, and a foreign page
 * cannot add the header without a preflight we never grant); and for writes a
 * non-JSON body or a foreign Origin.
 */
function guard(request: IncomingMessage, hosts: ReadonlySet<string>, isApi: boolean): void {
  const host = request.headers.host ?? "";
  if (!hosts.has(host)) {
    throw new HttpError(403, "forbidden_host", "The dashboard only answers requests addressed to this machine.");
  }
  const method = request.method ?? "GET";
  if (isApi && request.headers[dashboardWriteHeader] !== "1") {
    throw new HttpError(403, "missing_dashboard_header", "API requests must come from the dashboard page.");
  }
  if (method === "GET" || method === "HEAD") return;
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "json_required", "Write requests must send application/json.");
  }
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== "null") {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      throw new HttpError(403, "forbidden_origin", "The request origin is not the dashboard.");
    }
    if (!hosts.has(originHost)) {
      throw new HttpError(403, "forbidden_origin", "The request origin is not the dashboard.");
    }
  } else if (origin === "null") {
    throw new HttpError(403, "forbidden_origin", "The request origin is not the dashboard.");
  }
}

async function sendFile(response: ServerResponse, filePath: string, method: string): Promise<void> {
  const body = await readFile(filePath);
  const type = contentTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream";
  const headers = { "Content-Type": type, "Cache-Control": "no-cache" };
  if (method === "HEAD") {
    response.writeHead(200, { ...securityHeaders, ...headers, "Content-Length": String(body.byteLength) });
    response.end();
    return;
  }
  send(response, 200, body, headers);
}

async function serveVendor(response: ServerResponse, filePath: string, method: string): Promise<void> {
  try {
    if (!(await stat(filePath)).isFile()) throw new Error("not a file");
  } catch {
    throw new HttpError(404, "not_found", "No such page.");
  }
  await sendFile(response, filePath, method);
}

async function serveStatic(response: ServerResponse, webRoot: string, path: string, method: string): Promise<void> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new HttpError(404, "not_found", "No such page.");
  }
  const relative = path === "/" ? "index.html" : decoded.replace(/^\/+/u, "");
  const root = await realpath(webRoot);
  const candidate = resolve(root, relative);
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    throw new HttpError(404, "not_found", "No such page.");
  }
  let filePath = candidate;
  try {
    filePath = await realpath(candidate);
    if (!filePath.startsWith(`${root}${sep}`)) throw new HttpError(404, "not_found", "No such page.");
    if (!(await stat(filePath)).isFile()) throw new HttpError(404, "not_found", "No such page.");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(404, "not_found", "No such page.");
  }
  await sendFile(response, filePath, method);
}

export async function startDashboardServer(options: DashboardServerOptions): Promise<DashboardServer> {
  const host = options.host ?? defaultDashboardHost;
  const context = new DashboardContext({
    runtimeRoot: resolve(options.runtimeRoot),
    vaultRoot: resolve(options.vaultRoot),
    webRoot: resolve(options.webRoot ?? defaultWebRoot()),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.embeddingAdapter === undefined ? {} : { embeddingAdapter: options.embeddingAdapter })
  });
  const router = new Router();
  router.addAll(dashboardRoutes);
  const vendor = vendorFiles();
  let hosts: ReadonlySet<string> = new Set();

  const server: Server = createServer((request, response) => {
    void handle(request, response);
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", "http://dashboard.invalid");
    const isApi = url.pathname.startsWith("/api/");
    try {
      guard(request, hosts, isApi);
      if (!isApi) {
        if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "method_not_allowed", "Pages are read-only.");
        const vendorFile = vendor.get(url.pathname);
        if (vendorFile !== undefined) await serveVendor(response, vendorFile, method);
        else if (url.pathname.startsWith("/vendor/")) throw new HttpError(404, "not_found", "No such page.");
        else await serveStatic(response, context.webRoot, url.pathname, method);
        return;
      }
      const matched = router.match(method, url.pathname);
      if (matched.route === undefined) {
        throw matched.methodMismatch
          ? new HttpError(405, "method_not_allowed", `${method} is not supported here.`)
          : new HttpError(404, "not_found", `No API at ${url.pathname}.`);
      }
      const body = method === "POST" ? await readJsonBody(request) : undefined;
      const result = await matched.route.handler({
        method,
        path: url.pathname,
        params: matched.params,
        query: url.searchParams,
        body
      }, context);
      if (method === "POST") context.invalidate();
      sendJson(response, 200, successEnvelope(`dashboard.${matched.route.name}`, result));
    } catch (error) {
      const described = describeError(error);
      if (described.status >= 500) {
        process.stderr.write(`memstore-dashboard: ${method} ${url.pathname} failed: ${described.message}\n`);
      }
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (isApi || described.status === 403) {
        const envelope = errorEnvelope("dashboard", error);
        sendJson(response, described.status, {
          ...envelope,
          error: { code: described.code, message: described.message }
        });
      } else {
        send(response, described.status, described.message, { "Content-Type": "text/plain; charset=utf-8" });
      }
    }
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port ?? defaultDashboardPort, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const port = (server.address() as AddressInfo).port;
  hosts = allowedHosts(host, port);
  // Warm the memory store so the first page view after login does not wait for every Vault file.
  void context.store.all().catch(() => undefined);
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
  return {
    url: `http://${displayHost}:${String(port)}/`,
    port,
    context,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => { resolveClose(); });
        server.closeAllConnections();
      });
      await context.close();
    }
  };
}

