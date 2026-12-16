#!/usr/bin/env node

import { dreamDigest } from "../dreaming/digest.js";
import { dismissInstructionSuggestion, instructionSuggestionLines, readInstructionSuggestions, refreshInstructionSuggestions } from "../dreaming/instructions.js";
import {
  checkMergeSuggestions, dismissMergeSuggestion, mergeSuggestionLines, readMergeSuggestions, refreshMergeSuggestions
} from "../dreaming/merges.js";
import { acceptRule, dismissRule, listRules } from "../operations/rule-suggestions.js";
import { recallSources } from "../retrieval/sources.js";
import { fetchLarkDocument, rememberDocument } from "../operations/remember-document.js";
import { readDreamingConfiguration, resolveDreamingCodexHome, type DreamingConfiguration } from "../dreaming/config.js";
import { CodexDreamModel, type DreamModel } from "../dreaming/model.js";
import { applyCompletedRuns, inspectDreams, renderDreamReports, rollbackDreamMemories, runNextDreamStep, startDreamRun } from "../dreaming/run.js";
import { writeApplyNote } from "../dreaming/report.js";
import { access, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { text as consumeText } from "node:stream/consumers";
import { z } from "zod";

import {
  errorEnvelope,
  MemStoreCommandError,
  successEnvelope
} from "../contracts/envelope.js";
import { initializeMemStore } from "../operations/initialize.js";
import { knowledgeCategorySchema, type KnowledgeCategory } from "../memories/categories.js";
import { formatMemoryReference } from "../memories/reference.js";
import {
  inspectMemoryCapacity,
  loadMemoryCapacityPolicy,
  previewMemoryWorkingSet,
  rebalanceMemoryWorkingSet
} from "../capacity/index.js";
import { loadConfiguration } from "../configuration/index.js";
import { previewCorpusRetention, applyCorpusRetention, parseCorpusRetentionPreview, inspectCorpusRetention, loadCorpusRetentionConfiguration } from "../capacity/corpus-retention.js";
import { readSessionProjectRoute, setSessionProjectRoute } from "../projects/session-route.js";
import { migrateSessionProject } from "../operations/session-migration.js";
import {
  applyCategoryPlan,
  applyMemoryCategoryChange,
  categoryPlanSchema,
  classifyMemoryCategories,
  previewMemoryCategoryChange
} from "../operations/memory-category.js";
import { applyMemoryScopeChange, previewMemoryScopeChange } from "../operations/memory-scope.js";
import { acceptMergeSuggestion, autoAcceptMergeSuggestions, undoMergeSuggestion } from "../operations/memory-merge.js";
import { loadArchiveRetentionMonths } from "../lifecycle/archive-retention.js";
import { prepareShadowEmbedding } from "../operations/embedding-install.js";
import { migrateMemoryCategories } from "../operations/category-migration.js";
import {
  inspectOfficialShadowWindow,
  startOfficialShadowWindow
} from "../operations/shadow-window.js";
import {
  inspectKnowledgeVerificationRun,
  parseKnowledgeVerificationInput,
  recordKnowledgeVerificationRun
} from "../operations/knowledge-verification.js";
import { inspectDoctor, retryOperation } from "../operations/maintenance.js";
import {
  applyMemoryLifecycleChange,
  previewMemoryLifecycleChange
} from "../operations/memory-lifecycle.js";
import {
  archiveOperationalMemories,
  auditMemoryQuality,
  repairExactCompactRepresentations
} from "../operations/quality.js";
import {
  enqueueCompactBackfill,
  inspectMemoryQualityPipeline,
  retryRepairableMemoryQuality,
  scheduleCompactQuality
} from "../quality/pipeline.js";
import {
  discoverDuplicateClusters,
  inspectDuplicateClusters
} from "../quality/duplicates.js";
import {
  compactRuntimeDatabase,
  createRuntimeBackup,
  inspectMigrationReadiness,
  pauseForMigration,
  resumeAfterMigration,
  validatePortableVault
} from "../operations/portability.js";
import { executeRecall } from "../operations/recall.js";
import {
  applySingleMemoryPurge,
  previewArchivePurge,
  previewSingleMemoryPurge,
  runArchivePurgeBatch
} from "../purge/index.js";
import {
  approveRepairGate1,
  approveRepairGate2,
  inspectRepair,
  prepareRepair,
  recordRepairApplication,
  recordRepairProposal,
  recordRepairReplay,
  recordSafetyObservation
} from "../repair/index.js";
import {
  projectCollisions,
  projectLink,
  projectList,
  projectRegister,
  projectRelinkRoot,
  projectResolveCollision,
  projectStatus,
  projectUnlink
} from "../operations/project.js";
import { inspectOperation, inspectStatus, waitForOperation } from "../operations/status.js";
import { SwiftNotifierAdapter } from "../adapters/macos/notifier.js";
import { CodexLunaAdapter } from "../luna/index.js";
import { CodexTerraRetrievalJudge } from "../retrieval/judge.js";
import {
  inspectSensitivityAssessment,
  inspectSensitivityStatus
} from "../sensitivity/summary.js";
import { startForegroundRuntime } from "../retrieval/foreground-runtime.js";
import { openRuntimeDatabase } from "../runtime/database.js";
import { configureRetrievalIndexCoordinator } from "../retrieval/index-coordinator.js";
import { runCodexHook } from "./codex-hook.js";
import {
  applyManagedIntegration,
  applyManagedIntegrationUpgrade,
  applyNativeMemoryCutover,
  managedIntegrationRequest,
  previewManagedIntegration,
  previewManagedIntegrationUninstall,
  previewManagedIntegrationUpgrade,
  previewNativeMemoryCutover,
  recordedManagedRequest,
  rehearseNativeMemoryCutover,
  repairManagedIntegration,
  rollbackNativeMemoryCutover,
  uninstallManagedIntegration
} from "../integration/managed.js";
import {
  applyFriendlySetup,
  previewFriendlySetup,
  recordShadowModeAfterRollback
} from "../integration/setup.js";
import { systemWorkerLaunchAgentControl } from "../integration/worker-launch-agent.js";
import { applyReviewAction, type ReviewAction } from "../review/actions.js";
import { generateReviewInbox } from "../review/inbox.js";
import {
  dispatchNextReminder,
  prepareReviewReminder
} from "../review/reminders.js";
import { runWorker, runWorkerOnce, type WorkerAdapters } from "../worker/main.js";
import {
  EmbeddingArtifactMismatchError,
  loadConfiguredEmbeddingAdapter
} from "../retrieval/embeddings/configured.js";
import {
  rememberAssert,
  rememberExtract,
  resolveRememberScope,
  type RememberScope,
  type StartupPolicy
} from "../operations/remember.js";

function commandIdentity(arguments_: readonly string[]): string {
  return [arguments_[0], arguments_[1]].filter(Boolean).join(".") || "unknown";
}

function normalizeOptionalWait(arguments_: readonly string[]): string[] {
  const normalized = [...arguments_];
  const index = normalized.indexOf("--wait");
  if (index >= 0 && (normalized[index + 1] === undefined || normalized[index + 1]?.startsWith("--"))) {
    normalized.splice(index + 1, 0, "120");
  }
  return normalized;
}

function parseCommon(arguments_: readonly string[]) {
  return parseArgs({
    args: normalizeOptionalWait(arguments_),
    allowPositionals: true,
    strict: true,
    options: {
      vault: { type: "string" },
      runtime: { type: "string" },
      path: { type: "string" },
      "project-id": { type: "string" },
      "session-id": { type: "string" },
      scope: { type: "string" },
      startup: { type: "string" },
      text: { type: "string" },
      stdin: { type: "boolean", default: false },
      file: { type: "string" },
      from: { type: "string" },
      since: { type: "string" },
      lark: { type: "string" },
      title: { type: "string" },
      name: { type: "string" },
      source: { type: "string" },
      "confirm-sensitive": { type: "string" },
      revision: { type: "string" },
      detail: { type: "string" },
      limit: { type: "string" },
      cursor: { type: "string" },
      "target-tokens": { type: "string" },
      direction: { type: "string" },
      receipt: { type: "string" },
      memory: { type: "string" },
      to: { type: "string" },
      use: { type: "string" },
      separate: { type: "boolean", default: false },
      wait: { type: "string" },
      deep: { type: "boolean", default: false },
      output: { type: "string" },
      backup: { type: "string" },
      bodies: { type: "string" },
      bytes: { type: "string" },
      "duration-ms": { type: "string" },
      executable: { type: "string" },
      "digest-key": { type: "string" },
      due: { type: "string" },
      days: { type: "string" },
      resolution: { type: "string" },
      replaces: { type: "string" },
      summary: { type: "string" },
      conditions: { type: "string" },
      interval: { type: "string" },
      model: { type: "string" },
      mode: { type: "string" },
      "program-version": { type: "string" },
      "code-revision": { type: "string" },
      gate: { type: "string" },
      home: { type: "string" },
      repo: { type: "string" },
      notifier: { type: "string" },
      node: { type: "string" },
      "luna-codex-home": { type: "string" },
      "codex-executable": { type: "string" },
      "embedding-model-dir": { type: "string" },
      "probe-event": { type: "string" },
      window: { type: "string" },
      reason: { type: "string" },
      category: { type: "string" },
      safety: { type: "string" },
      plan: { type: "string" },
      classify: { type: "boolean", default: false },
      "include-human": { type: "boolean", default: false },
      target: { type: "string", multiple: true },
      "native-store": { type: "string", multiple: true },
      preview: { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      refresh: { type: "boolean", default: false },
      json: { type: "boolean", default: false }
    }
  });
}

async function runFriendlySetup(arguments_: readonly string[]): Promise<unknown> {
  const parsed = parseCommon(arguments_);
  if (parsed.values.preview && parsed.values.apply) {
    throw new MemStoreCommandError(
      "setup_mode_conflict",
      "Use either --preview or --apply, not both. Setup previews by default."
    );
  }
  // Without --mode, setup picks the default: Active for a new installation, the installed mode otherwise.
  const mode = parsed.values.mode === undefined
    ? undefined
    : z.enum(["active", "shadow"]).parse(parsed.values.mode);
  const preview = await previewFriendlySetup({
    ...(parsed.values.home === undefined ? {} : { homeRoot: parsed.values.home }),
    ...(parsed.values.repo === undefined ? {} : { repositoryRoot: parsed.values.repo }),
    ...(parsed.values.vault === undefined ? {} : { vaultRoot: parsed.values.vault }),
    ...(parsed.values.runtime === undefined ? {} : { runtimeRoot: parsed.values.runtime }),
    ...(parsed.values.notifier === undefined ? {} : { notifierSource: parsed.values.notifier }),
    ...(parsed.values.node === undefined ? {} : { nodeExecutable: parsed.values.node }),
    ...(parsed.values["luna-codex-home"] === undefined
      ? {}
      : { lunaCodexHome: parsed.values["luna-codex-home"] }),
    ...(parsed.values["codex-executable"] === undefined
      ? {}
      : { codexExecutable: parsed.values["codex-executable"] }),
    ...(parsed.values["embedding-model-dir"] === undefined
      ? {}
      : { embeddingModelDirectory: parsed.values["embedding-model-dir"] }),
    ...(mode === undefined ? {} : { mode })
  });
  return parsed.values.apply ? applyFriendlySetup(preview) : preview;
}

async function runIntegration(arguments_: readonly string[]): Promise<unknown> {
  const parsed = parseCommon(arguments_);
  const action = parsed.positionals[1];
  const runtimeValue = parsed.values.runtime ?? process.env.MEMSTORE_RUNTIME_ROOT;
  if (runtimeValue === undefined) {
    throw new MemStoreCommandError(
      "configuration_location_required",
      "Provide --runtime, or set MEMSTORE_RUNTIME_ROOT."
    );
  }
  if (action === "rollback-cutover") {
    // Needs only the cutover manifest, so it works even when the ownership manifest is damaged.
    if (parsed.values.backup === undefined) {
      throw new MemStoreCommandError(
        "cutover_manifest_required",
        "integration rollback-cutover requires --backup with the Cutover manifest path."
      );
    }
    const rollback = await rollbackNativeMemoryCutover({
      manifestPath: resolve(parsed.values.backup),
      rolledBackAt: new Date().toISOString()
    });
    // Rolling back means the user wants Shadow; a later setup rerun must not switch Codex over again.
    // The Codex files are already restored, so a setup record that cannot be updated is only reported.
    try {
      const recordedShadow = await recordShadowModeAfterRollback(resolve(runtimeValue));
      return { ...rollback, ...(recordedShadow ? { recordedSetupMode: "shadow" } : {}) };
    } catch (error) {
      return {
        ...rollback,
        setupRecordWarning: `${error instanceof Error ? error.message : "The setup record could not be updated."} Pass --mode shadow when rerunning setup.`
      };
    }
  }
  // An existing installation supplies the values it recorded for anything not given explicitly.
  const recorded = await recordedManagedRequest(resolve(runtimeValue));
  const vaultValue = parsed.values.vault ?? process.env.MEMSTORE_VAULT_ROOT ?? recorded?.vaultRoot;
  if (vaultValue === undefined) {
    throw new MemStoreCommandError(
      "configuration_location_required",
      "Provide --vault and --runtime, or set MEMSTORE_VAULT_ROOT and MEMSTORE_RUNTIME_ROOT."
    );
  }
  const request = managedIntegrationRequest({
    vaultRoot: vaultValue,
    runtimeRoot: runtimeValue,
    recorded,
    explicit: {
      ...(parsed.values.home === undefined ? {} : { homeRoot: parsed.values.home }),
      ...(parsed.values.repo === undefined ? {} : { repositoryRoot: parsed.values.repo }),
      ...(parsed.values.notifier === undefined ? {} : { notifierSource: parsed.values.notifier }),
      ...(parsed.values.node === undefined ? {} : { nodeExecutable: parsed.values.node }),
      ...(parsed.values["luna-codex-home"] === undefined
        ? {}
        : { lunaCodexHome: parsed.values["luna-codex-home"] }),
      ...(parsed.values["codex-executable"] === undefined
        ? {}
        : { codexExecutable: parsed.values["codex-executable"] }),
      ...(parsed.values["embedding-model-dir"] === undefined
        ? {}
        : { embeddingModelDirectory: parsed.values["embedding-model-dir"] })
    },
    installedAt: new Date().toISOString()
  });
  const { homeRoot, runtimeRoot } = request;
  if (action === "prepare-model") {
    return prepareShadowEmbedding({
      destination: request.embeddingModelDirectory ?? join(runtimeRoot, "models", "e5-base-q8"),
      preview: parsed.values.preview
    });
  }
  if (action === "preview" || (action === "install" && parsed.values.preview)) {
    return previewManagedIntegration(request);
  }
  if (action === "install") {
    const preview = await previewManagedIntegration(request);
    return applyManagedIntegration(request, preview);
  }
  if (action === "upgrade") {
    const preview = await previewManagedIntegrationUpgrade(request);
    return parsed.values.preview
      ? preview
      : applyManagedIntegrationUpgrade(request, preview);
  }
  if (action === "repair") {
    return repairManagedIntegration(request, {
      ...(parsed.values.target === undefined
        ? {}
        : { targetLabels: parsed.values.target })
    });
  }
  if (action === "uninstall") {
    if (parsed.values.preview) return previewManagedIntegrationUninstall({ runtimeRoot });
    return uninstallManagedIntegration({
      homeRoot,
      runtimeRoot,
      uninstalledAt: new Date().toISOString()
    }, systemWorkerLaunchAgentControl);
  }
  if (action === "rehearse-cutover") {
    if (parsed.values.preview) {
      return previewResult(["temporary_native_memory_flags", "temporary_memstore_injection_mode", "exact_rollback"], {
        native_data_operation: "none"
      });
    }
    return rehearseNativeMemoryCutover({
      configPath: join(homeRoot, ".codex", "config.toml"),
      hooksPath: join(homeRoot, ".codex", "hooks.json"),
      nativeStorePaths: (parsed.values["native-store"] ?? []).map((path) => resolve(path)),
      rehearsedAt: new Date().toISOString()
    });
  }
  if (action === "cutover") {
    const preview = await previewNativeMemoryCutover({
      configPath: join(homeRoot, ".codex", "config.toml"),
      hooksPath: join(homeRoot, ".codex", "hooks.json"),
      nativeStorePaths: (parsed.values["native-store"] ?? []).map((path) => resolve(path)),
      preparedAt: new Date().toISOString()
    });
    if (parsed.values.preview) return preview;
    if (parsed.values.gate === undefined) {
      throw new MemStoreCommandError(
        "cutover_approval_required",
        "Run integration cutover --preview, obtain explicit Gate 6 approval, and pass its approvalDigest with --gate."
      );
    }
    return applyNativeMemoryCutover({
      runtimeRoot,
      preview,
      approvalDigest: parsed.values.gate,
      appliedAt: new Date().toISOString()
    });
  }
  throw new MemStoreCommandError("unknown_command", "Use integration prepare-model, preview, install, upgrade, repair, uninstall, rehearse-cutover, cutover, or rollback-cutover.");
}

async function readJsonFile(path: string | undefined): Promise<Record<string, unknown>> {
  if (path === undefined) {
    throw new MemStoreCommandError("input_file_required", "This repair command requires --file with a reviewed JSON payload.");
  }
  return z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(resolve(path), "utf8")));
}

function repairString(payload: Record<string, unknown>, key: string): string {
  return z.string().parse(payload[key]);
}

function repairStrings(payload: Record<string, unknown>, key: string): readonly string[] {
  return z.array(z.string()).parse(payload[key]);
}

async function runRepair(arguments_: readonly string[]): Promise<unknown> {
  const parsed = parseCommon(arguments_);
  const action = parsed.positionals[1];
  const identifier = parsed.positionals[2];
  const { runtimeRoot } = roots(parsed.values);
  const now = new Date().toISOString();
  if (identifier === undefined) {
    throw new MemStoreCommandError("repair_id_required", `repair ${action ?? "command"} requires an id.`);
  }
  if (action === "prepare") {
    return prepareRepair({
      runtimeRoot,
      badCaseId: identifier,
      activeModel: parsed.values.model ?? process.env.CODEX_MODEL ?? "unknown",
      programVersion: parsed.values["program-version"] ?? "0.1.0",
      codeRevision: parsed.values["code-revision"] ?? process.env.MEMSTORE_CODE_REVISION ?? "unconfirmed",
      preparedAt: now,
      preview: parsed.values.preview
    });
  }
  if (action === "status") return inspectRepair(runtimeRoot, identifier);
  const payload = await readJsonFile(parsed.values.file);
  if (action === "propose") {
    return recordRepairProposal({
      runtimeRoot,
      repairId: identifier,
      rootCause: repairString(payload, "rootCause"),
      riskClass: z.enum(["A", "B", "C"]).parse(payload.riskClass),
      diagnosis: repairString(payload, "diagnosis"),
      proposedChanges: repairStrings(payload, "proposedChanges"),
      expectedImpact: repairString(payload, "expectedImpact"),
      risks: repairStrings(payload, "risks"),
      rollbackMethod: repairString(payload, "rollbackMethod"),
      verificationPlan: repairStrings(payload, "verificationPlan"),
      recordedAt: now
    });
  }
  if (action === "approve" && parsed.values.gate === "1") {
    return approveRepairGate1({
      runtimeRoot,
      repairId: identifier,
      approvedBy: repairString(payload, "approvedBy"),
      authorizedTargets: repairStrings(payload, "authorizedTargets"),
      approvedAt: now
    });
  }
  if (action === "applied") {
    return recordRepairApplication({
      runtimeRoot,
      repairId: identifier,
      beforeVersion: repairString(payload, "beforeVersion"),
      afterVersion: repairString(payload, "afterVersion"),
      changedTargets: repairStrings(payload, "changedTargets"),
      appliedAt: now
    });
  }
  if (action === "replay") {
    return recordRepairReplay({
      runtimeRoot,
      repairId: identifier,
      originalCasesPassed: z.boolean().parse(payload.originalCasesPassed),
      protectedCasesPassed: z.boolean().parse(payload.protectedCasesPassed),
      aggregateTargetMet: z.boolean().parse(payload.aggregateTargetMet),
      irrelevantRetrievalWorsened: z.boolean().parse(payload.irrelevantRetrievalWorsened),
      criticalRecallDecreased: z.boolean().parse(payload.criticalRecallDecreased),
      boundaryRegression: z.boolean().parse(payload.boundaryRegression),
      labelsOrThresholdsWeakened: z.boolean().parse(payload.labelsOrThresholdsWeakened),
      commands: repairStrings(payload, "commands"),
      replayedAt: now
    });
  }
  if (action === "approve" && parsed.values.gate === "2") {
    return approveRepairGate2({
      runtimeRoot,
      repairId: identifier,
      approvedBy: repairString(payload, "approvedBy"),
      approvedAt: now
    });
  }
  if (action === "observe") {
    return recordSafetyObservation({
      runtimeRoot,
      repairId: identifier,
      opportunityCount: z.number().int().nonnegative().parse(payload.opportunityCount),
      violationCount: z.number().int().nonnegative().parse(payload.violationCount),
      observedAt: z.string().default(now).parse(payload.observedAt)
    });
  }
  throw new MemStoreCommandError("unknown_command", "Unknown repair command or Review gate.");
}

function writeResult(command: string, result: unknown, json: boolean): void {
  if (json) process.stdout.write(`${JSON.stringify(successEnvelope(command, result))}\n`);
  // The digest is a chat message: plain text unless --json.
  else if (command === "dream.digest" || command === "instructions.list" || command === "merges.list" || command === "rules.list") process.stdout.write(`${(result as { text: string }).text}\n`);
  else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function previewResult(wouldChange: readonly string[], extra: Record<string, unknown> = {}) {
  return { state: "preview", dry_run: true, would_change: wouldChange, ...extra };
}

async function configuredWorkerAdapters(
  runtimeRoot: string,
  options: { readonly includeEmbedding?: boolean } = {}
): Promise<{
  readonly adapters?: WorkerAdapters;
  dispose(): Promise<void>;
}> {
  const codexHome = process.env.MEMSTORE_LUNA_CODEX_HOME;
  const notifierExecutable = process.env.MEMSTORE_NOTIFIER_EXECUTABLE;
  const luna = codexHome === undefined
    ? undefined
    : new CodexLunaAdapter({
        codexExecutable: process.env.MEMSTORE_CODEX_EXECUTABLE ?? "codex",
        codexHome: resolve(codexHome),
        isolatedHome: resolve(runtimeRoot, "luna-home"),
        temporaryRoot: resolve(runtimeRoot, "tmp")
      });
  let embedding: Awaited<ReturnType<typeof loadConfiguredEmbeddingAdapter>>;
  try {
    embedding = options.includeEmbedding === false
      ? undefined
      : await loadConfiguredEmbeddingAdapter(runtimeRoot);
  } catch (error) {
    if (!(error instanceof EmbeddingArtifactMismatchError)) throw error;
    throw new MemStoreCommandError("embedding_artifact_mismatch", error.message);
  }
  const dreamModel = (configuration: DreamingConfiguration): DreamModel => new CodexDreamModel({
        codexExecutable: process.env.MEMSTORE_CODEX_EXECUTABLE ?? "codex",
        codexHome: resolveDreamingCodexHome(configuration),
        isolatedHome: resolve(runtimeRoot, "luna-home"),
        temporaryRoot: resolve(runtimeRoot, "tmp"),
        extractEffort: configuration.extract_effort,
        verifyEffort: configuration.verify_effort,
        model: configuration.model,
        judgeModel: configuration.judge_model,
        mergeCheckModel: configuration.merge_check_model
      });
  // With dreaming, per-turn Luna work stays off, but Memories still need compact
  // summaries: Human-authored ones longer than the injection limit are otherwise
  // never injected (ADR-0155). The same Codex home as dreaming runs them.
  let quality: CodexLunaAdapter | undefined;
  if (luna === undefined) {
    const dreaming = await readDreamingConfiguration(runtimeRoot).catch(() => undefined);
    if (dreaming?.enabled === true) {
      quality = new CodexLunaAdapter({
        codexExecutable: process.env.MEMSTORE_CODEX_EXECUTABLE ?? "codex",
        codexHome: resolveDreamingCodexHome(dreaming),
        isolatedHome: resolve(runtimeRoot, "luna-home"),
        temporaryRoot: resolve(runtimeRoot, "tmp")
      });
    }
  }
  const adapters = {
    ...(luna === undefined ? {} : { luna, governance: luna, quality: luna }),
    ...(quality === undefined ? {} : { quality }),
    dreamModel,
    ...(embedding === undefined ? {} : { embedding: embedding.adapter }),
    ...(notifierExecutable === undefined
      ? {}
      : { notifier: new SwiftNotifierAdapter(resolve(notifierExecutable)) })
  };
  return {
    adapters,
    dispose: async () => embedding?.dispose()
  };
}

async function configureWorkerIndexPolicy(location: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
}): Promise<void> {
  const configuration = await loadConfiguration(location);
  if (configuration.mode !== "read_write") return;
  await configureRetrievalIndexCoordinator({
    runtimeRoot: location.runtimeRoot,
    quietPeriodSeconds: configuration.policy.indexQuietPeriodSeconds,
    maximumStalenessSeconds: configuration.policy.indexMaximumStalenessSeconds
  });
}

function reviewAction(
  action: string | undefined,
  identifier: string | undefined,
  values: ReturnType<typeof parseCommon>["values"]
): ReviewAction {
  if (identifier === undefined) {
    throw new MemStoreCommandError("review_id_required", "Review action requires an opaque id.");
  }
  if (action === "dismiss-suggestion") return { kind: "dismiss_suggestion", suggestionId: identifier };
  if (action === "complete-verification") return { kind: "complete_verification", verificationRequestId: identifier };
  if (action === "cancel-verification") return { kind: "cancel_verification", verificationRequestId: identifier };
  if (action === "snooze-reminder") {
    return {
      kind: "snooze_reminder",
      reminderId: identifier,
      ...(values.days === undefined
        ? {}
        : { durationDays: z.coerce.number().int().min(1).max(90).parse(values.days) })
    };
  }
  if (action === "acknowledge-reminder") return { kind: "acknowledge_reminder", reminderId: identifier };
  if (action === "resolve-conflict") {
    const resolution = z.enum(["keep-existing", "adopt-new", "distinguish"]).parse(values.resolution);
    if (resolution === "keep-existing") {
      return { kind: "resolve_human_conflict", conflictId: identifier, resolution: { kind: "keep_existing" } };
    }
    if (resolution === "adopt-new") {
      if (values.replaces === undefined) {
        throw new MemStoreCommandError("replacement_required", "adopt-new requires --replaces.");
      }
      return {
        kind: "resolve_human_conflict",
        conflictId: identifier,
        resolution: { kind: "adopt_new", replacesMemoryId: values.replaces }
      };
    }
    if (values.summary === undefined) {
      throw new MemStoreCommandError("applicability_required", "distinguish requires --summary.");
    }
    const conditions = values.conditions === undefined
      ? []
      : z.array(z.string()).parse(JSON.parse(values.conditions));
    return {
      kind: "resolve_human_conflict",
      conflictId: identifier,
      resolution: { kind: "distinguish", applicabilitySummary: values.summary, conditions }
    };
  }
  throw new MemStoreCommandError("unknown_command", "Unknown typed Review action.");
}

async function runOperations(arguments_: readonly string[]): Promise<{ command: string; result: unknown; json: boolean }> {
  const command = arguments_[0];
  const parsed = parseCommon(arguments_);
  const location = roots(parsed.values);
  const now = new Date().toISOString();
  if (command === "archive" || command === "restore") {
    if (parsed.values.preview && parsed.values.apply) {
      throw new MemStoreCommandError(
        "memory_lifecycle_mode_conflict",
        "Use either --preview or --apply, not both. Lifecycle changes preview by default."
      );
    }
    const memory = parsed.positionals[1];
    if (memory === undefined) {
      throw new MemStoreCommandError(
        "memory_id_required",
        `${command} requires a portable M:<number> reference or Canonical Memory identity.`
      );
    }
    const request = {
      ...location,
      memory,
      action: command === "archive" ? "archive" as const : "restore" as const,
      changedAt: now,
      ...(parsed.values.reason === undefined ? {} : { reason: parsed.values.reason })
    };
    return {
      command: `memory.${command}`,
      result: parsed.values.apply
        ? await applyMemoryLifecycleChange(request)
        : await previewMemoryLifecycleChange(request),
      json: parsed.values.json
    };
  }
  if (command === "rescope") {
    // Moves a Memory to another scope on the user's request (ADR-0186); previews by default.
    if (parsed.values.preview && parsed.values.apply) {
      throw new MemStoreCommandError("memory_scope_mode_conflict", "Use either --preview or --apply, not both. rescope previews by default.");
    }
    const memory = parsed.positionals[1];
    if (memory === undefined || (parsed.values.scope !== "global" && parsed.values.scope !== "project")) {
      throw new MemStoreCommandError("invalid_arguments", "rescope requires M:<number> and --scope global|project.");
    }
    const target = parsed.values.scope === "project" && parsed.values["project-id"] !== undefined
      ? { kind: "project" as const, projectId: parsed.values["project-id"] }
      : await resolveRememberScope({ scope: parsed.values.scope, path: resolve(parsed.values.path ?? process.cwd()), runtimeRoot: location.runtimeRoot });
    const request = {
      ...location, memory, scope: target, changedAt: now,
      ...(parsed.values.reason === undefined ? {} : { reason: parsed.values.reason }),
      ...(parsed.values["confirm-sensitive"] === undefined ? {} : { reviewedSensitiveValue: parsed.values["confirm-sensitive"] })
    };
    return {
      command: "memory.rescope",
      result: parsed.values.apply ? await applyMemoryScopeChange(request) : await previewMemoryScopeChange(request),
      json: parsed.values.json
    };
  }
  if (command === "recategorize") {
    // Files Memory under one of the five knowledge categories on the user's request (ADR-0197); previews by default.
    if (parsed.values.preview && parsed.values.apply) {
      throw new MemStoreCommandError("memory_category_mode_conflict", "Use either --preview or --apply, not both. recategorize previews by default.");
    }
    if (parsed.values.classify) {
      const configured = await configuredWorkerAdapters(location.runtimeRoot, { includeEmbedding: false });
      try {
        const factory = configured.adapters?.dreamModel;
        if (factory === undefined) throw new MemStoreCommandError("dream_model_unavailable", "Dreaming model is unavailable.");
        const model = factory(await readDreamingConfiguration(location.runtimeRoot));
        const categorize = model.categorize?.bind(model);
        if (categorize === undefined) throw new MemStoreCommandError("dream_model_unavailable", "The dreaming model cannot judge categories.");
        const limit = parsed.values.limit === undefined ? undefined : z.coerce.number().int().positive().parse(parsed.values.limit);
        const plan = await classifyMemoryCategories({
          ...location, categorizer: { categorize }, includeHuman: parsed.values["include-human"], createdAt: now,
          ...(limit === undefined ? {} : { limit }),
          onBatch: (done, total) => process.stderr.write(`classified ${String(done)}/${String(total)}\n`)
        });
        const output = resolve(parsed.values.output ?? join(location.runtimeRoot, "state", `category-plan-${now.replaceAll(":", "").slice(0, 15)}.json`));
        await writeFile(output, `${JSON.stringify(plan, null, 1)}\n`, { mode: 0o600 });
        const changes = plan.entries.filter((entry) => entry.from !== entry.to || entry.safety).length;
        const distribution: Record<string, number> = {};
        for (const entry of plan.entries) distribution[entry.to] = (distribution[entry.to] ?? 0) + 1;
        return {
          command: "memory.recategorize.classify",
          result: { dry_run: true, plan: output, memories: plan.entries.length, changes, unanswered: plan.unanswered.length, distribution,
            next: `memstore recategorize --plan ${output} --apply` },
          json: parsed.values.json
        };
      } finally {
        await configured.dispose();
      }
    }
    if (parsed.values.plan !== undefined) {
      const plan = categoryPlanSchema.parse(JSON.parse(await readFile(resolve(parsed.values.plan), "utf8")));
      const result = await applyCategoryPlan({ ...location, plan, apply: parsed.values.apply, changedAt: now });
      return {
        command: "memory.recategorize.plan",
        result: { ...result, outcomes: result.outcomes.filter((outcome) => outcome.state !== "unchanged" && outcome.state !== "would_change") },
        json: parsed.values.json
      };
    }
    const memory = parsed.positionals[1];
    if (memory === undefined || parsed.values.category === undefined) {
      throw new MemStoreCommandError("invalid_arguments", "recategorize requires M:<number> and --category, --classify, or --plan FILE.");
    }
    const safety = safetyFlag(parsed.values.safety);
    const request = {
      ...location, memory, category: knowledgeCategory(parsed.values.category), changedAt: now,
      ...(safety === undefined ? {} : { safety }),
      ...(parsed.values["confirm-sensitive"] === undefined ? {} : { reviewedSensitiveValue: parsed.values["confirm-sensitive"] })
    };
    return {
      command: "memory.recategorize",
      result: parsed.values.apply ? await applyMemoryCategoryChange(request) : await previewMemoryCategoryChange(request),
      json: parsed.values.json
    };
  }
  if (command === "purge-memory") {
    if (parsed.values.preview && parsed.values.apply) {
      throw new MemStoreCommandError(
        "memory_purge_mode_conflict",
        "Use either --preview or --apply, not both. purge-memory previews by default."
      );
    }
    const memory = parsed.positionals[1];
    if (memory === undefined) {
      throw new MemStoreCommandError(
        "memory_id_required",
        "purge-memory requires a portable M:<number> reference or Canonical Memory identity."
      );
    }
    if (parsed.values.backup === undefined) {
      throw new MemStoreCommandError(
        "purge_backup_required",
        "purge-memory requires --backup pointing to a verified Vault backup."
      );
    }
    const request = {
      ...location,
      backupRoot: resolve(parsed.values.backup),
      memory,
      purgedAt: now
    };
    if (!parsed.values.apply) {
      return {
        command: "memory.purge",
        result: await previewSingleMemoryPurge(request),
        json: parsed.values.json
      };
    }
    if (parsed.values.gate === undefined) {
      throw new MemStoreCommandError(
        "purge_approval_required",
        "Preview purge-memory first, then pass its approvalDigest with --gate and --apply."
      );
    }
    return {
      command: "memory.purge",
      result: await applySingleMemoryPurge({
        ...request,
        approvalDigest: parsed.values.gate
      }),
      json: parsed.values.json
    };
  }
  if (command === "shadow") {
    const action = parsed.positionals[1];
    if (action === "status") {
      return {
        command: "shadow.status",
        result: await inspectOfficialShadowWindow({
          runtimeRoot: location.runtimeRoot,
          repositoryRoot: resolve(parsed.values.repo ?? process.cwd()),
          homeRoot: resolve(parsed.values.home ?? homedir()),
          now
        }),
        json: parsed.values.json
      };
    }
    if (action === "report") {
      return {
        command: "shadow.report",
        result: await inspectOfficialShadowWindow({
          runtimeRoot: location.runtimeRoot,
          repositoryRoot: resolve(parsed.values.repo ?? process.cwd()),
          homeRoot: resolve(parsed.values.home ?? homedir()),
          now,
          includeReadinessReport: true
        }),
        json: parsed.values.json
      };
    }
    if (action === "verify") {
      const input = parseKnowledgeVerificationInput(await readJsonFile(parsed.values.file));
      return {
        command: "shadow.verify",
        result: await recordKnowledgeVerificationRun({
          runtimeRoot: location.runtimeRoot,
          ...input,
          createdAt: now,
          preview: parsed.values.preview
        }),
        json: parsed.values.json
      };
    }
    if (action === "verification") {
      const runId = parsed.positionals[2];
      if (runId === undefined) {
        throw new MemStoreCommandError(
          "verification_run_required",
          "shadow verification requires a Verification Run identity."
        );
      }
      return {
        command: "shadow.verification",
        result: await inspectKnowledgeVerificationRun({
          runtimeRoot: location.runtimeRoot,
          runId
        }),
        json: parsed.values.json
      };
    }
    if (action === "start") {
      if (parsed.values["probe-event"] === undefined) {
        throw new MemStoreCommandError(
          "shadow_probe_required",
          "shadow start requires --probe-event from a trusted Hook and completed Worker evaluation."
        );
      }
      return {
        command: "shadow.start",
        result: await startOfficialShadowWindow({
          runtimeRoot: location.runtimeRoot,
          repositoryRoot: resolve(parsed.values.repo ?? process.cwd()),
          homeRoot: resolve(parsed.values.home ?? homedir()),
          probeEventId: parsed.values["probe-event"],
          startedAt: now,
          preview: parsed.values.preview
        }),
        json: parsed.values.json
      };
    }
    throw new MemStoreCommandError(
      "unknown_command",
      "Use shadow start, shadow status, shadow report, shadow verify, or shadow verification."
    );
  }
  if (command === "purge") {
    const action = parsed.positionals[1];
    if (parsed.values.backup === undefined) {
      throw new MemStoreCommandError(
        "purge_backup_required",
        "purge preview/run requires --backup pointing to a verified Vault backup."
      );
    }
    const limits = {
      ...(parsed.values.bodies === undefined
        ? {}
        : { bodies: z.coerce.number().int().positive().parse(parsed.values.bodies) }),
      ...(parsed.values.bytes === undefined
        ? {}
        : { bytes: z.coerce.number().int().positive().parse(parsed.values.bytes) }),
      ...(parsed.values["duration-ms"] === undefined
        ? {}
        : {
            destructiveMilliseconds: z.coerce.number().int().positive()
              .parse(parsed.values["duration-ms"])
          })
    };
    const purgeRequest = {
      ...location,
      backupRoot: resolve(parsed.values.backup),
      now,
      archiveRetentionMonths: await loadArchiveRetentionMonths(location),
      limits
    };
    if (action === "preview" || (action === "run" && parsed.values.preview)) {
      return {
        command: "purge.preview",
        result: await previewArchivePurge(purgeRequest),
        json: parsed.values.json
      };
    }
    if (action === "run") {
      return {
        command: "purge.run",
        result: await runArchivePurgeBatch(purgeRequest),
        json: parsed.values.json
      };
    }
    throw new MemStoreCommandError("unknown_command", "Use purge preview or purge run.");
  }
  if (command === "doctor") {
    return {
      command: "doctor",
      result: await inspectDoctor({ ...location, deep: parsed.values.deep }),
      json: parsed.values.json
    };
  }
  if (command === "quality" && parsed.positionals[1] === "audit") {
    const limit = optionalPositiveInteger(parsed.values.limit);
    return {
      command: "quality.audit",
      result: await auditMemoryQuality({
        ...location,
        ...(parsed.values.cursor === undefined ? {} : { cursor: parsed.values.cursor }),
        ...(limit === undefined ? {} : { limit })
      }),
      json: parsed.values.json
    };
  }
  if (command === "quality" && parsed.positionals[1] === "repair-representations") {
    const limit = optionalPositiveInteger(parsed.values.limit);
    return {
      command: "quality.repair-representations",
      result: await repairExactCompactRepresentations({
        ...location,
        repairedAt: now,
        preview: parsed.values.preview,
        ...(parsed.values.cursor === undefined ? {} : { cursor: parsed.values.cursor }),
        ...(limit === undefined ? {} : { limit })
      }),
      json: parsed.values.json
    };
  }
  if (command === "quality" && parsed.positionals[1] === "archive-operational") {
    const limit = optionalPositiveInteger(parsed.values.limit);
    return {
      command: "quality.archive-operational",
      result: await archiveOperationalMemories({
        ...location,
        archivedAt: now,
        preview: parsed.values.preview,
        ...(parsed.values.cursor === undefined ? {} : { cursor: parsed.values.cursor }),
        ...(limit === undefined ? {} : { limit })
      }),
      json: parsed.values.json
    };
  }
  if (command === "quality" && parsed.positionals[1] === "compact-backfill") {
    const limit = optionalPositiveInteger(parsed.values.limit);
    return {
      command: "quality.compact-backfill",
      result: await enqueueCompactBackfill({
        ...location,
        requestedAt: now,
        preview: parsed.values.preview,
        ...(parsed.values.cursor === undefined ? {} : { cursor: parsed.values.cursor }),
        ...(limit === undefined ? {} : { limit })
      }),
      json: parsed.values.json
    };
  }
  if (command === "quality" && parsed.positionals[1] === "status") {
    return {
      command: "quality.status",
      result: await inspectMemoryQualityPipeline({ runtimeRoot: location.runtimeRoot }),
      json: parsed.values.json
    };
  }
  if (command === "quality" && parsed.positionals[1] === "retry") {
    return {
      command: "quality.retry",
      result: await retryRepairableMemoryQuality({
        runtimeRoot: location.runtimeRoot,
        retriedAt: now,
        preview: parsed.values.preview
      }),
      json: parsed.values.json
    };
  }
  if (command === "quality" && parsed.positionals[1] === "start") {
    return {
      command: "quality.start",
      result: await scheduleCompactQuality({
        runtimeRoot: location.runtimeRoot,
        requestedAt: now,
        preview: parsed.values.preview
      }),
      json: parsed.values.json
    };
  }
  if (command === "quality" && parsed.positionals[1] === "duplicate-discovery") {
    const limit = optionalPositiveInteger(parsed.values.limit);
    return {
      command: "quality.duplicate-discovery",
      result: await discoverDuplicateClusters({
        runtimeRoot: location.runtimeRoot,
        requestedAt: now,
        preview: parsed.values.preview,
        ...(parsed.values.cursor === undefined ? {} : { cursor: parsed.values.cursor }),
        ...(limit === undefined ? {} : { limit })
      }),
      json: parsed.values.json
    };
  }
  if (command === "quality" && parsed.positionals[1] === "duplicate-status") {
    return {
      command: "quality.duplicate-status",
      result: await inspectDuplicateClusters({ runtimeRoot: location.runtimeRoot }),
      json: parsed.values.json
    };
  }
  if (command === "category" && parsed.positionals[1] === "migrate") {
    return {
      command: "category.migrate",
      result: await migrateMemoryCategories({
        ...location,
        preview: parsed.values.preview,
        migratedAt: now
      }),
      json: parsed.values.json
    };
  }
  if (command === "vault" && parsed.positionals[1] === "validate") {
    return {
      command: "vault.validate",
      result: await validatePortableVault(location),
      json: parsed.values.json
    };
  }
  if (command === "operation" && parsed.positionals[1] === "retry") {
    const operationId = parsed.positionals[2];
    if (operationId === undefined) throw new MemStoreCommandError("operation_id_required", "operation retry requires an id.");
    return {
      command: "operation.retry",
      result: await retryOperation({
        runtimeRoot: location.runtimeRoot,
        operationId,
        requestedAt: now,
        preview: parsed.values.preview
      }),
      json: parsed.values.json
    };
  }
  // The user's own rules dreaming found, accepted as Human-authored Memory or dismissed (ADR-0191).
  if (command === "rules") {
    const action = parsed.positionals[1];
    if (action === "accept" || action === "dismiss") {
      const id = parsed.positionals[2];
      if (id === undefined) throw new MemStoreCommandError("suggestion_id_required", `rules ${action} requires the suggestion id shown by \`memstore rules\`.`);
      return action === "accept"
        ? { command: "rules.accept", json: parsed.values.json, result: await acceptRule({ ...location, id, now, preview: parsed.values.preview,
            ...(parsed.values.text === undefined ? {} : { text: parsed.values.text }),
            ...(parsed.values.scope === undefined ? {} : { scope: scope(parsed.values.scope) }) }) }
        : { command: "rules.dismiss", json: parsed.values.json, result: await dismissRule({ runtimeRoot: location.runtimeRoot, id, now }) };
    }
    if (action !== undefined && action !== "all") {
      throw new MemStoreCommandError("unknown_command", "Use `memstore rules [all]`, `memstore rules accept <id> [--text TEXT] [--scope project|global]` or `memstore rules dismiss <id>`.");
    }
    return { command: "rules.list", json: parsed.values.json, result: await listRules({ runtimeRoot: location.runtimeRoot, includeClosed: action === "all" }) };
  }
  // Global rules suggested for the user-wide instruction files (ADR-0181).
  if (command === "instructions") {
    if (parsed.positionals[1] === "dismiss") {
      const reference = /^M:(\d+)$/u.exec(parsed.positionals[2] ?? "")?.[1];
      if (reference === undefined) throw new MemStoreCommandError("memory_id_required", "instructions dismiss requires M:<number>.");
      return { command: "instructions.dismiss",
        result: await dismissInstructionSuggestion({ runtimeRoot: location.runtimeRoot, memoryRef: Number(reference), now }), json: parsed.values.json };
    }
    if (parsed.positionals[1] !== undefined) throw new MemStoreCommandError("unknown_command", "Use `memstore instructions [--refresh]` or `memstore instructions dismiss M:<id>`.");
    const configuration = await readDreamingConfiguration(location.runtimeRoot);
    let outcome: string | undefined;
    if (parsed.values.refresh) {
      const configured = await configuredWorkerAdapters(location.runtimeRoot, { includeEmbedding: false });
      try {
        const factory = configured.adapters?.dreamModel;
        if (factory === undefined) throw new MemStoreCommandError("dream_model_unavailable", "Dreaming model is unavailable.");
        outcome = (await refreshInstructionSuggestions({ runtimeRoot: location.runtimeRoot, vaultRoot: location.vaultRoot,
          files: configuration.host_instruction_files, model: factory(configuration), now, force: true })).outcome;
      } finally {
        await configured.dispose();
      }
    }
    const state = await readInstructionSuggestions(location.runtimeRoot);
    const text = state.suggestions.length === 0
      ? `没有待处理的建议${state.judgedAt === undefined ? "（还没判断过；用 --refresh 立即判断）" : `（上次判断 ${state.judgedAt}）`}。`
      : ["**建议写进全局指令文件**", ...instructionSuggestionLines(state.suggestions),
        "", "写入后下次判断会自动消失；不需要的：`memstore instructions dismiss M:<id>`"].join("\n");
    return { command: "instructions.list", json: parsed.values.json,
      result: { judged_at: state.judgedAt ?? null, ...(outcome === undefined ? {} : { outcome }),
        ...(state.failedAt === undefined ? {} : { failed_at: state.failedAt, failure: state.failure ?? "" }),
        suggestions: state.suggestions, text } };
  }
  // Drafts of merging one topic's fragments into one Memory (ADR-0200).
  if (command === "merges") {
    const action = parsed.positionals[1];
    if (action === "accept" || action === "dismiss" || action === "undo") {
      const id = parsed.positionals[2];
      if (id === undefined) throw new MemStoreCommandError("suggestion_id_required", `merges ${action} requires the suggestion id shown by \`memstore merges\`.`);
      if (action === "undo") {
        return { command: "merges.undo", json: parsed.values.json,
          result: await undoMergeSuggestion({ ...location, id, now, preview: parsed.values.preview }) };
      }
      return action === "accept"
        ? { command: "merges.accept", json: parsed.values.json,
            result: await acceptMergeSuggestion({ ...location, id, now, preview: parsed.values.preview }) }
        : { command: "merges.dismiss", json: parsed.values.json, result: await dismissMergeSuggestion({ runtimeRoot: location.runtimeRoot, id, now }) };
    }
    if (action !== undefined) {
      throw new MemStoreCommandError("unknown_command",
        "Use `memstore merges [--refresh]`, `memstore merges accept <id> [--preview]`, `memstore merges dismiss <id>` or `memstore merges undo <id> [--preview]`.");
    }
    let outcome: string | undefined;
    let checked: string | undefined;
    let autoMerged: Awaited<ReturnType<typeof autoAcceptMergeSuggestions>> | undefined;
    if (parsed.values.refresh) {
      const configuration = await readDreamingConfiguration(location.runtimeRoot);
      const configured = await configuredWorkerAdapters(location.runtimeRoot, { includeEmbedding: false });
      try {
        const factory = configured.adapters?.dreamModel;
        if (factory === undefined) throw new MemStoreCommandError("dream_model_unavailable", "Dreaming model is unavailable.");
        const model = factory(configuration);
        outcome = (await refreshMergeSuggestions({ ...location, model, now, force: true })).outcome;
        // The same pipeline as the nightly run (ADR-0201): check, revise once, merge what passed.
        if (configuration.merge_auto) {
          checked = (await checkMergeSuggestions({ ...location, model, now, force: true })).outcome;
          autoMerged = await autoAcceptMergeSuggestions({ ...location, now });
        }
      } finally {
        await configured.dispose();
      }
    }
    const state = await readMergeSuggestions(location.runtimeRoot);
    const autoLines = autoMerged === undefined || autoMerged.merged.length === 0 ? [] : ["**自动合并**", ...autoMerged.merged.map((merge) =>
      `- ${merge.suggestion} 「${merge.title}」${merge.members.join("、")} → ${merge.merged?.memoryRef ?? ""}（撤销：\`memstore merges undo ${merge.suggestion}\`）`), ""];
    const text = autoLines.join("\n") + (state.suggestions.length === 0
      ? `没有待处理的合并建议${state.cycleCompletedAt === undefined ? "（还没起草过；用 --refresh 立即起草）" : `（上次整理 ${state.cycleCompletedAt}）`}。`
      : ["**合并建议**", ...mergeSuggestionLines(state.suggestions),
        "", "看草稿：`memstore merges accept <id> --preview`；合并：`memstore merges accept <id>`；不合并：`memstore merges dismiss <id>`"].join("\n"));
    return { command: "merges.list", json: parsed.values.json,
      result: { cycle_completed_at: state.cycleCompletedAt ?? null, ...(outcome === undefined ? {} : { outcome }),
        ...(checked === undefined ? {} : { checked }), ...(autoMerged === undefined ? {} : { auto_merged: autoMerged.merged, held: autoMerged.held }),
        ...(state.failedAt === undefined ? {} : { failed_at: state.failedAt, failure: state.failure ?? "" }),
        suggestions: state.suggestions, text } };
  }
  if (command === "dream" && parsed.positionals[1] === "digest") {
    const configuration = await readDreamingConfiguration(location.runtimeRoot);
    const since = parsed.values.since ?? new Date(Date.parse(now) - 24 * 3_600_000).toISOString();
    return { command: "dream.digest", result: await dreamDigest({ ...location, since, now, timeZone: configuration.timezone }), json: parsed.values.json };
  }
  if (command === "dream" && parsed.positionals[1] === "status") {
    return { command: "dream.status", result: { runs: await inspectDreams(location.runtimeRoot) }, json: parsed.values.json };
  }
  if (command === "dream" && parsed.positionals[1] === "report") {
    const runId = parsed.positionals[2];
    if (parsed.values.preview) {
      return { command: "dream.report", result: previewResult(["vault_dreams_report"], runId === undefined ? {} : { run_id: runId }), json: parsed.values.json };
    }
    const configuration = await readDreamingConfiguration(location.runtimeRoot);
    return {
      command: "dream.report",
      result: await renderDreamReports({
        runtimeRoot: location.runtimeRoot, vaultRoot: location.vaultRoot, now, timeZone: configuration.timezone, ...(runId === undefined ? {} : { runId })
      }),
      json: parsed.values.json
    };
  }
  if (command === "dream" && parsed.positionals[1] === "apply") {
    const runId = parsed.positionals[2];
    const from = parsed.values.from;
    if (runId === undefined && from === undefined) {
      throw new MemStoreCommandError("invalid_arguments", "dream apply requires a RUN_ID or --from YYYY-MM-DD.");
    }
    const configured = await configuredWorkerAdapters(location.runtimeRoot, { includeEmbedding: false });
    try {
      const factory = configured.adapters?.dreamModel;
      if (factory === undefined) throw new MemStoreCommandError("dream_model_unavailable", "Dreaming model is unavailable.");
      const configuration = await readDreamingConfiguration(location.runtimeRoot);
      const result = await applyCompletedRuns({
        runtimeRoot: location.runtimeRoot, vaultRoot: location.vaultRoot, now, model: factory(configuration), preview: parsed.values.preview,
        timeZone: configuration.timezone, instructionFiles: configuration.host_instruction_files,
        ...(from === undefined ? {} : { from: new Date(`${from}T00:00:00+08:00`).toISOString() }), ...(runId === undefined ? {} : { runId })
      });
      const note = await writeApplyNote({ runtimeRoot: location.runtimeRoot, vaultRoot: location.vaultRoot, now, timeZone: configuration.timezone, preview: parsed.values.preview, outcomes: result.outcomes });
      if (!parsed.values.preview) await renderDreamReports({ runtimeRoot: location.runtimeRoot, vaultRoot: location.vaultRoot, now, timeZone: configuration.timezone });
      const counts: Record<string, number> = {};
      for (const outcome of result.outcomes) counts[outcome.state] = (counts[outcome.state] ?? 0) + 1;
      return { command: "dream.apply", result: { dry_run: parsed.values.preview, items: result.outcomes.length, outcomes: counts, tokens: result.tokens, note }, json: parsed.values.json };
    } finally {
      await configured.dispose();
    }
  }
  if (command === "dream" && parsed.positionals[1] === "rollback") {
    const runId = parsed.positionals[2];
    return {
      command: "dream.rollback",
      result: { dry_run: !parsed.values.apply, ...await rollbackDreamMemories({
        runtimeRoot: location.runtimeRoot, vaultRoot: location.vaultRoot, now, apply: parsed.values.apply, ...(runId === undefined ? {} : { runId })
      }) },
      json: parsed.values.json
    };
  }
  if (command === "dream" && parsed.positionals[1] === "run") {
    const projectId = parsed.values["project-id"];
    if (projectId === undefined) throw new MemStoreCommandError("invalid_arguments", "dream run requires --project-id.");
    if (parsed.values.preview) {
      return { command: "dream.run", result: previewResult(["dream_run", "vault_dreams_report"], { project_id: projectId }), json: parsed.values.json };
    }
    const configured = await configuredWorkerAdapters(location.runtimeRoot, { includeEmbedding: false });
    try {
      const factory = configured.adapters?.dreamModel;
      if (factory === undefined) throw new MemStoreCommandError("dream_model_unavailable", "Dreaming model is unavailable.");
      const configuration = await readDreamingConfiguration(location.runtimeRoot);
      const runId = await startDreamRun({ runtimeRoot: location.runtimeRoot, projectId, now, mode: configuration.mode });
      const steps: string[] = [];
      for (let iteration = 0; iteration < 2_000; iteration += 1) {
        const step = await runNextDreamStep({
          runtimeRoot: location.runtimeRoot, vaultRoot: location.vaultRoot, now: new Date().toISOString(),
          configuration: { ...configuration, enabled: true }, model: factory(configuration)
        });
        if (step.state === "idle") break;
        steps.push(`${step.stage ?? "?"}:${step.state}:${step.detail ?? ""}`);
        if (!parsed.values.json) process.stderr.write(`${steps.at(-1) ?? ""}\n`);
        if (step.state === "failed" && step.runId === runId) break;
      }
      return { command: "dream.run", result: { run_id: runId, steps, runs: await inspectDreams(location.runtimeRoot, 1) }, json: parsed.values.json };
    } finally {
      await configured.dispose();
    }
  }
  if (command === "worker" && parsed.positionals[1] === "once") {
    if (!parsed.values.preview) {
      const database = await openRuntimeDatabase(location.runtimeRoot, {
        applyPendingMigrations: true
      });
      database.close();
      await configureWorkerIndexPolicy(location);
    }
    const configured = await configuredWorkerAdapters(location.runtimeRoot);
    try {
      return {
        command: "worker.once",
        result: parsed.values.preview
          ? previewResult(["worker_queues"])
          : await runWorkerOnce({
              ...location,
              workerId: `cli-${String(process.pid)}`,
              now,
              workerStartedAt: now,
              ...(configured.adapters === undefined ? {} : { adapters: configured.adapters })
            }),
        json: parsed.values.json
      };
    } finally {
      await configured.dispose();
    }
  }
  if (command === "worker" && parsed.positionals[1] === "run") {
    if (parsed.values.preview) {
      return {
        command: "worker.run",
        result: previewResult(["worker_queues"], { continuous: true }),
        json: parsed.values.json
      };
    }
    const controller = new AbortController();
    process.once("SIGINT", () => {
      controller.abort();
    });
    process.once("SIGTERM", () => {
      controller.abort();
    });
    const database = await openRuntimeDatabase(location.runtimeRoot, {
      applyPendingMigrations: true
    });
    database.close();
    await configureWorkerIndexPolicy(location);
    const configured = await configuredWorkerAdapters(location.runtimeRoot, {
      includeEmbedding: false
    });
    const embeddingDirectory = resolve(
      process.env.MEMSTORE_EMBEDDING_MODEL_DIR ??
        join(location.runtimeRoot, "models", "e5-base-q8")
    );
    const embeddingAvailable = await access(embeddingDirectory)
      .then(() => true)
      .catch(() => false);
    const foreground = embeddingAvailable
      ? await startForegroundRuntime(location)
      : undefined;
    const continuousAdapters: WorkerAdapters | undefined =
      configured.adapters === undefined && foreground === undefined
        ? undefined
        : {
            ...configured.adapters,
            ...(foreground === undefined
              ? {}
              : {
                  embedding: foreground.embedding,
                  foregroundPressure: () => foreground.hasRecentPressure(),
                  publishRetrievalSnapshot: (snapshot) => foreground.publishSnapshot(snapshot)
                })
          };
    try {
      return {
        command: "worker.run",
        result: await runWorker({
          ...location,
          workerId: `cli-${String(process.pid)}`,
          startedAt: now,
          intervalMilliseconds: parsed.values.interval === undefined
            ? 1_000
            : z.coerce.number().int().min(100).max(60_000).parse(parsed.values.interval),
          signal: controller.signal,
          ...(continuousAdapters === undefined ? {} : { adapters: continuousAdapters })
        }),
        json: parsed.values.json
      };
    } finally {
      await foreground?.close();
      await configured.dispose();
    }
  }
  if (command === "review" && parsed.positionals[1] === "generate") {
    return {
      command: "review.generate",
      result: parsed.values.preview
        ? previewResult(["review_inbox"])
        : await generateReviewInbox({ ...location, generatedAt: now }),
      json: parsed.values.json
    };
  }
  if (command === "review" && parsed.positionals[1] === "reminder") {
    const action = parsed.positionals[2];
    if (action === "prepare") {
      if (parsed.values["digest-key"] === undefined || parsed.values.due === undefined) {
        throw new MemStoreCommandError("reminder_schedule_required", "Reminder prepare requires --digest-key and --due.");
      }
      return {
        command: "review.reminder.prepare",
        result: parsed.values.preview
          ? previewResult(["reminder_obligation"])
          : await prepareReviewReminder({
              ...location,
              digestKey: parsed.values["digest-key"],
              dueAt: parsed.values.due,
              createdAt: now
            }),
        json: parsed.values.json
      };
    }
    if (action === "dispatch") {
      if (parsed.values.executable === undefined) {
        throw new MemStoreCommandError("notifier_required", "Reminder dispatch requires --executable.");
      }
      return {
        command: "review.reminder.dispatch",
        result: parsed.values.preview
          ? previewResult(["notification_attempt"])
          : await dispatchNextReminder({
              runtimeRoot: location.runtimeRoot,
              now,
              notifier: new SwiftNotifierAdapter(resolve(parsed.values.executable))
            }),
        json: parsed.values.json
      };
    }
  }
  if (command === "review") {
    const action = reviewAction(parsed.positionals[1], parsed.positionals[2], parsed.values);
    return {
      command: `review.${parsed.positionals[1] ?? "action"}`,
      result: parsed.values.preview
        ? previewResult(["review_state"], { action: action.kind })
        : await applyReviewAction({ ...location, action, appliedAt: now }),
      json: parsed.values.json
    };
  }
  if (command === "runtime" && parsed.positionals[1] === "compact") {
    return {
      command: "runtime.compact",
      result: await compactRuntimeDatabase({ runtimeRoot: location.runtimeRoot, apply: !parsed.values.preview }),
      json: parsed.values.json
    };
  }
  if (command === "runtime" && parsed.positionals[1] === "backup") {
    if (parsed.values.output === undefined) {
      throw new MemStoreCommandError("backup_destination_required", "runtime backup requires --output.");
    }
    const destinationPath = resolve(parsed.values.output);
    return {
      command: "runtime.backup",
      result: parsed.values.preview
        ? previewResult(["runtime_backup"], { destination_path: destinationPath })
        : await createRuntimeBackup({
            runtimeRoot: location.runtimeRoot,
            destinationPath,
            createdAt: now
          }),
      json: parsed.values.json
    };
  }
  if (command === "portability") {
    const action = parsed.positionals[1];
    if (action === "readiness") {
      return { command: "portability.readiness", result: await inspectMigrationReadiness(location), json: parsed.values.json };
    }
    if (action === "pause") {
      return {
        command: "portability.pause",
        result: parsed.values.preview
          ? previewResult(["capture_pause", "worker_pause"])
          : await pauseForMigration({ runtimeRoot: location.runtimeRoot, pausedAt: now }),
        json: parsed.values.json
      };
    }
    if (action === "resume") {
      return {
        command: "portability.resume",
        result: parsed.values.preview
          ? previewResult(["capture_resume", "worker_resume"])
          : await resumeAfterMigration({ runtimeRoot: location.runtimeRoot, resumedAt: now }),
        json: parsed.values.json
      };
    }
    throw new MemStoreCommandError(
      "embedding_adapter_required",
      "Destination rebuild and retrieval verification require a configured embedding adapter."
    );
  }
  throw new MemStoreCommandError("unknown_command", "Unknown MemStore command.");
}

async function runProject(arguments_: readonly string[]): Promise<unknown> {
  const parsed = parseCommon(arguments_);
  const action = parsed.positionals[1];
  const { runtimeRoot } = roots(parsed.values);
  const path = resolve(parsed.values.path ?? process.cwd());
  if (action === "route-session") {
    const sessionId = z.string().min(1).parse(parsed.values["session-id"]);
    const projectId = z.string().min(1).parse(parsed.values["project-id"]);
    if (parsed.values.preview) {
      return { dry_run: true, sessionId, projectId,
        previous: await readSessionProjectRoute(runtimeRoot, sessionId) ?? null };
    }
    return setSessionProjectRoute({ runtimeRoot, sessionId, projectId });
  }
  if (action === "migrate-session") {
    const { vaultRoot } = roots(parsed.values);
    return migrateSessionProject({
      runtimeRoot, vaultRoot,
      sessionId: z.string().min(1).parse(parsed.values["session-id"]),
      sourceProjectId: z.string().min(1).parse(parsed.values.from),
      targetProjectId: z.string().min(1).parse(parsed.values["project-id"]),
      preview: parsed.values.preview
    });
  }
  if (action === "status") return projectStatus({ runtimeRoot, path });
  if (action === "list") return { projects: await projectList(runtimeRoot) };
  if (action === "collisions") return { collisions: await projectCollisions(runtimeRoot) };
  if (action === "link") {
    if (parsed.values.to === undefined) throw new MemStoreCommandError("link_target_required", "project link requires --to.");
    return projectLink({ runtimeRoot, path, target: parsed.values.to, preview: parsed.values.preview });
  }
  if (action === "unlink") {
    return projectUnlink({
      runtimeRoot,
      path,
      preview: parsed.values.preview,
      now: new Date().toISOString()
    });
  }
  if (action === "register") {
    return projectRegister({
      runtimeRoot,
      path,
      ...(parsed.values.name === undefined ? {} : { name: parsed.values.name }),
      preview: parsed.values.preview
    });
  }
  if (action === "relink-root") {
    if (parsed.values.from === undefined || parsed.values.to === undefined) {
      throw new MemStoreCommandError("root_paths_required", "relink-root requires --from and --to.");
    }
    return projectRelinkRoot({
      runtimeRoot,
      from: parsed.values.from,
      to: parsed.values.to,
      preview: parsed.values.preview
    });
  }
  if (action === "resolve-collision") {
    return projectResolveCollision({
      runtimeRoot,
      path,
      ...(parsed.values.use === undefined ? {} : { useProjectId: parsed.values.use }),
      separate: parsed.values.separate,
      preview: parsed.values.preview
    });
  }
  throw new MemStoreCommandError("unknown_command", "Unknown project command.");
}

function optionalPositiveInteger(value: string | undefined): number | undefined {
  return value === undefined
    ? undefined
    : z.coerce.number().int().positive().parse(value);
}

async function runRecall(arguments_: readonly string[]): Promise<unknown> {
  const parsed = parseCommon(arguments_);
  const action = parsed.positionals[1];
  const location = roots(parsed.values);
  const path = resolve(parsed.values.path ?? process.cwd());
  const context = {
    ...location,
    path,
    callerIdentity: process.env.MEMSTORE_CALLER_IDENTITY ?? `cli:${path}`,
    ...(parsed.values["session-id"] === undefined ? {} : { sessionId: parsed.values["session-id"] }),
    requestedAt: new Date().toISOString()
  };
  const terraCodexHome = process.env.MEMSTORE_TERRA_CODEX_HOME ??
    process.env.MEMSTORE_LUNA_CODEX_HOME;
  const retrievalJudge = terraCodexHome === undefined
    ? undefined
    : new CodexTerraRetrievalJudge({
        codexExecutable: process.env.MEMSTORE_CODEX_EXECUTABLE ?? "codex",
        codexHome: resolve(terraCodexHome),
        isolatedHome: resolve(location.runtimeRoot, "terra-home"),
        temporaryRoot: resolve(location.runtimeRoot, "tmp")
      });
  if (action === "search") {
    const query = parsed.positionals[2];
    if (query === undefined) throw new MemStoreCommandError("query_required", "recall search requires a query.");
    const rawScope = parsed.values.scope ?? "current";
    const projectMatch = /^project:(.+)$/u.exec(rawScope);
    const normalizedScope = projectMatch === null ? rawScope.replace("all-projects", "all_projects") : "project";
    let embedding: Awaited<ReturnType<typeof loadConfiguredEmbeddingAdapter>>;
    try {
      embedding = await loadConfiguredEmbeddingAdapter(location.runtimeRoot);
      return await executeRecall("search", {
        query,
        scope: normalizedScope,
        ...(projectMatch?.[1] === undefined ? {} : { project_id: projectMatch[1] }),
        ...(optionalPositiveInteger(parsed.values.limit) === undefined
          ? {}
          : { limit: optionalPositiveInteger(parsed.values.limit) }),
        ...(parsed.values.cursor === undefined ? {} : { cursor: parsed.values.cursor }),
        ...(optionalPositiveInteger(parsed.values["target-tokens"]) === undefined
          ? {}
          : { target_tokens: optionalPositiveInteger(parsed.values["target-tokens"]) })
      }, {
        ...context,
        ...(embedding === undefined ? {} : { embeddingAdapter: embedding.adapter }),
        ...(retrievalJudge === undefined ? {} : { retrievalJudge })
      });
    } catch (error) {
      if (!(error instanceof EmbeddingArtifactMismatchError)) throw error;
      throw new MemStoreCommandError("embedding_artifact_mismatch", error.message);
    } finally {
      await embedding?.dispose();
    }
  }
  if (action === "sources") {
    const memory = parsed.positionals[2];
    if (memory === undefined) throw new MemStoreCommandError("memory_id_required", "recall sources requires a memory id.");
    return recallSources({ ...location, memory });
  }
  if (["show", "provenance", "related"].includes(action ?? "")) {
    const memoryId = parsed.positionals[2];
    if (memoryId === undefined) throw new MemStoreCommandError("memory_id_required", `recall ${action ?? "command"} requires a memory id.`);
    const input = {
      memory_id: memoryId,
      ...(parsed.values.revision === undefined ? {} : { revision: parsed.values.revision }),
      ...(parsed.values.detail === undefined ? {} : { detail: parsed.values.detail }),
      ...(parsed.values.direction === undefined ? {} : { direction: parsed.values.direction }),
      ...(optionalPositiveInteger(parsed.values.limit) === undefined
        ? {}
        : { limit: optionalPositiveInteger(parsed.values.limit) }),
      ...(parsed.values.cursor === undefined ? {} : { cursor: parsed.values.cursor }),
      ...(optionalPositiveInteger(parsed.values["target-tokens"]) === undefined
        ? {}
        : { target_tokens: optionalPositiveInteger(parsed.values["target-tokens"]) })
    };
    const operation = action === "show"
      ? "get"
      : action === "provenance"
        ? "provenance"
        : "related";
    return executeRecall(operation, input, context);
  }
  if (action === "report-irrelevant") {
    if (parsed.values.receipt === undefined || parsed.values.memory === undefined) {
      throw new MemStoreCommandError(
        "receipt_and_memory_required",
        "report-irrelevant requires --receipt and --memory."
      );
    }
    return executeRecall("report_irrelevant", {
      receipt_id: parsed.values.receipt,
      memory_id: parsed.values.memory
    }, context);
  }
  throw new MemStoreCommandError("unknown_command", "Unknown recall command.");
}

function roots(values: { readonly vault?: string; readonly runtime?: string }): {
  readonly vaultRoot: string;
  readonly runtimeRoot: string;
} {
  const vaultRoot = values.vault ?? process.env.MEMSTORE_VAULT_ROOT;
  const runtimeRoot = values.runtime ?? process.env.MEMSTORE_RUNTIME_ROOT;
  if (vaultRoot === undefined || runtimeRoot === undefined) {
    throw new MemStoreCommandError(
      "configuration_location_required",
      "Provide --vault and --runtime, or set MEMSTORE_VAULT_ROOT and MEMSTORE_RUNTIME_ROOT."
    );
  }
  return { vaultRoot: resolve(vaultRoot), runtimeRoot: resolve(runtimeRoot) };
}

async function readStandardInput(): Promise<string> {
  return consumeText(process.stdin);
}

async function assertionBody(values: {
  readonly text?: string;
  readonly stdin?: boolean;
  readonly file?: string;
}): Promise<string> {
  const selected = [
    values.text === undefined ? undefined : "text",
    values.stdin === true ? "stdin" : undefined,
    values.file === undefined ? undefined : "file"
  ].filter((value): value is string => value !== undefined);
  if (selected.length !== 1) {
    throw new MemStoreCommandError(
      "invalid_content_input",
      "remember assert requires exactly one of --text, --stdin, or --file."
    );
  }
  if (values.text !== undefined) return values.text;
  if (values.stdin === true) return readStandardInput();
  return readFile(resolve(z.string().parse(values.file)), "utf8");
}

function scope(value: string | undefined): RememberScope {
  return z.enum(["project", "global"]).parse(value ?? "project");
}

function knowledgeCategory(value: string): KnowledgeCategory {
  const parsed = knowledgeCategorySchema.safeParse(value);
  if (!parsed.success) {
    throw new MemStoreCommandError("invalid_arguments", `--category must be one of ${knowledgeCategorySchema.options.join(", ")}.`);
  }
  return parsed.data;
}

function safetyFlag(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (value !== "true" && value !== "false") throw new MemStoreCommandError("invalid_arguments", "--safety must be true or false.");
  return value === "true";
}

function startup(value: string | undefined): StartupPolicy {
  return z.enum(["auto", "always", "never"]).parse(value ?? "auto");
}

async function runRemember(arguments_: readonly string[]): Promise<unknown> {
  const parsed = parseCommon(arguments_);
  const action = parsed.positionals[1];
  const location = roots(parsed.values);
  const workingPath = resolve(parsed.values.path ?? process.cwd());
  if (action === "assert") {
    if (parsed.values.wait !== undefined) {
      throw new MemStoreCommandError("wait_not_supported", "--wait is available only for remember extract.");
    }
    return rememberAssert({
      ...location,
      path: workingPath,
      body: await assertionBody(parsed.values),
      scope: scope(parsed.values.scope),
      startup: startup(parsed.values.startup),
      ...(parsed.values.category === undefined ? {} : { category: knowledgeCategory(parsed.values.category) }),
      preview: parsed.values.preview,
      assertedAt: new Date().toISOString()
    });
  }
  if (action === "doc") {
    // A document as one Human-authored Memory: summary for recall, full text in the Vault (ADR-0156).
    const inputs = [parsed.values.file, parsed.values.lark, parsed.values.stdin ? "stdin" : undefined].filter((value) => value !== undefined);
    if (inputs.length !== 1) {
      throw new MemStoreCommandError("invalid_content_input", "remember doc requires exactly one of --file, --lark, or --stdin.");
    }
    const document = parsed.values.lark !== undefined
      ? await fetchLarkDocument(parsed.values.lark)
      : parsed.values.file !== undefined
        ? { content: await readFile(resolve(parsed.values.file), "utf8"), source: parsed.values.source ?? resolve(parsed.values.file) }
        : parsed.values.source === undefined
          ? (() => { throw new MemStoreCommandError("source_required", "remember doc --stdin requires --source URL-or-path."); })()
          : { content: await readStandardInput(), source: parsed.values.source };
    return rememberDocument({
      ...location,
      path: workingPath,
      document: { ...document, ...(parsed.values.title === undefined ? {} : { title: parsed.values.title }) },
      scope: scope(parsed.values.scope),
      preview: parsed.values.preview,
      importedAt: new Date().toISOString(),
      ...(parsed.values["confirm-sensitive"] === undefined ? {} : { confirmSensitive: parsed.values["confirm-sensitive"] })
    });
  }
  if (action === "extract") {
    const source = parsed.values.from;
    if (source === undefined) {
      throw new MemStoreCommandError("source_required", "remember extract requires --from.");
    }
    if (parsed.values.preview && parsed.values.wait !== undefined) {
      throw new MemStoreCommandError("preview_wait_conflict", "--preview and --wait are mutually exclusive.");
    }
    if (parsed.values.wait !== undefined) {
      z.coerce.number().int().min(1).max(3600).parse(parsed.values.wait);
    }
    const result = await rememberExtract({
      ...location,
      path: workingPath,
      source,
      scope: scope(parsed.values.scope),
      startup: startup(parsed.values.startup),
      preview: parsed.values.preview,
      requestedAt: new Date().toISOString()
    });
    if (parsed.values.wait === undefined) return result;
    const operationId = z.string().parse(
      z.record(z.string(), z.unknown()).parse(result).operation_id
    );
    return {
      ...z.record(z.string(), z.unknown()).parse(result),
      wait: await waitForOperation({
        runtimeRoot: location.runtimeRoot,
        operationId,
        timeoutSeconds: z.coerce.number().int().min(1).max(3600).parse(parsed.values.wait)
      })
    };
  }
  throw new MemStoreCommandError("unknown_command", "Unknown remember command.");
}

const helpText = `MemStore - long-term memory for coding agents

Setup:
  memstore setup [--apply] [--mode active|shadow] [--vault PATH] [--runtime PATH]
      Preview a friendly installation by default; --apply installs and starts it.

Everyday use:
  memstore status
  memstore doctor --deep
  memstore remember assert --scope project|global --text TEXT [--category KEY]
  memstore remember doc --file DOC.md | --lark URL [--title TEXT] [--scope project|global]
  memstore recall search QUERY
  memstore recall show M:123 [--detail compact|standard|full]
  memstore recall provenance M:123 | related M:123 | sources M:123
  memstore archive M:123 [--reason TEXT] [--apply]
  memstore rescope M:123 --scope global|project [--project-id ID] [--reason TEXT] [--apply]
  memstore recategorize M:123 --category KEY [--safety true|false] [--apply]
  memstore recategorize --classify [--include-human] [--output PLAN.json]
  memstore recategorize --plan PLAN.json [--apply]
      KEY: preference_constraint | architecture_contract | workflow_environment_toolchain |
           failure_recovery_hazard | durable_reference
  memstore restore M:123 [--apply]
  memstore purge-memory M:123 --backup PATH [--gate DIGEST --apply]
  memstore review generate --preview
  memstore capacity corpus status
  memstore capacity corpus preview --json
  memstore capacity corpus apply --file PREVIEW.json --gate DIGEST --apply

Learning:
  memstore remember extract --from current-turn|current-session|turn:ID|file:PATH [--scope project|global]
  memstore dream status | digest [--since ISO]
  memstore dream run --project-id ID
  memstore dream report [RUN_ID]
  memstore dream apply RUN_ID|--from YYYY-MM-DD [--preview]
  memstore dream rollback [RUN_ID] [--apply]
  memstore instructions [--refresh] | instructions dismiss M:123
  memstore merges [--refresh] | merges accept ID [--preview] | merges dismiss ID | merges undo ID [--preview]
  memstore rules [all] | rules accept ID [--text TEXT] [--scope project|global] | rules dismiss ID
      Rule suggestions left by dreaming runs before ADR-0193.

Projects:
  memstore project status | list | collisions
  memstore project register --path DIR [--name NAME] [--preview]
  memstore project route-session --session-id ID --project-id ID [--preview]

Maintenance:
  memstore operation retry ID [--preview]
  memstore runtime backup --output PATH
  memstore portability readiness | pause | resume
  memstore integration upgrade [--preview]
  memstore integration rollback-cutover --backup CUTOVER_MANIFEST
  memstore integration uninstall [--preview]

Dashboard (记忆宫殿·Dashboard, a local web UI on http://127.0.0.1:7788/):
  memstore dashboard install [--port 7788] [--apply]
      Install a LaunchAgent that serves the dashboard now and at every login.
  memstore dashboard serve | status | restart | open | uninstall [--apply]

All operational commands accept --json; --help anywhere prints this text.
Installed commands already know their Vault and Runtime roots; repository-local
commands require --vault and --runtime.
Run ./install.sh --help from a checkout for prerequisites and examples.
`;

async function run(arguments_: readonly string[]): Promise<void> {
  const command = arguments_[0];
  // Subcommands parse their options strictly, so `--help` after one would be an unknown option.
  const options = arguments_.includes("--") ? arguments_.slice(0, arguments_.indexOf("--")) : arguments_;
  if (command === undefined || command === "help" || options.includes("--help") || options.includes("-h")) {
    process.stdout.write(helpText);
    return;
  }
  if (command === "hook" && arguments_[1] === "codex") {
    await runCodexHook(arguments_[2]);
    return;
  }
  if (command === "init") {
    const parsed = parseCommon(arguments_);
    const location = roots(parsed.values);
    const result = await initializeMemStore({
      ...location,
      preview: parsed.values.preview
    });
    if (parsed.values.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else process.stdout.write(`${result.state}: vault=${result.vaultRoot} runtime=${result.runtimeRoot}\n`);
    return;
  }
  if (command === "remember") {
    const result = await runRemember(arguments_);
    const parsed = parseCommon(arguments_);
    if (parsed.values.json) {
      process.stdout.write(`${JSON.stringify(successEnvelope(commandIdentity(arguments_), result))}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return;
  }
  if (command === "recall") {
    const result = await runRecall(arguments_);
    const parsed = parseCommon(arguments_);
    if (parsed.values.json) {
      process.stdout.write(`${JSON.stringify(successEnvelope(commandIdentity(arguments_), result))}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return;
  }
  if (command === "project") {
    const result = await runProject(arguments_);
    const parsed = parseCommon(arguments_);
    if (parsed.values.json) process.stdout.write(`${JSON.stringify(successEnvelope(commandIdentity(arguments_), result))}\n`);
    else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "repair") {
    const result = await runRepair(arguments_);
    const parsed = parseCommon(arguments_);
    if (parsed.values.json) process.stdout.write(`${JSON.stringify(successEnvelope(commandIdentity(arguments_), result))}\n`);
    else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "integration") {
    const result = await runIntegration(arguments_);
    const parsed = parseCommon(arguments_);
    if (parsed.values.json) process.stdout.write(`${JSON.stringify(successEnvelope(commandIdentity(arguments_), result))}\n`);
    else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "setup") {
    const result = await runFriendlySetup(arguments_);
    const parsed = parseCommon(arguments_);
    if (parsed.values.json) {
      process.stdout.write(`${JSON.stringify(successEnvelope("setup", result))}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return;
  }
  if (command === "operation" && arguments_[1] === "status") {
    const parsed = parseCommon(arguments_);
    const operationId = parsed.positionals[2];
    if (operationId === undefined) throw new MemStoreCommandError("operation_id_required", "operation status requires an id.");
    const result = await inspectOperation(roots(parsed.values).runtimeRoot, operationId);
    if (parsed.values.json) process.stdout.write(`${JSON.stringify(successEnvelope("operation.status", result))}\n`);
    else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "capacity" && arguments_[1] === "corpus") {
    const parsed = parseCommon(arguments_);
    const location = roots(parsed.values);
    const action = parsed.positionals[2];
    const now = new Date().toISOString();
    let result: unknown;
    if (action === "status") result = await inspectCorpusRetention({ ...location, now });
    else if (action === "preview") {
      const configuration = await loadCorpusRetentionConfiguration(location);
      result = await previewCorpusRetention({ ...location, policy: configuration.policy, observedAt: now });
    } else if (action === "apply") {
      if (!parsed.values.apply || parsed.values.preview || parsed.values.gate === undefined) {
        throw new MemStoreCommandError("corpus_approval_required", "Use --apply --file <reviewed-preview.json> --gate <preview-digest> after reviewing capacity archival.");
      }
      const input = await readJsonFile(parsed.values.file);
      const envelope = z.object({ ok: z.literal(true), command: z.literal("capacity.corpus.preview"), result: z.unknown() }).safeParse(input);
      const preview = parseCorpusRetentionPreview(envelope.success ? envelope.data.result : input);
      if (parsed.values.gate !== preview.digest) throw new MemStoreCommandError("corpus_approval_mismatch", "Approval must match the exact preview digest.");
      result = await applyCorpusRetention({ ...location, preview, changedAt: now, authorizeCapacityArchive: true });
    } else throw new MemStoreCommandError("corpus_action_required", "Use capacity corpus preview, status, or apply.");
    process.stdout.write(`${JSON.stringify(parsed.values.json ? successEnvelope(`capacity.corpus.${action}`, result) : result, null, parsed.values.json ? undefined : 2)}\n`);
    return;
  }
  if (command === "capacity" && arguments_[1] === "rebalance") {
    const parsed = parseCommon(arguments_);
    if (parsed.values.preview === parsed.values.apply) {
      throw new MemStoreCommandError(
        "capacity_mode_required",
        "capacity rebalance requires exactly one of --preview or --apply."
      );
    }
    const location = roots(parsed.values);
    const policy = await loadMemoryCapacityPolicy(location);
    const capacity = inspectMemoryCapacity({ runtimeRoot: location.runtimeRoot, policy });
    const requestedProjectId = parsed.values["project-id"];
    const scope = requestedProjectId === undefined
      ? capacity.spaces.find((space) => space.scope.kind === "project")?.scope
      : { kind: "project" as const, project_id: z.string().min(1).parse(requestedProjectId) };
    if (scope === undefined || scope.kind !== "project") {
      throw new MemStoreCommandError(
        "capacity_space_required",
        "No Project Memory Space is available; pass --project-id explicitly."
      );
    }
    const request = {
      ...location,
      policy,
      scope: { kind: "project" as const, projectId: scope.project_id },
      observedAt: new Date().toISOString()
    };
    const result = parsed.values.preview
      ? await previewMemoryWorkingSet(request)
      : await rebalanceMemoryWorkingSet(request);
    const { rankedMemoryIds, excludedMemoryIds, ...summary } = result;
    const capacityDatabase = await openRuntimeDatabase(location.runtimeRoot);
    let referenceByMemoryId: ReadonlyMap<string, number>;
    try {
      referenceByMemoryId = new Map(capacityDatabase.prepare(
        "SELECT memory_id, memory_ref FROM memory_catalog WHERE memory_ref IS NOT NULL"
      ).all().flatMap((row) =>
        typeof row.memory_id === "string" && typeof row.memory_ref === "number"
          ? [[row.memory_id, row.memory_ref] as const]
          : []
      ));
    } finally {
      capacityDatabase.close();
    }
    const visibleResult = {
      ...summary,
      rankedMemoryRefs: rankedMemoryIds.flatMap((memoryId) => {
        const memoryRef = referenceByMemoryId.get(memoryId);
        return memoryRef === undefined ? [] : [formatMemoryReference(memoryRef)];
      }),
      excludedMemoryRefs: excludedMemoryIds.flatMap((memoryId) => {
        const memoryRef = referenceByMemoryId.get(memoryId);
        return memoryRef === undefined ? [] : [formatMemoryReference(memoryRef)];
      })
    };
    if (parsed.values.json) {
      process.stdout.write(`${JSON.stringify(successEnvelope("capacity.rebalance", visibleResult))}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(visibleResult, null, 2)}\n`);
    }
    return;
  }
  if (command === "status") {
    const parsed = parseCommon(arguments_);
    const location = roots(parsed.values);
    const result = await inspectStatus(location);
    if (parsed.values.json) process.stdout.write(`${JSON.stringify(successEnvelope("status", result))}\n`);
    else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "sensitivity") {
    const parsed = parseCommon(arguments_);
    const runtimeRoot = roots(parsed.values).runtimeRoot;
    const action = parsed.positionals[1];
    let result: unknown;
    if (action === "status") {
      result = await inspectSensitivityStatus(runtimeRoot);
    } else if (action === "inspect") {
      const findingId = parsed.positionals[2];
      if (findingId === undefined) {
        throw new MemStoreCommandError(
          "sensitivity_finding_required",
          "sensitivity inspect requires a Finding identity."
        );
      }
      result = await inspectSensitivityAssessment({ runtimeRoot, findingId });
    } else {
      throw new MemStoreCommandError(
        "unknown_command",
        "Use sensitivity status or sensitivity inspect <finding-id>."
      );
    }
    if (parsed.values.json) {
      process.stdout.write(`${JSON.stringify(successEnvelope(commandIdentity(arguments_), result))}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return;
  }
  if (["archive", "restore", "rescope", "recategorize", "purge-memory", "doctor", "vault", "worker", "dream", "instructions", "merges", "rules", "review", "runtime", "portability", "purge", "shadow", "category", "quality"].includes(command) ||
      (command === "operation" && arguments_[1] === "retry")) {
    const output = await runOperations(arguments_);
    writeResult(output.command, output.result, output.json);
    return;
  }
  throw new MemStoreCommandError("unknown_command", "Unknown MemStore command.");
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  const command = commandIdentity(process.argv.slice(2));
  const wantsJson = process.argv.includes("--json");
  if (wantsJson) {
    const envelope = errorEnvelope(command, error);
    process.stderr.write(`${JSON.stringify(envelope)}\n`);
  } else {
    const code = error instanceof MemStoreCommandError ? `${error.code}: ` : "";
    const message = error instanceof Error ? error.message : "Unknown MemStore error.";
    process.stderr.write(`memstore: ${code}${message}\n`);
  }
  process.exitCode = 2;
}
