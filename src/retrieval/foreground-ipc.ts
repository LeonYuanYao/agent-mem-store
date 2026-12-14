import { capturedConversationTurns } from "./conversation-history.js";
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { resolve } from "node:path";

import type { EmbeddingAdapter } from "./index.js";
import {
  createForegroundRetrievalLane,
  type ForegroundExecutionControl
} from "./foreground-lane.js";
import type { ForegroundAttemptRecord } from "./foreground-attempts.js";
import {
  prepareSessionStartShadowPack,
  prepareUserPromptShadowPack
} from "./packs.js";
import {
  finishForegroundEvaluation,
  reserveForegroundEvaluation
} from "./shadow-worker.js";
import {
  foregroundContextUpdateSchema,
  foregroundProtocolVersion,
  foregroundRequestSchema,
  foregroundRetrievalSocketPath,
  maximumForegroundRequestBytes,
  type ForegroundRequest,
  type ForegroundWireResponse
} from "./foreground-protocol.js";
import { loadRetrievalSnapshot, type RetrievalSnapshot } from "./snapshot.js";
import { validateRetrievalSnapshot } from "./snapshot.js";
import { JevAutomaticRelevanceFilter, type AutomaticRelevanceFilter } from "./jev.js";
import { JevConnectionWarmer } from "./jev-warm.js";
import { ConversationCache, type ConversationView } from "./conversation-cache.js";
import { isAgentNotification, userPromptText, withoutPrivateText } from "../contracts/prompt-text.js";
import { readDreamingConfiguration } from "../dreaming/config.js";
import {
  claimRecentWorkDelivery,
  loadFirstPromptRecentWorkCandidates,
  type RecentWorkCandidate
} from "../dreaming/recent-work.js";

const maximumRecentPromptSessions = 128;
const maximumStoredPromptCharacters = 16 * 1024;

function isMeaningfulHistoryPrompt(prompt: string): boolean {
  const normalized = prompt.trim().toLocaleLowerCase("en-US");
  if (normalized.length === 0) return false;
  return !(normalized.length <= 12 &&
    /^(ok|okay|yes|sure|continue|好的?|可以|同意|继续|行了?|没问题)[。.!！]?$/u.test(normalized));
}

function boundStoredPrompt(prompt: string): string {
  if (prompt.length <= maximumStoredPromptCharacters) return prompt;
  const retainedCharacters = maximumStoredPromptCharacters - 3;
  const headCharacters = Math.ceil(retainedCharacters / 2);
  const tailCharacters = Math.floor(retainedCharacters / 2);
  return `${prompt.slice(0, headCharacters)}...${prompt.slice(-tailCharacters)}`;
}

function writeResponse(socket: Socket, response: ForegroundWireResponse): void {
  if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
}

async function prepareResponse(request: ForegroundRequest, options: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly adapter: EmbeddingAdapter;
  readonly snapshot: RetrievalSnapshot;
  readonly control: ForegroundExecutionControl;
  readonly recentPrompts: readonly string[];
  readonly conversation: ConversationView;
  readonly relevanceFilter: AutomaticRelevanceFilter;
  readonly onReceiptCommitted: (receiptCommitMs: number) => void;
}): Promise<ForegroundWireResponse> {
  await options.control.checkpoint("before_reservation");
  const reserved = request.eventId === undefined || await reserveForegroundEvaluation({
    runtimeRoot: options.runtimeRoot,
    eventId: request.eventId,
    eventKind: request.event,
    reservedAt: request.requestedAt
  });
  if (!reserved) {
    return {
      schemaVersion: foregroundProtocolVersion,
      requestId: request.requestId,
      state: "empty",
      event: request.event,
      reason: "event_already_evaluated"
    };
  }
  try {
    await options.control.checkpoint("after_reservation");
    let recentWorkCandidates: readonly RecentWorkCandidate[] | undefined;
    let recentWorkTimeZone: string | undefined;
    if (request.event === "UserPromptSubmit") {
      const dreaming = await readDreamingConfiguration(options.runtimeRoot).catch(() => undefined);
      if (dreaming !== undefined) {
        recentWorkTimeZone = dreaming.timezone;
        recentWorkCandidates = await loadFirstPromptRecentWorkCandidates({
          runtimeRoot: options.runtimeRoot,
          projectId: request.projectId,
          sessionId: request.sessionId,
          now: request.requestedAt,
          configuration: dreaming
        }).catch(() => undefined);
      }
    }
    const pack = request.event === "SessionStart"
      ? await prepareSessionStartShadowPack({
          runtimeRoot: options.runtimeRoot,
          vaultRoot: options.vaultRoot,
          projectId: request.projectId,
          sessionId: request.sessionId,
          requestedAt: request.requestedAt,
          ...(request.eventId === undefined ? {} : { eventId: request.eventId }),
          snapshot: options.snapshot,
          foregroundControl: options.control
        })
      : await prepareUserPromptShadowPack({
          runtimeRoot: options.runtimeRoot,
          vaultRoot: options.vaultRoot,
          projectId: request.projectId,
          sessionId: request.sessionId,
          ...(request.agent === undefined ? {} : { agent: request.agent }),
          prompt: request.prompt,
          recentPrompts: options.recentPrompts,
          conversation: options.conversation,
          relevanceFilter: options.relevanceFilter,
          ...(recentWorkCandidates === undefined ? {} : { recentWorkCandidates }),
          ...(recentWorkTimeZone === undefined ? {} : { recentWorkTimeZone }),
          foregroundDeadlineAt: Date.parse(request.deadlineAt),
          signals: request.signals,
          adapter: options.adapter,
          requestedAt: request.requestedAt,
          ...(request.eventId === undefined ? {} : { eventId: request.eventId }),
          snapshot: options.snapshot,
          foregroundControl: options.control
        });
    options.onReceiptCommitted(pack.receiptCommitMs);
    if (pack.receiptId.startsWith("msreceipt_unrecorded_")) {
      throw new Error("Foreground retrieval receipt was not recorded.");
    }
    // Claim the per-session recent-work marker once turn-1 evaluation completes (ADR-0203, ADR-0204).
    let deliveredRecentWork = pack.recentWork;
    if (recentWorkCandidates !== undefined && recentWorkCandidates.length > 0) {
      const claimed = await claimRecentWorkDelivery(options.runtimeRoot, request.sessionId).catch(() => false);
      if (!claimed) deliveredRecentWork = undefined;
    }
    if (pack.text.length === 0) {
      return {
        schemaVersion: foregroundProtocolVersion,
        requestId: request.requestId,
        state: "empty",
        event: request.event,
        reason: pack.emptyReason ?? "no_eligible_memory",
        ...(deliveredRecentWork === undefined ? {} : { recentWork: deliveredRecentWork })
      };
    }
    return {
      schemaVersion: foregroundProtocolVersion,
      requestId: request.requestId,
      state: "completed",
      event: request.event,
      text: pack.text,
      receiptId: pack.receiptId,
      renderedTokenCount: pack.renderedTokenCount,
      ...(deliveredRecentWork === undefined ? {} : { recentWork: deliveredRecentWork })
    };
  } catch (error) {
    if (request.eventId !== undefined) {
      await finishForegroundEvaluation({
        runtimeRoot: options.runtimeRoot,
        eventId: request.eventId,
        state: "retrying",
        errorCode: "foreground_retrieval_failed",
        updatedAt: request.requestedAt
      });
    }
    throw error;
  }
}

function serveConnection(socket: Socket, options: {
  readonly conversations: ConversationCache;
  readonly lane: ReturnType<typeof createForegroundRetrievalLane<
    ForegroundRequest,
    ForegroundWireResponse
  >>;
  readonly onPressure?: () => void;
  readonly onActivity?: (options: { readonly warmNow: boolean }) => void;
}): void {
  let source = Buffer.alloc(0);
  let handled = false;
  const disconnect = new AbortController();
  socket.on("data", (chunk: Buffer) => {
    if (handled) return;
    source = Buffer.concat([source, chunk]);
    if (source.byteLength > maximumForegroundRequestBytes) {
      handled = true;
      writeResponse(socket, {
        schemaVersion: foregroundProtocolVersion,
        requestId: "oversized",
        state: "unavailable",
        code: "request_too_large"
      });
      return;
    }
    const newline = source.indexOf(0x0a);
    if (newline < 0) return;
    handled = true;
    let document: unknown;
    try {
      document = JSON.parse(source.subarray(0, newline).toString("utf8"));
    } catch {
      writeResponse(socket, {
        schemaVersion: foregroundProtocolVersion,
        requestId: "malformed",
        state: "unavailable",
        code: "malformed_request"
      });
      return;
    }
    const update = foregroundContextUpdateSchema.safeParse(document);
    if (update.success) {
      const message = update.data;
      // A cleared conversation marks a Session boundary; its first prompt usually follows.
      options.onActivity?.({ warmNow: message.action === "clear" });
      let accepted = false;
      if (Date.parse(message.deadlineAt) > Date.now()) {
        if (message.action === "clear") {
          options.conversations.clearSession(message.sessionId);
          accepted = true;
        } else {
          accepted = options.conversations.assistant(message.sessionId, message.turnId, message.text, message.truncated);
        }
      }
      socket.end(`${JSON.stringify({ schemaVersion: foregroundProtocolVersion, requestId: message.requestId, accepted })}\n`);
      return;
    }
    const parsed = foregroundRequestSchema.safeParse(document);
    if (!parsed.success) {
      writeResponse(socket, {
        schemaVersion: foregroundProtocolVersion,
        requestId: "malformed",
        state: "unavailable",
        code: "malformed_request"
      });
      return;
    }
    options.onPressure?.();
    options.onActivity?.({ warmNow: false });
    void options.lane.run(parsed.data, { signal: disconnect.signal }).then((response) => {
      if (response.state === "cancelled") return;
      if (response.state === "busy" || response.state === "deadline_exceeded") {
        writeResponse(socket, {
          schemaVersion: foregroundProtocolVersion,
          requestId: response.requestId,
          state: response.state
        });
        return;
      }
      if (response.state === "unavailable") {
        writeResponse(socket, {
          schemaVersion: foregroundProtocolVersion,
          requestId: response.requestId,
          state: "unavailable",
          code: "retrieval_unavailable"
        });
        return;
      }
      writeResponse(socket, response);
    });
  });
  socket.on("error", () => { disconnect.abort(); });
  socket.on("close", () => { disconnect.abort(); });
}

async function socketAcceptsConnections(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    const socket = createConnection(socketPath);
    const finish = (active: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(active);
    };
    const timer = setTimeout(() => { finish(false); }, 100);
    socket.once("connect", () => { finish(true); });
    socket.once("error", () => { finish(false); });
  });
}

async function removeStaleSocket(socketPath: string): Promise<void> {
  try {
    const metadata = await lstat(socketPath);
    if (!metadata.isSocket()) throw new Error(`Foreground retrieval path is not a socket: ${socketPath}`);
    if (await socketAcceptsConnections(socketPath)) {
      throw new Error(`Foreground retrieval socket is already active: ${socketPath}`);
    }
    await rm(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function startForegroundRetrievalServer(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly adapter: EmbeddingAdapter;
  readonly snapshot?: RetrievalSnapshot;
  readonly allowUnavailableSnapshot?: boolean;
  readonly onAttempt?: (attempt: ForegroundAttemptRecord) => void;
  readonly onPressure?: () => void;
}): Promise<{
  readonly socketPath: string;
  publishSnapshot(snapshot: RetrievalSnapshot): void;
  close(): Promise<void>;
}> {
  const socketPath = foregroundRetrievalSocketPath(request.runtimeRoot);
  await mkdir(resolve(request.runtimeRoot, "state"), { recursive: true, mode: 0o700 });
  await removeStaleSocket(socketPath);
  let activeSnapshot = request.snapshot;
  if (activeSnapshot === undefined) {
    try {
      activeSnapshot = await loadRetrievalSnapshot({ runtimeRoot: request.runtimeRoot });
    } catch (error) {
      if (request.allowUnavailableSnapshot !== true) throw error;
    }
  }
  const requestSnapshotIds = new Map<string, string>();
  const requestReceiptCommitMs = new Map<string, number>();
  const relevanceFilter = new JevAutomaticRelevanceFilter({ runtimeRoot: request.runtimeRoot });
  const warmer = new JevConnectionWarmer({ warm: (options) => relevanceFilter.warm(options) });
  const conversations = new ConversationCache();
  const recentPromptsBySession = new Map<string, readonly string[]>();
  const lane = createForegroundRetrievalLane<ForegroundRequest, ForegroundWireResponse>({
    execute: async (receivedRequest, control) => {
      // Retrieval, history and Jev see only what the user wrote (ADR-0154), without what they marked private (ADR-0161).
      const foregroundRequest: ForegroundRequest = receivedRequest.event === "UserPromptSubmit"
        ? { ...receivedRequest, prompt: withoutPrivateText(userPromptText(receivedRequest.prompt)).text }
        : receivedRequest;
      const notification = foregroundRequest.event === "UserPromptSubmit" && isAgentNotification(foregroundRequest.prompt);
      const snapshot = activeSnapshot;
      if (snapshot !== undefined) {
        requestSnapshotIds.set(foregroundRequest.requestId, snapshot.indexRevisionId);
      }
      const historyKey = `${foregroundRequest.projectId}\0${foregroundRequest.sessionId}`;
      // After a Worker restart the in-memory history is empty: rebuild it from capture (ADR-0167).
      if (foregroundRequest.event === "UserPromptSubmit" && !notification &&
          !conversations.has(foregroundRequest.projectId, foregroundRequest.sessionId)) {
        conversations.seed(foregroundRequest.projectId, foregroundRequest.sessionId, await capturedConversationTurns({
          runtimeRoot: request.runtimeRoot, sessionId: foregroundRequest.sessionId, currentPrompt: foregroundRequest.prompt
        }).catch(() => []));
      }
      const conversation = foregroundRequest.event === "UserPromptSubmit" && !notification
        ? conversations.beginUser(foregroundRequest.projectId, foregroundRequest.sessionId, foregroundRequest.turnId, foregroundRequest.prompt)
        : { messages: [], status: "missing" as const };
      let recentPrompts: readonly string[] = [];
      if (foregroundRequest.event === "SessionStart") {
        conversations.clearSession(foregroundRequest.sessionId);
        recentPromptsBySession.delete(historyKey);
      } else {
        recentPrompts = recentPromptsBySession.get(historyKey) ?? [];
        const normalizedPrompt = foregroundRequest.prompt.trim().replace(/\s+/gu, " ");
        if (!notification && isMeaningfulHistoryPrompt(normalizedPrompt)) {
          recentPromptsBySession.delete(historyKey);
          recentPromptsBySession.set(
            historyKey,
            [
              boundStoredPrompt(normalizedPrompt),
              ...recentPrompts.filter((prompt) => prompt !== normalizedPrompt)
            ].slice(0, 3)
          );
          if (recentPromptsBySession.size > maximumRecentPromptSessions) {
            const oldestHistoryKey = recentPromptsBySession.keys().next().value;
            if (oldestHistoryKey !== undefined) recentPromptsBySession.delete(oldestHistoryKey);
          }
        }
      }
      return snapshot === undefined
      ? Promise.resolve({
          schemaVersion: foregroundProtocolVersion,
          requestId: foregroundRequest.requestId,
          state: "unavailable" as const,
          code: "snapshot_unavailable"
        })
      : prepareResponse(foregroundRequest, {
          ...request,
          snapshot,
          control,
          recentPrompts,
          conversation,
          relevanceFilter,
          onReceiptCommitted: (receiptCommitMs) => {
            requestReceiptCommitMs.set(foregroundRequest.requestId, receiptCommitMs);
          }
        });
    },
    onAttempt: (attempt, foregroundRequest, result) => {
      const indexRevisionId = requestSnapshotIds.get(foregroundRequest.requestId);
      const receiptCommitMs = requestReceiptCommitMs.get(foregroundRequest.requestId) ?? 0;
      requestSnapshotIds.delete(foregroundRequest.requestId);
      requestReceiptCommitMs.delete(foregroundRequest.requestId);
      request.onAttempt?.({
        requestId: foregroundRequest.requestId,
        eventKind: foregroundRequest.event,
        ...(foregroundRequest.eventId === undefined
          ? {}
          : { eventId: foregroundRequest.eventId }),
        projectId: foregroundRequest.projectId,
        ...(result.state === "completed" ? { receiptId: result.receiptId } : {}),
        ...(indexRevisionId === undefined ? {} : { indexRevisionId }),
        outcome: attempt.outcome,
        admissionDelayMs: attempt.admissionDelayMs,
        computeMs: attempt.computeMs,
        receiptCommitMs,
        observedClientElapsedMs: attempt.computeMs,
        ...(attempt.outcome === "cancelled"
          ? { cancellationObservedMs: attempt.computeMs }
          : {}),
        postDeadlineWorkMs: attempt.postDeadlineWorkMs,
        createdAt: attempt.createdAt,
        completedAt: attempt.completedAt
      });
    }
  });
  const server = createServer((socket) => {
    serveConnection(socket, {
      lane,
      conversations,
      onActivity: (options) => { warmer.noteActivity(options); },
      ...(request.onPressure === undefined ? {} : { onPressure: request.onPressure })
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error): void => { rejectListen(error); };
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.off("error", onError);
      resolveListen();
    });
  });
  await chmod(socketPath, 0o600);
  let closed = false;
  return {
    socketPath,
    publishSnapshot: (snapshot) => {
      activeSnapshot = validateRetrievalSnapshot(snapshot);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      warmer.close();
      await closeServer(server);
      await rm(socketPath, { force: true });
    }
  };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error === undefined) resolveClose();
      else rejectClose(error);
    });
  });
}
