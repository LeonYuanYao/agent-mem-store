import { resolve } from "node:path";
import { z } from "zod";

export const foregroundProtocolVersion = 2;
export const maximumForegroundRequestBytes = 64 * 1024;
export const maximumForegroundResponseBytes = 64 * 1024;

const commonRequestSchema = z.object({
  schemaVersion: z.literal(foregroundProtocolVersion),
  requestId: z.string().min(1),
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  agent: z.string().min(1).optional(),
  requestedAt: z.iso.datetime(),
  deadlineAt: z.iso.datetime(),
  eventId: z.string().min(1).optional()
});

export const foregroundRequestSchema = z.discriminatedUnion("event", [
  commonRequestSchema.extend({ event: z.literal("SessionStart") }),
  commonRequestSchema.extend({
    event: z.literal("UserPromptSubmit"),
    prompt: z.string(),
    turnId: z.string().min(1).optional(),
    signals: z.object({
      files: z.array(z.string()),
      symbols: z.array(z.string()),
      errors: z.array(z.string()),
      commands: z.array(z.string())
    })
  })
]);

const recentWorkResponseSchema = z.object({
  text: z.string().min(1),
  count: z.number().int().positive()
});

export const foregroundResponseSchema = z.discriminatedUnion("state", [
  z.object({
    schemaVersion: z.literal(foregroundProtocolVersion),
    requestId: z.string().min(1),
    state: z.literal("completed"),
    event: z.enum(["SessionStart", "UserPromptSubmit"]),
    text: z.string().min(1),
    receiptId: z.string().min(1),
    renderedTokenCount: z.number().int().nonnegative(),
    recentWork: recentWorkResponseSchema.optional()
  }),
  z.object({
    schemaVersion: z.literal(foregroundProtocolVersion),
    requestId: z.string().min(1),
    state: z.literal("empty"),
    event: z.enum(["SessionStart", "UserPromptSubmit"]),
    reason: z.string().min(1),
    recentWork: recentWorkResponseSchema.optional()
  }),
  z.object({
    schemaVersion: z.literal(foregroundProtocolVersion),
    requestId: z.string().min(1),
    state: z.literal("busy")
  }),
  z.object({
    schemaVersion: z.literal(foregroundProtocolVersion),
    requestId: z.string().min(1),
    state: z.literal("deadline_exceeded")
  }),
  z.object({
    schemaVersion: z.literal(foregroundProtocolVersion),
    requestId: z.string().min(1),
    state: z.literal("unavailable"),
    code: z.string().min(1)
  })
]);

export type ForegroundRequest = z.infer<typeof foregroundRequestSchema>;
export type ForegroundWireResponse = z.infer<typeof foregroundResponseSchema>;

export type ForegroundRetrievalResult = ForegroundWireResponse | {
  readonly state: "unavailable";
  readonly requestId: string;
  readonly code: "socket_unavailable" | "malformed_response";
} | {
  readonly state: "deadline_exceeded";
  readonly requestId: string;
};

export function foregroundRetrievalSocketPath(runtimeRoot: string): string {
  return resolve(runtimeRoot, "state", "foreground-retrieval.sock");
}

// Ephemeral Stop context updates share the private socket, not the retrieval lane.
const contextUpdateBase = z.object({
  schemaVersion: z.literal(foregroundProtocolVersion),
  kind: z.literal("context_update"),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  deadlineAt: z.iso.datetime()
});
export const foregroundContextUpdateSchema = z.discriminatedUnion("action", [
  contextUpdateBase.extend({ action: z.literal("clear") }),
  // Claude Code turns carry no turn id; its reply attaches to the Session's latest turn (ADR-0167).
  contextUpdateBase.extend({ action: z.literal("assistant"), turnId: z.string().min(1).optional(),
    text: z.string(), truncated: z.boolean() })
]);
export const foregroundContextAckSchema = z.object({
  schemaVersion: z.literal(foregroundProtocolVersion),
  requestId: z.string().min(1),
  accepted: z.boolean()
});
