import { z } from "zod";

import { MemStoreCommandError } from "../contracts/envelope.js";
import type { DashboardContext } from "./context.js";

/** An error that maps to one HTTP status and a stable code for the browser. */
export class HttpError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface RouteRequest {
  readonly method: string;
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

export type RouteHandler = (
  request: RouteRequest,
  context: DashboardContext
) => Promise<unknown>;

export interface Route {
  readonly method: "GET" | "POST";
  /** Path pattern such as `/api/memories/:ref`; parameters match one URL segment. */
  readonly pattern: string;
  /** Stable name reported in the response envelope, for example `memories.list`. */
  readonly name: string;
  readonly handler: RouteHandler;
}

interface CompiledRoute extends Route {
  readonly expression: RegExp;
  readonly keys: readonly string[];
}

function compile(route: Route): CompiledRoute {
  const keys: string[] = [];
  const source = route.pattern
    .split("/")
    .map((segment) => {
      if (segment.startsWith(":")) {
        keys.push(segment.slice(1));
        return "([^/]+)";
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    })
    .join("/");
  return { ...route, expression: new RegExp(`^${source}$`, "u"), keys };
}

export class Router {
  private readonly routes: CompiledRoute[] = [];

  public add(route: Route): void {
    this.routes.push(compile(route));
  }

  public addAll(routes: readonly Route[]): void {
    for (const route of routes) this.add(route);
  }

  public match(method: string, path: string):
    | { readonly route: Route; readonly params: Record<string, string> }
    | { readonly route: undefined; readonly methodMismatch: boolean } {
    let methodMismatch = false;
    for (const route of this.routes) {
      const found = route.expression.exec(path);
      if (found === null) continue;
      if (route.method !== method) {
        methodMismatch = true;
        continue;
      }
      const params: Record<string, string> = {};
      for (const [index, key] of route.keys.entries()) {
        try {
          params[key] = decodeURIComponent(found[index + 1] ?? "");
        } catch {
          throw new HttpError(400, "invalid_path", "The request path is not valid URL encoding.");
        }
      }
      return { route, params };
    }
    return { route: undefined, methodMismatch };
  }

  public list(): readonly Route[] {
    return this.routes;
  }
}

/** Maps any thrown value to an HTTP status and a body-safe code and message. */
export function describeError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof HttpError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const where = issue === undefined || issue.path.length === 0 ? "" : `${issue.path.join(".")}: `;
    return {
      status: 400,
      code: "invalid_request",
      message: `${where}${issue?.message ?? "Invalid request."}`
    };
  }
  if (error instanceof MemStoreCommandError) {
    return { status: 422, code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : "Unknown dashboard error.";
  return { status: 500, code: "internal_error", message };
}

/** Reads one optional query parameter as a trimmed non-empty string. */
export function queryString(query: URLSearchParams, name: string): string | undefined {
  const value = query.get(name)?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** Reads one optional integer query parameter inside an inclusive range. */
export function queryInteger(
  query: URLSearchParams,
  name: string,
  range: { readonly min: number; readonly max: number; readonly fallback: number }
): number {
  const raw = queryString(query, name);
  if (raw === undefined) return range.fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw new HttpError(400, "invalid_request", `${name} must be an integer from ${String(range.min)} to ${String(range.max)}.`);
  }
  return value;
}
