import { request as httpRequest } from "node:http";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { DashboardServer } from "../../../src/dashboard/server.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureMemories,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

let fixture: DashboardFixture;
let server: DashboardServer;

beforeAll(async () => {
  fixture = await createDashboardFixture();
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

/** Raw request so tests can forge Host and Origin headers that fetch would not send. */
function raw(options: {
  readonly path: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port: server.port,
      path: options.path,
      method: options.method ?? "GET",
      headers: { Host: `127.0.0.1:${String(server.port)}`, ...options.headers }
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: response.headers });
      });
    });
    request.on("error", reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

describe("dashboard server", () => {
  test("answers health and meta over the fixture", async () => {
    const health = await callDashboard(server, "/api/health");
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ ok: true, result: { ok: true, runtimeRoot: fixture.runtimeRoot } });

    const meta = await callDashboard(server, "/api/meta");
    expect(meta.body.ok).toBe(true);
    const result = meta.body.result as { projects: { name: string; activeCount: number }[]; categories: string[] };
    const activeAlpha = fixtureMemories.filter((memory) => memory.scope === "alpha" && memory.lifecycle !== "archived").length;
    expect(result.projects).toContainEqual(expect.objectContaining({ name: "alpha-app", activeCount: activeAlpha }));
    expect(result.categories).toContain("preference_constraint");
  });

  test("serves the page shell and assets with security headers", async () => {
    const page = await raw({ path: "/" });
    expect(page.status).toBe(200);
    expect(page.body).toContain("记忆宫殿");
    expect(page.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(page.headers["x-frame-options"]).toBe("DENY");
    const script = await raw({ path: "/app.js" });
    expect(script.status).toBe(200);
    expect(script.headers["content-type"]).toContain("text/javascript");
  });

  test("never serves files outside the web root", async () => {
    for (const path of ["/../package.json", "/%2e%2e/%2e%2e/package.json", "/lib/../../server.ts", "/..%2f..%2fpackage.json"]) {
      const response = await raw({ path });
      expect(response.status, path).toBe(404);
    }
  });

  test("serves only the listed Three.js files from the installed package", async () => {
    for (const name of ["three.module.js", "three.core.js"]) {
      const response = await raw({ path: `/vendor/three/${name}` });
      expect(response.status, name).toBe(200);
      expect(response.headers["content-type"]).toContain("text/javascript");
      expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
    }
    const module = await raw({ path: "/vendor/three/three.module.js" });
    expect(module.body).toContain("from './three.core.js'");
    for (const path of [
      "/vendor/three/three.webgpu.js", "/vendor/three/package.json", "/vendor/three/../../package.json",
      "/vendor/three/%2e%2e/three.cjs", "/vendor/zod/index.js", "/vendor/"
    ]) {
      const response = await raw({ path });
      expect(response.status, path).toBe(404);
    }
  });

  test("rejects requests addressed to another host (DNS rebinding)", async () => {
    const response = await raw({ path: "/api/health", headers: { Host: "attacker.example:80" } });
    expect(response.status).toBe(403);
    expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: "forbidden_host" } });
    const page = await raw({ path: "/", headers: { Host: "attacker.example" } });
    expect(page.status).toBe(403);
  });

  test("accepts localhost as the host name", async () => {
    const response = await raw({ path: "/api/health", headers: { Host: `localhost:${String(server.port)}`, "X-MemStore-Dashboard": "1" } });
    expect(response.status).toBe(200);
  });

  test("rejects API reads without the dashboard header, so a foreign page cannot trigger them", async () => {
    // A cross-site <img> or no-cors fetch carries a loopback Host but cannot add the header.
    for (const path of ["/api/health", "/api/search?q=keys", "/api/system/doctor?deep=1", "/api/map/semantic"]) {
      const response = await raw({ path, headers: { Origin: "https://attacker.example" } });
      expect(response.status, path).toBe(403);
      expect(JSON.parse(response.body), path).toMatchObject({ error: { code: "missing_dashboard_header" } });
    }
    const page = await raw({ path: "/" });
    expect(page.status).toBe(200);
  });

  test("answers malformed percent-encoding with a client error, not a crash", async () => {
    const api = await raw({ path: "/api/memories/%E0%A4%A", headers: { "X-MemStore-Dashboard": "1" } });
    expect(api.status).toBe(400);
    expect(JSON.parse(api.body)).toMatchObject({ error: { code: "invalid_path" } });
    const page = await raw({ path: "/%E0%A4%A" });
    expect(page.status).toBe(404);
  });

  test("rejects writes without the dashboard header, without JSON or from a foreign origin", async () => {
    const path = "/api/health";
    const noHeader = await raw({ path, method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(JSON.parse(noHeader.body)).toMatchObject({ error: { code: "missing_dashboard_header" } });
    expect(noHeader.status).toBe(403);

    const form = await raw({ path, method: "POST", headers: { "Content-Type": "text/plain", "X-MemStore-Dashboard": "1" }, body: "{}" });
    expect(form.status).toBe(415);

    const foreign = await raw({
      path, method: "POST",
      headers: { "Content-Type": "application/json", "X-MemStore-Dashboard": "1", Origin: "https://attacker.example" },
      body: "{}"
    });
    expect(foreign.status).toBe(403);
    expect(JSON.parse(foreign.body)).toMatchObject({ error: { code: "forbidden_origin" } });

    const nullOrigin = await raw({
      path, method: "POST",
      headers: { "Content-Type": "application/json", "X-MemStore-Dashboard": "1", Origin: "null" },
      body: "{}"
    });
    expect(nullOrigin.status).toBe(403);
  });

  test("a well-formed write to a GET-only route is a 405, not a crash", async () => {
    const response = await raw({
      path: "/api/health", method: "POST",
      headers: { "Content-Type": "application/json", "X-MemStore-Dashboard": "1", Origin: `http://127.0.0.1:${String(server.port)}` },
      body: "{}"
    });
    expect(response.status).toBe(405);
  });

  test("reports unknown API paths and invalid JSON as errors", async () => {
    expect((await callDashboard(server, "/api/nope")).status).toBe(404);
    const invalid = await raw({
      path: "/api/health", method: "POST",
      headers: { "Content-Type": "application/json", "X-MemStore-Dashboard": "1" },
      body: "{not json"
    });
    expect([400, 405]).toContain(invalid.status);
  });
});
