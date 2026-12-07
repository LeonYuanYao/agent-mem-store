import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { o200kTokenizer } from "../contracts/tokenizer.js";
import { z } from "zod";
import { codexSessionArguments } from "./codex-sessions.js";
import { lunaModelIdentity } from "./model.js";
import { retentionValueSchema, retentionValuePolicyVersion, retentionValueRules } from "../capacity/retention-value.js";
import { enforceGovernanceDecisionPolicy } from "../governance/decision-policy.js";

import {
  governanceOutputJsonSchema,
  governanceOutputSchema,
  type GovernancePageRequest,
  type GovernancePageReview
} from "../governance/contracts.js";
import {
  memoryCategoryJsonSchema,
  memoryCategoryPromptInstruction,
  memoryCategorySchema,
  selectPrimaryCategory
} from "../memories/categories.js";
import type {
  CompactGenerationMemory,
  CompactValidationMemory
} from "../quality/pipeline.js";
import type { DuplicateClusterInput } from "../quality/duplicates.js";

const compactTokenizer = o200kTokenizer;
const compactHardTokenLimit = 96;
const maximumRawAdmissionClauses = 128;
const maximumRejectionSamplesPerReason = 2;

const rejectionReasonSchema = z.enum([
  "no_memory",
  "session_only",
  "uncertain",
  "source_echo"
]);

const emptyRejectionSummary = () => ({
  schemaVersion: 1 as const,
  coverage: "considered_memory_shaped_rejections_only" as const,
  counts: {
    no_memory: 0,
    session_only: 0,
    uncertain: 0,
    source_echo: 0
  },
  samples: []
});

const rejectionSummaryWireSchema = z.object({
  schemaVersion: z.literal(1),
  coverage: z.literal("considered_memory_shaped_rejections_only"),
  counts: z.object({
    no_memory: z.number().int().nonnegative(),
    session_only: z.number().int().nonnegative(),
    uncertain: z.number().int().nonnegative(),
    source_echo: z.number().int().nonnegative()
  }),
  samples: z.array(z.object({
    reason: rejectionReasonSchema,
    proposition: z.string().min(1).max(240),
    evidenceIds: z.array(z.string().min(1)).min(1).max(4)
  })).max(rejectionReasonSchema.options.length * maximumRejectionSamplesPerReason)
});

const rejectionSummarySchema = rejectionSummaryWireSchema.superRefine((summary, context) => {
  for (const reason of rejectionReasonSchema.options) {
    const sampleCount = summary.samples.filter((sample) => sample.reason === reason).length;
    if (sampleCount > maximumRejectionSamplesPerReason) {
      context.addIssue({
        code: "custom",
        message: `At most ${String(maximumRejectionSamplesPerReason)} samples are allowed per rejection reason.`,
        path: ["samples"]
      });
    }
    if (summary.counts[reason] < sampleCount) {
      context.addIssue({
        code: "custom",
        message: "A rejection sample must be included in its reason count.",
        path: ["counts", reason]
      });
    }
  }
});

function normalizeRejectionSummary(
  summary: z.infer<typeof rejectionSummaryWireSchema>
): z.infer<typeof rejectionSummarySchema> {
  return rejectionSummarySchema.parse({
    ...summary,
    counts: Object.fromEntries(rejectionReasonSchema.options.map((reason) => [
      reason,
      Math.max(
        summary.counts[reason],
        summary.samples.filter((sample) => sample.reason === reason).length
      )
    ])),
    samples: rejectionReasonSchema.options.flatMap((reason) =>
      summary.samples
        .filter((sample) => sample.reason === reason)
        .slice(0, maximumRejectionSamplesPerReason)
    )
  });
}

const rejectionSummaryJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "coverage", "counts", "samples"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    coverage: {
      type: "string",
      const: "considered_memory_shaped_rejections_only"
    },
    counts: {
      type: "object",
      additionalProperties: false,
      required: rejectionReasonSchema.options,
      properties: Object.fromEntries(
        rejectionReasonSchema.options.map((reason) => [reason, {
          type: "integer",
          minimum: 0
        }])
      )
    },
    samples: {
      type: "array",
      maxItems: rejectionReasonSchema.options.length * maximumRejectionSamplesPerReason,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["reason", "proposition", "evidenceIds"],
        properties: {
          reason: { type: "string", enum: rejectionReasonSchema.options },
          proposition: { type: "string", minLength: 1, maxLength: 240 },
          evidenceIds: {
            type: "array",
            minItems: 1,
            maxItems: 4,
            items: { type: "string", minLength: 1 }
          }
        }
      }
    }
  }
} as const;

const consolidationActionSchema = z.enum(["dedup", "source_echo", "downgrade"]);

const emptyConsolidationSummary = () => ({
  schemaVersion: 1 as const,
  counts: { dedup: 0, source_echo: 0, downgrade: 0 },
  samples: []
});

const consolidationSummaryWireSchema = z.object({
  schemaVersion: z.literal(1),
  counts: z.object({
    dedup: z.number().int().nonnegative(),
    source_echo: z.number().int().nonnegative(),
    downgrade: z.number().int().nonnegative()
  }),
  samples: z.array(z.object({
    action: consolidationActionSchema,
    evidenceIds: z.array(z.string().min(1)).min(1).max(4),
    note: z.string().min(1).max(240)
  })).max(consolidationActionSchema.options.length * maximumRejectionSamplesPerReason)
});

const consolidationSummarySchema = consolidationSummaryWireSchema.superRefine((summary, context) => {
  for (const action of consolidationActionSchema.options) {
    const sampleCount = summary.samples.filter((sample) => sample.action === action).length;
    if (sampleCount > maximumRejectionSamplesPerReason) {
      context.addIssue({
        code: "custom",
        message: `At most ${String(maximumRejectionSamplesPerReason)} samples are allowed per consolidation action.`,
        path: ["samples"]
      });
    }
    if (summary.counts[action] < sampleCount) {
      context.addIssue({
        code: "custom",
        message: "A consolidation sample must be included in its action count.",
        path: ["counts", action]
      });
    }
  }
});

function normalizeConsolidationSummary(
  summary: z.infer<typeof consolidationSummaryWireSchema>
): z.infer<typeof consolidationSummarySchema> {
  return consolidationSummarySchema.parse({
    ...summary,
    counts: Object.fromEntries(consolidationActionSchema.options.map((action) => [
      action,
      Math.max(
        summary.counts[action],
        summary.samples.filter((sample) => sample.action === action).length
      )
    ])),
    samples: consolidationActionSchema.options.flatMap((action) =>
      summary.samples
        .filter((sample) => sample.action === action)
        .slice(0, maximumRejectionSamplesPerReason)
    )
  });
}

function mergeConsolidationSummaries(
  summaries: ReadonlyArray<z.infer<typeof consolidationSummarySchema> | undefined>
): z.infer<typeof consolidationSummarySchema> {
  const present = summaries.map((summary) => summary ?? emptyConsolidationSummary());
  return consolidationSummarySchema.parse({
    schemaVersion: 1,
    counts: Object.fromEntries(consolidationActionSchema.options.map((action) => [
      action,
      present.reduce((total, summary) => total + summary.counts[action], 0)
    ])),
    samples: consolidationActionSchema.options.flatMap((action) =>
      present
        .flatMap((summary) => summary.samples)
        .filter((sample) => sample.action === action)
        .slice(0, maximumRejectionSamplesPerReason)
    )
  });
}

const consolidationSummaryJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "counts", "samples"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    counts: {
      type: "object",
      additionalProperties: false,
      required: consolidationActionSchema.options,
      properties: Object.fromEntries(
        consolidationActionSchema.options.map((action) => [action, {
          type: "integer",
          minimum: 0
        }])
      )
    },
    samples: {
      type: "array",
      maxItems: consolidationActionSchema.options.length * maximumRejectionSamplesPerReason,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["action", "evidenceIds", "note"],
        properties: {
          action: { type: "string", enum: consolidationActionSchema.options },
          evidenceIds: {
            type: "array",
            minItems: 1,
            maxItems: 4,
            items: { type: "string", minLength: 1 }
          },
          note: { type: "string", minLength: 1, maxLength: 240 }
        }
      }
    }
  }
} as const;

const importanceTagSchema = z.enum([
  "user_decision",
  "stable_preference",
  "constraint",
  "exception",
  "architecture_invariant",
  "api_contract",
  "security_boundary",
  "data_loss_risk",
  "irreversible_operation",
  "failure_root_cause",
  "effective_repair",
  "recovery_procedure",
  "recurrence_hazard",
  "expensive_rediscovery",
  "limitation",
  "negation",
  "applicability_correction"
]);

const importanceReasonSchema = z.object({
  tag: importanceTagSchema,
  reason: z.string().min(1).max(512),
  evidenceIds: z.array(z.string().min(1)).min(1).max(16)
});

const candidateDurabilitySchema = z.object({
  disposition: z.enum(["long_term", "project_phase", "session_only"]).optional(),
  futureReuseScenario: z.string().min(1).max(2048),
  horizon: z.enum(["indefinite", "until_condition", "days_30", "session"]),
  invalidationTriggers: z.array(z.string().min(1).max(512)).max(16),
  abstractionLevel: z.enum(["reusable_rule", "project_fact", "task_observation"]),
  observableFromWorkspace: z.boolean()
});

const distilledCandidateSchema = z.object({
  statement: z.string().min(1).max(16_384),
  primaryCategory: memoryCategorySchema,
  categoryTags: z.array(memoryCategorySchema).min(1).max(7),
  applicabilitySummary: z.string().max(2048),
  conditions: z.array(z.string().max(2048)).max(32),
  exclusions: z.array(z.string().max(2048)).max(32),
  preservedNegations: z.array(z.string().max(2048)).max(32),
  certainty: z.enum(["asserted", "inferred", "speculative"]),
  sensitivity: z.enum(["normal", "private"]),
  evidenceIds: z.array(z.string().min(1)).min(1).max(64),
  retentionDecision: z.enum([
    "long_term",
    "project_phase",
    "session_only",
    "no_memory",
    "uncertain"
  ]).optional(),
  durability: candidateDurabilitySchema,
  retentionAssessment: retentionValueSchema.extend({
    policyVersion: z.string().default(retentionValuePolicyVersion)
  }).optional(),
  importanceReasons: z.array(importanceReasonSchema).max(8)
}).superRefine((candidate, context) => {
  if (new Set(candidate.categoryTags).size !== candidate.categoryTags.length) {
    context.addIssue({
      code: "custom",
      message: "Controlled category tags must not contain duplicates.",
      path: ["categoryTags"]
    });
  }
}).transform((candidate) => ({
  ...candidate,
  retentionDecision: candidate.retentionDecision ??
    candidate.durability.disposition ??
    "uncertain",
  durability: {
    ...candidate.durability,
    disposition: candidate.retentionDecision === "long_term" ||
      candidate.retentionDecision === "project_phase" ||
      candidate.retentionDecision === "session_only"
      ? candidate.retentionDecision
      : candidate.durability.disposition ?? "session_only"
  },
  primaryCategory: selectPrimaryCategory(candidate.categoryTags),
  importanceTags: candidate.importanceReasons.map((item) => item.tag)
}));

const durableCandidateOutputSchema = distilledCandidateSchema.refine(
  (candidate) =>
    candidate.retentionDecision === "long_term" ||
    candidate.retentionDecision === "project_phase",
  {
    message: "Candidate output is limited to long_term or project_phase clauses.",
    path: ["retentionDecision"]
  }
);

const distillationOutputSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("distillation"),
  candidates: z.array(durableCandidateOutputSchema).max(maximumRawAdmissionClauses),
  rejectionSummary: rejectionSummarySchema.optional().default(emptyRejectionSummary)
});

const distillationWireOutputSchema = distillationOutputSchema.safeExtend({
  rejectionSummary: rejectionSummaryWireSchema.optional().default(emptyRejectionSummary)
});

const distillationOutputJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "candidates", "rejectionSummary"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    kind: { type: "string", const: "distillation" },
    candidates: {
      type: "array",
      maxItems: maximumRawAdmissionClauses,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "statement",
          "primaryCategory",
          "categoryTags",
          "applicabilitySummary",
          "conditions",
          "exclusions",
          "preservedNegations",
          "certainty",
          "sensitivity",
          "evidenceIds",
          "retentionDecision",
          "durability",
          "retentionAssessment",
          "importanceReasons"
        ],
        properties: {
          retentionAssessment: z.toJSONSchema(retentionValueSchema),
          statement: { type: "string", minLength: 1, maxLength: 16_384 },
          primaryCategory: memoryCategoryJsonSchema,
          categoryTags: {
            type: "array",
            minItems: 1,
            maxItems: 7,
            items: memoryCategoryJsonSchema
          },
          applicabilitySummary: { type: "string", maxLength: 2048 },
          conditions: {
            type: "array",
            maxItems: 32,
            items: { type: "string", maxLength: 2048 }
          },
          exclusions: {
            type: "array",
            maxItems: 32,
            items: { type: "string", maxLength: 2048 }
          },
          preservedNegations: {
            type: "array",
            maxItems: 32,
            items: { type: "string", maxLength: 2048 }
          },
          certainty: {
            enum: ["asserted", "inferred", "speculative"]
          },
          sensitivity: {
            enum: ["normal", "private"]
          },
          evidenceIds: {
            type: "array",
            minItems: 1,
            maxItems: 64,
            items: { type: "string", minLength: 1 }
          },
          retentionDecision: {
            type: "string",
            enum: ["long_term", "project_phase"]
          },
          durability: {
            type: "object",
            additionalProperties: false,
            required: [
              "futureReuseScenario",
              "horizon",
              "invalidationTriggers",
              "abstractionLevel",
              "observableFromWorkspace"
            ],
            properties: {
              futureReuseScenario: {
                type: "string",
                minLength: 1,
                maxLength: 2048
              },
              horizon: {
                type: "string",
                enum: ["indefinite", "until_condition", "days_30", "session"]
              },
              invalidationTriggers: {
                type: "array",
                maxItems: 16,
                items: { type: "string", minLength: 1, maxLength: 512 }
              },
              abstractionLevel: {
                type: "string",
                enum: ["reusable_rule", "project_fact", "task_observation"]
              },
              observableFromWorkspace: { type: "boolean" }
            }
          },
          importanceReasons: {
            type: "array",
            maxItems: 8,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["tag", "reason", "evidenceIds"],
              properties: {
                tag: { enum: importanceTagSchema.options },
                reason: { type: "string", minLength: 1, maxLength: 512 },
                evidenceIds: {
                  type: "array",
                  minItems: 1,
                  maxItems: 16,
                  items: { type: "string", minLength: 1 }
                }
              }
            }
          }
        }
      }
    },
    rejectionSummary: rejectionSummaryJsonSchema
  }
} as const;

export const consolidationOutputSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("consolidation"),
  candidates: z.array(durableCandidateOutputSchema).max(maximumRawAdmissionClauses),
  consolidationSummary: consolidationSummarySchema.optional().default(emptyConsolidationSummary)
});

const consolidationWireOutputSchema = consolidationOutputSchema.safeExtend({
  consolidationSummary: consolidationSummaryWireSchema
    .optional()
    .default(emptyConsolidationSummary)
});

const consolidationOutputJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "candidates", "consolidationSummary"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    kind: { type: "string", const: "consolidation" },
    candidates: distillationOutputJsonSchema.properties.candidates,
    consolidationSummary: consolidationSummaryJsonSchema
  }
} as const;

const semanticAssessmentOutputSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("semantic_assessment"),
  state: z.enum([
    "supported",
    "partially_supported",
    "contradicted",
    "insufficient_evidence"
  ]),
  durabilityDisposition: z.enum([
    "durable",
    "task_local",
    "transient",
    "no_retention",
    "uncertain"
  ]).optional(),
  evidenceIds: z.array(z.string().min(1)).max(64)
});

const semanticAssessmentOutputJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "state", "durabilityDisposition", "evidenceIds"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    kind: { type: "string", const: "semantic_assessment" },
    state: {
      enum: [
        "supported",
        "partially_supported",
        "contradicted",
        "insufficient_evidence"
      ]
    },
    durabilityDisposition: {
      enum: ["durable", "task_local", "transient", "no_retention", "uncertain"]
    },
    evidenceIds: {
      type: "array",
      maxItems: 64,
      items: { type: "string", minLength: 1 }
    }
  }
} as const;

const conflictAssessmentOutputSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("conflict_assessment"),
  state: z.enum(["material_conflict", "no_material_conflict", "uncertain"]),
  conflictingMemoryIds: z.array(z.string().min(1)).max(64)
});

const conflictAssessmentOutputJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "state", "conflictingMemoryIds"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    kind: { type: "string", const: "conflict_assessment" },
    state: { enum: ["material_conflict", "no_material_conflict", "uncertain"] },
    conflictingMemoryIds: {
      type: "array",
      maxItems: 64,
      items: { type: "string", minLength: 1 }
    }
  }
} as const;

const compactGenerationOutputSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("compact_generation"),
  items: z.array(z.object({
    memoryId: z.string().min(1),
    compactText: z.string().min(1).max(4096)
  })).max(16)
});

const compactGenerationOutputJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "items"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    kind: { type: "string", const: "compact_generation" },
    items: {
      type: "array",
      maxItems: 16,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["memoryId", "compactText"],
        properties: {
          memoryId: { type: "string", minLength: 1 },
          compactText: { type: "string", minLength: 1, maxLength: 4096 }
        }
      }
    }
  }
} as const;

const compactValidationOutputSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("compact_validation"),
  items: z.array(z.object({
    memoryId: z.string().min(1),
    state: z.enum(["preserves", "lossy", "uncertain"]),
    reasonCode: z.string().regex(/^[a-z0-9_]{1,128}$/u)
  })).max(16)
});

const compactValidationOutputJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "items"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    kind: { type: "string", const: "compact_validation" },
    items: {
      type: "array",
      maxItems: 16,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["memoryId", "state", "reasonCode"],
        properties: {
          memoryId: { type: "string", minLength: 1 },
          state: { enum: ["preserves", "lossy", "uncertain"] },
          reasonCode: { type: "string", pattern: "^[a-z0-9_]{1,128}$" }
        }
      }
    }
  }
} as const;

const duplicateAssessmentOutputSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("duplicate_assessment"),
  items: z.array(z.object({
    clusterId: z.string().min(1),
    decision: z.enum([
      "equivalent",
      "left_subsumes_right",
      "right_subsumes_left",
      "conflicts",
      "unrelated",
      "uncertain"
    ]),
    reasonCode: z.string().regex(/^[a-z0-9_]{1,128}$/u)
  })).max(8)
});

const duplicateAssessmentOutputJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "items"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    kind: { type: "string", const: "duplicate_assessment" },
    items: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["clusterId", "decision", "reasonCode"],
        properties: {
          clusterId: { type: "string", minLength: 1 },
          decision: {
            enum: [
              "equivalent",
              "left_subsumes_right",
              "right_subsumes_left",
              "conflicts",
              "unrelated",
              "uncertain"
            ]
          },
          reasonCode: { type: "string", pattern: "^[a-z0-9_]{1,128}$" }
        }
      }
    }
  }
} as const;

export type ImportanceTag = z.infer<typeof importanceTagSchema>;
export type ImportanceReason = z.infer<typeof importanceReasonSchema>;
type ParsedDistilledCandidate = z.infer<typeof distilledCandidateSchema>;
export type DistilledCandidate = Omit<ParsedDistilledCandidate, "retentionDecision"> & {
  readonly retentionDecision?: ParsedDistilledCandidate["retentionDecision"];
};
export interface DistillationOutput {
  readonly schemaVersion: 1;
  readonly kind: "distillation";
  readonly candidates: readonly DistilledCandidate[];
  readonly rejectionSummary?: z.infer<typeof rejectionSummarySchema>;
}
export interface ConsolidationOutput {
  readonly schemaVersion: 1;
  readonly kind: "consolidation";
  readonly candidates: readonly DistilledCandidate[];
  readonly consolidationSummary?: z.infer<typeof consolidationSummarySchema>;
}
export type SemanticAssessmentOutput = z.infer<typeof semanticAssessmentOutputSchema>;
export type ConflictAssessmentOutput = z.infer<typeof conflictAssessmentOutputSchema>;

export interface LunaEvidence {
  readonly evidenceId: string;
  readonly evidenceClass:
    | "explicit_user_statement"
    | "code_or_configuration"
    | "command_outcome"
    | "human_memory_reference"
    | "agent_summary"
    | "other";
  readonly content: string;
  readonly sourceIdentity: string;
  readonly sourceTruncated: boolean;
  readonly memoryEcho: boolean;
  readonly occurredAt?: string;
  readonly projectId?: string;
  readonly repoRevision?: string;
  readonly evidenceContentIdentity?: string;
  readonly fileContentIdentity?: string;
  readonly filePath?: string;
  readonly repositoryRoot?: string;
  readonly command?: string;
  readonly commandCwd?: string;
  readonly commandResultIdentity?: string;
  readonly commandExitCode?: number;
  readonly humanMemoryId?: string;
  readonly humanRevisionId?: string;
  readonly humanContentIdentity?: string;
}

export interface DistillBatchRequest {
  readonly operationId: string;
  readonly scope:
    | { readonly kind: "project"; readonly projectId: string }
    | { readonly kind: "global" }
    | { readonly kind: "unresolved" };
  readonly evidence: readonly LunaEvidence[];
}

export interface ConsolidateSessionRequest {
  readonly operationId: string;
  readonly sessionId: string;
  readonly batchResults: readonly {
    readonly batchId: string;
    readonly candidates: readonly DistilledCandidate[];
    readonly evidenceIds: readonly string[];
  }[];
}

export interface SemanticAssessmentRequest {
  readonly operationId: string;
  readonly statement: string;
  readonly conditions: readonly string[];
  readonly exclusions: readonly string[];
  readonly evidence: readonly LunaEvidence[];
}

export interface ConflictAssessmentRequest {
  readonly operationId: string;
  readonly proposedAssertion: string;
  readonly existingHumanMemories: readonly {
    readonly memoryId: string;
    readonly revisionId: string;
    readonly body: string;
    readonly applicabilitySummary: string;
    readonly conditions: readonly string[];
  }[];
}

export interface LunaProcessRequest {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly currentWorkingDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly standardInput: string;
  readonly timeoutMilliseconds: number;
}

export interface LunaProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export type LunaFailureCategory =
  | "authentication"
  | "invalid_model"
  | "invalid_configuration"
  | "input_too_large"
  | "rate_limited"
  | "timeout"
  | "unavailable"
  | "local_processing"
  | "schema_invalid";

export interface LunaSafeDiagnostic {
  readonly stage:
    | "invocation"
    | "output_decode"
    | "output_schema"
    | "evidence_binding"
    | "importance_validation"
    | "retention_validation"
    | "local_processing";
  readonly code: string;
  readonly path?: string;
  readonly timeoutMilliseconds?: number;
  readonly elapsedMilliseconds?: number;
  readonly inputCharacters?: number;
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
}

export class LunaInvocationError extends Error {
  public readonly category: LunaFailureCategory;
  public readonly retryable: boolean;
  public readonly diagnostic: LunaSafeDiagnostic | undefined;

  public constructor(
    category: LunaFailureCategory,
    retryable: boolean,
    message: string,
    diagnostic?: LunaSafeDiagnostic
  ) {
    super(message);
    this.name = "LunaInvocationError";
    this.category = category;
    this.retryable = retryable;
    this.diagnostic = diagnostic;
  }
}

type LunaProcessRunner = (
  request: LunaProcessRequest
) => Promise<LunaProcessResult>;

async function runLunaProcess(
  request: LunaProcessRequest
): Promise<LunaProcessResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(request.executable, [...request.arguments], {
      cwd: request.currentWorkingDirectory,
      env: request.environment,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, request.timeoutMilliseconds);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolvePromise({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut
      });
    });
    child.stdin.end(request.standardInput);
  });
}

function classifyProcessFailure(result: LunaProcessResult): LunaInvocationError {
  const stderr = result.stderr.trim();
  const explicitErrorMatch = [...stderr.matchAll(/(?:^|\n)error:/giu)].at(-1);
  const diagnostic = (
    explicitErrorMatch?.index !== undefined
      ? stderr.slice(explicitErrorMatch.index).trimStart()
      : stderr.split(/\r?\n/u).slice(-4).join("\n")
  ).toLowerCase();
  if (result.timedOut === true) {
    return new LunaInvocationError("timeout", true, "Luna invocation timed out.");
  }
  if (/input_too_large|input exceeds the maximum length|max_chars/u.test(diagnostic)) {
    return new LunaInvocationError(
      "input_too_large",
      false,
      "The Luna request exceeds the configured process input limit.",
      { stage: "invocation", code: "input_too_large" }
    );
  }
  if (/invalid_json_schema|invalid schema/u.test(diagnostic)) {
    return new LunaInvocationError(
      "invalid_configuration",
      false,
      "The Luna response schema is not supported by the configured provider."
    );
  }
  const authStatus = /\b(?:http(?:\/[\d.]+)?\s+|status(?:\s+code)?["']?\s*[:=]?\s*)(401|403)\b/u.exec(diagnostic)?.[1];
  const explicitAuthCode = authStatus === "401" ? "http_401"
    : authStatus === "403" ? "http_403"
    : /\b(?:invalid_api_key|invalid_credentials|invalid_grant)\b/u.test(diagnostic) ? "invalid_credentials"
    : /\b(?:refresh_token_reused|token_expired)\b|\b(?:log|sign)\s+in\s+again\b|\bnot\s+logged\s+in\b/u.test(diagnostic) ? "login_required"
    : undefined;
  // A transport error while refreshing a token does not prove invalid credentials.
  if (explicitAuthCode === undefined && /\b(?:econnreset|econnrefused|enotfound|eai_again|etimedout)\b|\bconnection (?:reset|refused|timed out)\b|\bdns (?:error|failed|failure)\b/u.test(diagnostic)) {
    return new LunaInvocationError("unavailable", true, "Luna connection failed.",
      { stage: "invocation", code: "connection_failed" });
  }
  if (explicitAuthCode !== undefined || /\b(?:auth(?:entication|orization)?|credentials?|unauthorized|forbidden)\b|\bauthentication_error\b/u.test(diagnostic)) {
    return new LunaInvocationError(
      "authentication",
      false,
      "Luna authentication is unavailable.",
      { stage: "invocation", code: explicitAuthCode ?? "authentication_failed" }
    );
  }
  if (/model.+(not found|invalid|unavailable)|unknown model/u.test(diagnostic)) {
    return new LunaInvocationError(
      "invalid_model",
      false,
      "The configured Luna model is invalid or unavailable."
    );
  }
  if (/config|toml|invalid option/u.test(diagnostic)) {
    return new LunaInvocationError(
      "invalid_configuration",
      false,
      "The Luna process configuration is invalid."
    );
  }
  if (/rate.?limit|too many requests|429/u.test(diagnostic)) {
    return new LunaInvocationError(
      "rate_limited",
      true,
      "Luna is rate limited."
    );
  }
  return new LunaInvocationError(
    "unavailable",
    true,
    "Luna invocation failed without a usable response.",
    { stage: "invocation", code: "process_failed" }
  );
}

export interface CodexLunaAdapterOptions {
  readonly codexExecutable: string;
  readonly codexHome: string;
  readonly isolatedHome?: string;
  readonly temporaryRoot: string;
  readonly timeoutMilliseconds?: number;
  readonly runProcess?: LunaProcessRunner;
}

export class CodexLunaAdapter {
  readonly #options: CodexLunaAdapterOptions;

  public constructor(options: CodexLunaAdapterOptions) {
    this.#options = options;
  }

  async #disabledSkillConfiguration(): Promise<string> {
    const skillFiles: string[] = [];
    for (const root of [join(this.#options.codexHome, "skills"), "/etc/codex/skills"]) {
      let entries: string[];
      try {
        entries = await readdir(root, { recursive: true, encoding: "utf8" });
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ) continue;
        throw error;
      }
      for (const entry of entries) {
        if (basename(entry) === "SKILL.md") skillFiles.push(join(root, entry));
      }
    }
    const items = [...new Set(skillFiles)].sort().map((path) =>
      `{path=${JSON.stringify(path)},enabled=false}`
    );
    return `skills.config=[${items.join(",")}]`;
  }

  public async distillBatch(
    request: DistillBatchRequest
  ): Promise<DistillationOutput> {
    const aliasByEvidenceId = new Map(
      request.evidence.map((item, index) => [item.evidenceId, `e${String(index + 1)}`])
    );
    const evidenceIdByAlias = new Map(
      [...aliasByEvidenceId].map(([evidenceId, alias]) => [alias, evidenceId])
    );
    const aliasedOutput = await this.#invokeStructured(
      "distillation-output.schema.json",
      distillationOutputJsonSchema,
      {
        schemaVersion: 1,
        promptVersion: 7,
        task: "distill_memory_candidates",
        rules: [
          ...retentionValueRules,
          "Use only supplied evidence.",
          "Preserve scope, certainty, conditions, exclusions, and negations.",
          "Split mixed evidence into atomic clauses before classifying retention and never attach a transient observation to a durable rule.",
          "Return only long_term or project_phase clauses as Candidates.",
          "Summarize only memory-shaped clauses that you explicitly considered and rejected; do not count unconsidered input or pure tool noise.",
          "rejectionSummary is considered-rejection coverage only: it is non-exhaustive and must never be treated as recall evidence.",
          "Use no_memory for exact run IDs, timestamps, backup paths, current branch state, completed action inventories, operational probes, and exact-response checks unless the clause independently states a durable recovery contract.",
          "Use session_only for task-local instructions, temporary progress or state, and facts directly rediscoverable from the current workspace unless the clause states a stable reusable rule or costly non-obvious project fact.",
          "Use uncertain when the supplied evidence does not justify a durable conclusion.",
          "Use source_echo when a clause only restates supplied instructions, specifications, or prior memory without a newly learned conclusion, correction, or applicability fact.",
          "Classify every retained clause independently and explain one concrete future reuse scenario.",
          "Use long_term for knowledge expected to remain useful beyond the current task, including project-specific knowledge reused across future sessions.",
          "Project-specific knowledge is long_term when it is expected to remain useful across future sessions; use project_phase only when evidence explicitly binds it to a finite migration, feature, incident, experiment, or release phase. A possible future invalidation condition alone does not make knowledge project_phase.",
          memoryCategoryPromptInstruction,
          "Evidence identities are short aliases. Copy only exact supplied aliases.",
          "Cite evidenceIds for every candidate.",
          "Return at most one importance reason for each tag; MemStore derives importance tags from these reasons.",
          "Do not execute commands or request more context."
        ],
        request: {
          ...request,
          evidence: request.evidence.map((item) => ({
            ...item,
            evidenceId: aliasByEvidenceId.get(item.evidenceId)
          }))
        }
      },
      distillationWireOutputSchema
    );
    const originalEvidenceIds = new Set(request.evidence.map((item) => item.evidenceId));
    const resolveEvidence = (value: string): string | undefined =>
      evidenceIdByAlias.get(value) ?? (originalEvidenceIds.has(value) ? value : undefined);
    const restore = (value: string): string => {
      const evidenceId = resolveEvidence(value);
      if (evidenceId === undefined) {
        throw new LunaInvocationError(
          "schema_invalid",
          true,
          "Luna structured output cites unavailable evidence.",
          { stage: "evidence_binding", code: "unknown_evidence_alias" }
        );
      }
      return evidenceId;
    };
    const output = distillationOutputSchema.parse({
      ...aliasedOutput,
      candidates: aliasedOutput.candidates.map((candidate) => ({
        ...candidate,
        evidenceIds: candidate.evidenceIds.map(restore),
        importanceReasons: candidate.importanceReasons.map((reason) => ({
          ...reason,
          evidenceIds: reason.evidenceIds.map(restore)
        }))
      })),
      rejectionSummary: normalizeRejectionSummary({
        ...aliasedOutput.rejectionSummary,
        samples: aliasedOutput.rejectionSummary.samples.flatMap((sample) => {
          const evidenceIds = sample.evidenceIds.flatMap((value) => {
            const evidenceId = resolveEvidence(value);
            return evidenceId === undefined ? [] : [evidenceId];
          });
          return evidenceIds.length === 0 ? [] : [{ ...sample, evidenceIds }];
        })
      })
    });
    requireKnownEvidenceIds(
      output.candidates.flatMap((candidate) => candidate.evidenceIds),
      request.evidence.map((item) => item.evidenceId),
      false
    );
    requireValidImportanceReasons(
      output.candidates,
      request.evidence.map((item) => item.evidenceId)
    );
    requireKnownEvidenceIds(
      output.rejectionSummary.samples.flatMap((sample) => sample.evidenceIds),
      request.evidence.map((item) => item.evidenceId),
      false
    );
    return output;
  }

  public async generateCompacts(request: {
    readonly operationId: string;
    readonly memories: readonly CompactGenerationMemory[];
  }): Promise<z.infer<typeof compactGenerationOutputSchema>> {
    const aliasByMemoryId = new Map(
      request.memories.map((memory, index) => [memory.memoryId, `m${String(index + 1)}`])
    );
    const memoryIdByAlias = new Map(
      [...aliasByMemoryId].map(([memoryId, alias]) => [alias, memoryId])
    );
    let aliasedOutput = await this.#invokeStructured(
      "compact-generation-output.schema.json",
      compactGenerationOutputJsonSchema,
      {
        schemaVersion: 1,
        promptVersion: 5,
        task: "generate_compact_memory_representations",
        rules: [
          "Create one independently understandable compact representation for each supplied Memory.",
          "Name the system, repository or tool the Memory is about, so the compact is understood without its body.",
          "Preserve the core claim, certainty, scope, applicability, and meaning-changing conditions, exclusions and negations.",
          "A body longer than about 150 tokens gets a summary card: what the Memory covers and when it applies, plus at most two critical constraints. Leave lists, examples, dates, paths, command options and values to the body, which agents read in full on request (ADR-0155). A list that says which cases or systems the Memory applies to is its applicability: name those cases briefly.",
          "Keep versions, thresholds, commands and paths only when they are the point of a short Memory.",
          "A Memory with kind document is a reference document: write an index card naming the document, what it covers (its main topics or sections) and when an agent should read it. Do not restate its rules or details.",
          "Do not add facts, broaden applicability, resolve uncertainty, or turn time-bound status into a timeless fact.",
          "Aim for at most 60 o200k-style rendered tokens per compact (about 60 Chinese characters); 96 rendered tokens is an absolute hard limit.",
          "A Memory with rejectedDraft had that compact judged lossy by an independent assessor; rejectedDraft.reasonCode lists every reason given so far, separated by semicolons. Write a new compact that keeps what the draft got right and restores what each reason names, under the same rules and token limit (ADR-0160).",
          "Copy each supplied Memory identity exactly and return every supplied Memory once.",
          "Do not execute commands or request more context."
        ],
        request: {
          ...request,
          memories: request.memories.map((memory) => ({
            ...memory,
            memoryId: z.string().parse(aliasByMemoryId.get(memory.memoryId))
          }))
        }
      },
      compactGenerationOutputSchema
    );
    const overlong = aliasedOutput.items.flatMap((item) => {
      const renderedTokenCount = compactTokenizer.encode(item.compactText.trim()).length;
      return renderedTokenCount > compactHardTokenLimit
        ? [{ ...item, renderedTokenCount }]
        : [];
    });
    if (overlong.length > 0) {
      const overlongAliases = overlong.map((item) => item.memoryId);
      const sourceByAlias = new Map(request.memories.map((memory) => [
        z.string().parse(aliasByMemoryId.get(memory.memoryId)),
        memory
      ]));
      const repaired = await this.#invokeStructured(
        "compact-generation-output.schema.json",
        compactGenerationOutputJsonSchema,
        {
          schemaVersion: 1,
          promptVersion: 1,
          task: "repair_overlong_compact_memory_representations",
          rules: [
            "Rewrite only the supplied overlong compact drafts.",
            "Write a summary card: name the system, say what the Memory covers and when it applies, keep the core claim and meaning-changing conditions, exclusions and negations, and drop lists, examples, dates, paths, command options and values, which the body keeps (ADR-0155).",
            "Aim for at most 60 o200k-style rendered tokens (about 60 Chinese characters); 96 rendered tokens is an absolute hard limit.",
            "Copy each supplied short Memory identity exactly and return every supplied Memory once.",
            "Do not execute commands or request more context."
          ],
          request: {
            operationId: request.operationId,
            memories: overlong.map((item) => ({
              ...z.object({
                revisionId: z.string(),
                body: z.string(),
                applicability: z.unknown(),
                semanticContract: z.unknown()
              }).parse(sourceByAlias.get(item.memoryId)),
              memoryId: item.memoryId,
              draftCompactText: item.compactText,
              renderedTokenCount: item.renderedTokenCount
            }))
          }
        },
        compactGenerationOutputSchema
      );
      requireExactMemoryIds(
        repaired.items.map((item) => item.memoryId),
        overlongAliases
      );
      const repairedByAlias = new Map(
        repaired.items.map((item) => [item.memoryId, item.compactText])
      );
      aliasedOutput = compactGenerationOutputSchema.parse({
        ...aliasedOutput,
        items: aliasedOutput.items.map((item) => ({
          ...item,
          compactText: repairedByAlias.get(item.memoryId) ?? item.compactText
        }))
      });
    }
    const output = compactGenerationOutputSchema.parse({
      ...aliasedOutput,
      items: aliasedOutput.items.map((item) => ({
        ...item,
        memoryId: restoreMemoryId(item.memoryId, memoryIdByAlias)
      }))
    });
    requireExactMemoryIds(
      output.items.map((item) => item.memoryId),
      request.memories.map((memory) => memory.memoryId)
    );
    return output;
  }

  public async validateCompacts(request: {
    readonly operationId: string;
    readonly memories: readonly CompactValidationMemory[];
  }): Promise<z.infer<typeof compactValidationOutputSchema>> {
    const aliasByMemoryId = new Map(
      request.memories.map((memory, index) => [memory.memoryId, `m${String(index + 1)}`])
    );
    const memoryIdByAlias = new Map(
      [...aliasByMemoryId].map(([memoryId, alias]) => [alias, memoryId])
    );
    const aliasedOutput = await this.#invokeStructured(
      "compact-validation-output.schema.json",
      compactValidationOutputJsonSchema,
      {
        schemaVersion: 1,
        promptVersion: 3,
        task: "validate_compact_memory_fidelity",
        rules: [
          "Act only as an independent fidelity assessor; do not rewrite the proposed compact text.",
          "Use preserves only when the compact retains the core claim, original certainty, applicability, and every meaning-changing condition, exclusion, negation, and state boundary.",
          "The compact is a summary: agents read the full body on request (ADR-0155). Steps, commands, paths, versions and thresholds may be left to the body when the compact neither misstates nor contradicts them; any it does state must be exact.",
          "For a Memory with kind document, the compact is an index card: preserves means it identifies the document and describes its coverage and use without misstating it; it need not carry the document's rules (ADR-0156).",
          "Use lossy when meaning is omitted, broadened, contradicted, or added; use uncertain when the supplied contract is insufficient to decide.",
          "Return a bounded reasonCode, copy each supplied Memory identity exactly, and return every supplied Memory once.",
          "Do not execute commands or request more context."
        ],
        request: {
          ...request,
          memories: request.memories.map((memory) => ({
            ...memory,
            memoryId: z.string().parse(aliasByMemoryId.get(memory.memoryId))
          }))
        }
      },
      compactValidationOutputSchema
    );
    const output = compactValidationOutputSchema.parse({
      ...aliasedOutput,
      items: aliasedOutput.items.map((item) => ({
        ...item,
        memoryId: restoreMemoryId(item.memoryId, memoryIdByAlias)
      }))
    });
    requireExactMemoryIds(
      output.items.map((item) => item.memoryId),
      request.memories.map((memory) => memory.memoryId)
    );
    return output;
  }

  public async assessDuplicateClusters(request: {
    readonly operationId: string;
    readonly clusters: readonly DuplicateClusterInput[];
  }): Promise<z.infer<typeof duplicateAssessmentOutputSchema>> {
    const output = await this.#invokeStructured(
      "duplicate-assessment-output.schema.json",
      duplicateAssessmentOutputJsonSchema,
      {
        schemaVersion: 1,
        promptVersion: 1,
        task: "assess_memory_duplicate_clusters",
        rules: [
          "Compare only the supplied Agent-derived Memory pair in each precomputed cluster.",
          "Scope and applicability are immutable gates; do not propose equivalence across different scope or applicability.",
          "Use equivalent only for the same durable claim and material conditions; use subsumption only when one side preserves every claim and condition of the other without broadening it.",
          "Use conflicts for materially incompatible claims, unrelated for a false-positive cluster, and uncertain when evidence is insufficient.",
          "Do not rewrite, merge, archive, supersede, or execute commands.",
          "Copy every supplied cluster identity exactly once and return only a bounded reasonCode."
        ],
        request
      },
      duplicateAssessmentOutputSchema
    );
    requireExactMemoryIds(
      output.items.map((item) => item.clusterId),
      request.clusters.map((cluster) => cluster.clusterId)
    );
    return output;
  }

  public async consolidateSession(
    request: ConsolidateSessionRequest
  ): Promise<ConsolidationOutput> {
    return this.#consolidateSession(request, 0);
  }

  async #consolidateSession(
    request: ConsolidateSessionRequest,
    level: number
  ): Promise<ConsolidationOutput> {
    const maximumRequestCharacters = 900_000;
    if (JSON.stringify(request).length > maximumRequestCharacters) {
      if (level >= 8) {
        throw new LunaInvocationError(
          "input_too_large",
          false,
          "Luna consolidation could not be reduced below the process input limit.",
          { stage: "invocation", code: "input_too_large" }
        );
      }
      const groups: Array<typeof request.batchResults> = [];
      let current: typeof request.batchResults = [];
      for (const batch of request.batchResults) {
        const next = [...current, batch];
        const nextRequest = { ...request, batchResults: next };
        if (current.length > 0 && JSON.stringify(nextRequest).length > maximumRequestCharacters) {
          groups.push(current);
          current = [batch];
        } else {
          current = next;
        }
      }
      if (current.length > 0) groups.push(current);
      if (groups.length <= 1) {
        throw new LunaInvocationError(
          "input_too_large",
          false,
          "One Luna consolidation Batch exceeds the process input limit.",
          { stage: "invocation", code: "input_too_large" }
        );
      }
      const partialResults: Array<ConsolidateSessionRequest["batchResults"][number]> = [];
      const partialSummaries: Array<ConsolidationOutput["consolidationSummary"]> = [];
      for (const [index, group] of groups.entries()) {
        const output = await this.#consolidateSession(
          { ...request, batchResults: group },
          level + 1
        );
        partialSummaries.push(output.consolidationSummary);
        partialResults.push({
          batchId: `${request.operationId}:level-${String(level)}:part-${String(index)}`,
          candidates: output.candidates,
          evidenceIds: [...new Set(output.candidates.flatMap((candidate) => [
            ...candidate.evidenceIds,
            ...candidate.importanceReasons.flatMap((reason) => reason.evidenceIds)
          ]))]
        });
      }
      const finalOutput = await this.#consolidateSession(
        { ...request, batchResults: partialResults },
        level + 1
      );
      return {
        ...finalOutput,
        consolidationSummary: mergeConsolidationSummaries([
          ...partialSummaries,
          finalOutput.consolidationSummary
        ])
      };
    }
    const availableEvidenceIds = [
      ...new Set(request.batchResults.flatMap((batch) => batch.evidenceIds))
    ];
    const aliasByEvidenceId = new Map(
      availableEvidenceIds.map((evidenceId, index) => [evidenceId, `e${String(index + 1)}`])
    );
    const evidenceIdByAlias = new Map(
      [...aliasByEvidenceId].map(([evidenceId, alias]) => [alias, evidenceId])
    );
    const alias = (evidenceId: string): string => {
      const value = aliasByEvidenceId.get(evidenceId);
      if (value === undefined) {
        throw new LunaInvocationError(
          "schema_invalid",
          true,
          "A structured Batch result contains an unavailable evidence identity.",
          { stage: "evidence_binding", code: "unknown_batch_evidence" }
        );
      }
      return value;
    };
    const aliasedRequest = {
      ...request,
      batchResults: request.batchResults.map((batch) => ({
        ...batch,
        evidenceIds: batch.evidenceIds.map(alias),
        candidates: batch.candidates.map((candidate) => ({
          ...candidate,
          evidenceIds: candidate.evidenceIds.map(alias),
          importanceReasons: candidate.importanceReasons.map((reason) => ({
            ...reason,
            evidenceIds: reason.evidenceIds.map(alias)
          }))
        }))
      }))
    };
    const aliasedOutput = await this.#invokeStructured(
      "consolidation-output.schema.json",
      consolidationOutputJsonSchema,
      {
        schemaVersion: 1,
        promptVersion: 7,
        task: "consolidate_session_candidates",
        rules: [
          ...retentionValueRules,
          "Use only structured Batch results and their evidence identities.",
          "Input Candidates have already passed Batch admission; do not reconstruct omitted or rejected clauses.",
          "Keep input clauses atomic and return only long_term or project_phase clauses as Candidates.",
          "Preserve the strictest supplied retentionDecision and never upgrade project_phase to long_term.",
          "Report dedup, source_echo, and downgrade dispositions only in consolidationSummary; do not return disposed clauses as Candidates.",
          "Count only dispositions you explicitly made, keep at most two samples per action, and cite exact supplied evidence aliases for every sample.",
          "Use source_echo when a clause only repeats supplied instructions, specifications, or prior memory without a newly learned conclusion, correction, or applicability fact.",
          "Project-specific knowledge is long_term when it is expected to remain useful across future sessions; use project_phase only when evidence explicitly binds it to a finite migration, feature, incident, experiment, or release phase. A possible future invalidation condition alone does not make knowledge project_phase.",
          "Evidence identities are short aliases. Copy only exact supplied aliases.",
          "Do not infer from raw transcripts or execute commands.",
          "Preserve material conditions, exclusions, certainty, and negations.",
          memoryCategoryPromptInstruction,
          "Return at most one importance reason for each tag; MemStore derives importance tags from these reasons.",
          "Deduplicate without broadening claims."
        ],
        request: aliasedRequest
      },
      consolidationWireOutputSchema,
      300_000
    );
    const resolveEvidence = (evidenceAlias: string): string | undefined =>
      evidenceIdByAlias.get(evidenceAlias);
    const restore = (evidenceAlias: string): string => {
      const evidenceId = resolveEvidence(evidenceAlias);
      if (evidenceId === undefined) {
        throw new LunaInvocationError(
          "schema_invalid",
          true,
          "Luna structured output cites unavailable evidence.",
          { stage: "evidence_binding", code: "unknown_evidence_alias" }
        );
      }
      return evidenceId;
    };
    const modelOutput = consolidationOutputSchema.parse({
      ...aliasedOutput,
      candidates: aliasedOutput.candidates.map((candidate) => ({
        ...candidate,
        evidenceIds: candidate.evidenceIds.map(restore),
        importanceReasons: candidate.importanceReasons.map((reason) => ({
          ...reason,
          evidenceIds: reason.evidenceIds.map(restore)
        }))
      })),
      consolidationSummary: normalizeConsolidationSummary({
        ...aliasedOutput.consolidationSummary,
        samples: aliasedOutput.consolidationSummary.samples.flatMap((sample) => {
          const evidenceIds = sample.evidenceIds.flatMap((value) => {
            const evidenceId = resolveEvidence(value);
            return evidenceId === undefined ? [] : [evidenceId];
          });
          return evidenceIds.length === 0 ? [] : [{ ...sample, evidenceIds }];
        })
      })
    });
    const retentionClamped = clampRetentionUpgrades(
      modelOutput.candidates,
      request.batchResults
    );
    const output = consolidationOutputSchema.parse({
      ...modelOutput,
      candidates: retentionClamped.candidates,
      consolidationSummary: mergeConsolidationSummaries([
        modelOutput.consolidationSummary,
        retentionClamped.summary
      ])
    });
    requireKnownEvidenceIds(
      output.candidates.flatMap((candidate) => candidate.evidenceIds),
      availableEvidenceIds,
      false
    );
    requireValidImportanceReasons(
      output.candidates,
      availableEvidenceIds
    );
    requireKnownEvidenceIds(
      output.consolidationSummary.samples.flatMap((sample) => sample.evidenceIds),
      availableEvidenceIds,
      false
    );
    return output;
  }

  public async assessCandidateSemantics(
    request: SemanticAssessmentRequest
  ): Promise<SemanticAssessmentOutput> {
    // Leave room for the fixed prompt envelope below the 1 MiB process input limit.
    const maximumRequestCharacters = 1_000_000;
    if (JSON.stringify(request).length <= maximumRequestCharacters) {
      return this.#assessCandidateSemanticsPage(request);
    }
    const pages: LunaEvidence[][] = [];
    let current: LunaEvidence[] = [];
    for (const evidence of request.evidence) {
      if (JSON.stringify({ ...request, evidence: [evidence] }).length > maximumRequestCharacters) {
        throw new LunaInvocationError("input_too_large", false,
          "One semantic assessment evidence item exceeds the process input limit.",
          { stage: "invocation", code: "input_too_large" });
      }
      const next = [...current, evidence];
      if (JSON.stringify({ ...request, evidence: next }).length > maximumRequestCharacters) {
        pages.push(current);
        current = [evidence];
      } else {
        current = next;
      }
    }
    if (current.length > 0) pages.push(current);
    if (pages.length === 0) {
      throw new LunaInvocationError("input_too_large", false,
        "The semantic assessment claim exceeds the process input limit.",
        { stage: "invocation", code: "input_too_large" });
    }
    const outputs: SemanticAssessmentOutput[] = [];
    const deadline = performance.now() + (this.#options.timeoutMilliseconds ?? 120_000);
    for (const evidence of pages) {
      outputs.push(await this.#assessCandidateSemanticsPage({ ...request, evidence }, deadline));
    }
    const first = outputs[0];
    if (first === undefined) throw new Error("Semantic assessment has no pages.");
    // Partial context cannot establish consensus. Persist a result only after every
    // complete-evidence page succeeds; disagreement remains unconfirmed.
    return semanticAssessmentOutputSchema.parse({
      schemaVersion: 1,
      kind: "semantic_assessment",
      state: outputs.every(output => output.state === first.state) ? first.state : "insufficient_evidence",
      durabilityDisposition: outputs.every(output => output.durabilityDisposition === first.durabilityDisposition)
        ? first.durabilityDisposition ?? "uncertain" : "uncertain",
      evidenceIds: [...new Set(outputs.flatMap(output => output.evidenceIds))]
    });
  }

  async #assessCandidateSemanticsPage(
    request: SemanticAssessmentRequest,
    deadline?: number
  ): Promise<SemanticAssessmentOutput> {
    const aliasByEvidenceId = new Map(
      request.evidence.map((item, index) => [item.evidenceId, `e${String(index + 1)}`])
    );
    const evidenceIdByAlias = new Map(
      [...aliasByEvidenceId].map(([evidenceId, alias]) => [alias, evidenceId])
    );
    const aliasedOutput = await this.#invokeStructured(
      "semantic-assessment-output.schema.json",
      semanticAssessmentOutputJsonSchema,
      {
        schemaVersion: 1,
        promptVersion: 3,
        task: "assess_candidate_semantics",
        rules: [
          "Use only supplied evidence.",
          "Return a bounded support state and cite only supplied evidenceIds.",
          "Evidence identities are short aliases. Copy only exact supplied aliases.",
          "Classify durability independently: durable is reusable beyond the current task; task_local is only an instruction for the current task; transient is temporary progress or state; no_retention applies when evidence says not to retain the content; uncertain means durability is not established.",
          "Operational probes and exact-response checks are task_local unless evidence explicitly establishes a reusable rule.",
          "Missing evidence is insufficient_evidence, never approval.",
          "Do not execute commands or invent verification results."
        ],
        request: {
          ...request,
          evidence: request.evidence.map((item) => ({
            ...item,
            evidenceId: aliasByEvidenceId.get(item.evidenceId)
          }))
        }
      },
      semanticAssessmentOutputSchema,
      undefined,
      deadline
    );
    const originalEvidenceIds = new Set(request.evidence.map((item) => item.evidenceId));
    const restore = (value: string): string => {
      const evidenceId = evidenceIdByAlias.get(value) ?? (
        originalEvidenceIds.has(value) ? value : undefined
      );
      if (evidenceId === undefined) {
        throw new LunaInvocationError(
          "schema_invalid",
          true,
          "Luna structured output cites unavailable evidence.",
          { stage: "evidence_binding", code: "unknown_evidence_alias" }
        );
      }
      return evidenceId;
    };
    const output = semanticAssessmentOutputSchema.parse({
      ...aliasedOutput,
      evidenceIds: aliasedOutput.evidenceIds.map(restore)
    });
    requireKnownEvidenceIds(
      output.evidenceIds,
      request.evidence.map((item) => item.evidenceId),
      output.state === "supported"
    );
    return output;
  }

  public async assessHumanConflict(
    request: ConflictAssessmentRequest
  ): Promise<ConflictAssessmentOutput> {
    const output = await this.#invokeStructured(
      "conflict-assessment-output.schema.json",
      conflictAssessmentOutputJsonSchema,
      {
        schemaVersion: 1,
        promptVersion: 1,
        task: "assess_human_memory_conflict",
        rules: [
          "Compare only the exact supplied Human assertions and applicability.",
          "Do not rewrite either assertion or infer replacement intent.",
          "Cite only supplied Memory identities.",
          "Use uncertain when applicability is insufficient to decide."
        ],
        request
      },
      conflictAssessmentOutputSchema
    );
    requireKnownEvidenceIds(
      output.conflictingMemoryIds,
      request.existingHumanMemories.map((item) => item.memoryId),
      output.state === "material_conflict"
    );
    return output;
  }

  public async reviewPage(
    request: GovernancePageRequest
  ): Promise<GovernancePageReview> {
    const requestedRetentionIds = new Set((request.retentionTargets ?? []).map(target => target.memoryId));
    // One fixed field per target prevents repeated IDs; null preserves unknowns.
    const outputJsonSchema = {
      ...governanceOutputJsonSchema,
      $defs: { retentionValue: z.toJSONSchema(retentionValueSchema) },
      properties: {
        ...governanceOutputJsonSchema.properties,
        retentionAssessments: {
          type: "object", additionalProperties: false, required: [...requestedRetentionIds],
          properties: Object.fromEntries([...requestedRetentionIds].map(id => [id, {
            anyOf: [{ $ref: "#/$defs/retentionValue" }, { type: "null" }]
          }]))
        }
      }
    };
    const wireReview = await this.#invokeStructured(
      "governance-page-output.schema.json",
      outputJsonSchema,
      {
        schemaVersion: 1,
        promptVersion: 7,
        task: "review_memory_governance_page",
        rules: [
          ...retentionValueRules,
          "Return retentionAssessments as an object keyed by exactly the memoryIds in request.retentionTargets, using the already supplied Memory text. Return an empty object when there are no targets. Do not re-evaluate cached or Human memories. Retention priority is independent of governance actions and cannot authorize archival.",
          "Fill each fixed retention field once with its assessment or null when uncertain. Do not return an array or repeat identities. Null assessments remain unknown and are not evidence of low value.",
          "Use only the frozen Memory revisions and audit signals supplied in this page.",
          "Never propose an Agent action against Human-authored Memory. A Review Suggestion requires a concrete new contradictory or changed fact; missing repository corroboration does not require human reconfirmation.",
          "Archive Agent-derived Memory when its own body and provenance establish that it is an operational probe, exact-response check, temporary progress or current run state rather than reusable knowledge; cite those supplied fields as evidence.",
          "A report listing checks completed and checks not yet executed for one configuration/run is transient_progress when it contains no reusable method, constraint or confirmed incompatibility. An unfinished verification is not a durable failure diagnosis. An applicability clause such as until validation completes does not by itself give such a progress report durable value.",
          "Do not preserve a time-bound status as a timeless fact. Distinguish one-off execution progress from reusable conditional architecture, configuration, versions, ports and constraints. The words current or currently never establish transience. Preserve mixed progress plus durable obligations rather than archiving the whole Memory.",
          "Use mark_review_due only when another supplied Memory provides a concrete changed fact or contradiction affecting this claim. Possible future changes, age, version numbers, missing verification, scan count or zero retrieval are insufficient. Without new evidence retain the existing state. Never mark an existing review_due again.",
          "Every archive, supersede, mark_review_due and Review Suggestion requires exactly one matching decisionEvidence record with targetMemoryId, kind, basis, remainingDurableValue, and exact body quotes bound to supplied memoryId/revisionId. Do not invent references or quote applicability as body.",
          "Archive basis transient_progress requires no remaining durable value and a quote from the target proving a one-off probe/check/progress report. Conditional architecture is still durable. Archive basis explicit_retirement requires a quote from another same-scope Memory explicitly withdrawing or retiring the claim, with no remaining durable value.",
          "Supersede basis reviewed_successor requires a current reviewedDuplicateClusters or exactDuplicateGroups match and preserved_by_successor value. mark_review_due and Review Suggestions require concrete_change with a quote from another same-scope Memory. A merely similar or unrelated quote is not evidence of change. Explain in reason what changed and what durable conditions remain.",
          "Monthly full scans use the same evidence threshold as weekly scans. Audit counts, repeated reviews and model health do not establish that an individual claim is obsolete. Do not create reminders merely because Human knowledge cannot be verified from code.",
          "Prefer one condition-preserving successor when Agent-derived Memories in the same scope and applicability materially duplicate each other; supersede weaker duplicates without broadening the retained claim.",
          "For non-exact semantic duplicate, subsumption, or conflict decisions, act only when auditSignals includes a current reviewedDuplicateClusters entry; do not infer a cluster from similarity alone.",
          "Otherwise archive or supersede Agent-derived Memory only with stronger traceable evidence while preserving scope and applicability.",
          "Age, zero retrieval, or low model importance alone never authorizes archival. Archive only when supplied evidence establishes semantic obsolescence, transient or invalid content, or an explicitly reviewed successor.",
          "Preserve durable workflows, failure and recovery knowledge, constraints, negations, safety rules, architecture and API contracts, and expensive-to-rediscover knowledge even when they were not recently selected.",
          "Relationship actions do not require a reviewed duplicate cluster. When the supplied Memory bodies directly establish that one durable claim supports, extends, or qualifies another, add a relationship using only identities in the frozen run.",
          "Relationships must cite supplied body or provenance evidence; never create one from embedding similarity, category proximity, or topical resemblance alone.",
          "A future purge item records an obligation only; it does not authorize deletion.",
          "Do not change schedules, ranking, scope, model configuration, safety policy, or execute commands.",
          "Keep summaries factual and bounded. Missing evidence means no action."
        ],
        request
      },
      governanceOutputSchema.extend({ retentionAssessments: z.record(z.string(), retentionValueSchema.nullable()).optional() })
    );
    // Keep the persisted/public review contract compatible with older checkpoints.
    const review = {
      ...wireReview,
      retentionAssessments: Object.entries(wireReview.retentionAssessments ?? {}).flatMap(([memoryId, value]) =>
        value === null ? [] : [{ ...value, memoryId }])
    };
    const seenRetentionIds = new Set<string>();
    for (const [index, item] of review.retentionAssessments.entries()) {
      const code = seenRetentionIds.has(item.memoryId) ? "duplicate_retention_target"
        : !requestedRetentionIds.has(item.memoryId) ? "unrequested_retention_target"
        : !request.memories.some(memory => memory.memoryId === item.memoryId && memory.authority === "agent_derived")
          ? "invalid_retention_authority" : undefined;
      if (code !== undefined) {
        throw new LunaInvocationError("schema_invalid", true, "Retention assessment cites an unavailable target.", {
          stage: "retention_validation", code, path: `retentionAssessments.${String(index)}.memoryId`
        });
      }
      seenRetentionIds.add(item.memoryId);
    }
    return enforceGovernanceDecisionPolicy(request, review);
  }

  async #invokeStructured<Output>(
    schemaFilename: string,
    outputJsonSchema: unknown,
    prompt: unknown,
    outputSchema: z.ZodType<Output>,
    timeoutMilliseconds = 120_000,
    deadline?: number
  ): Promise<Output> {
    await mkdir(this.#options.temporaryRoot, { recursive: true, mode: 0o700 });
    const isolatedHome = this.#options.isolatedHome ?? join(
      this.#options.temporaryRoot,
      "luna-home"
    );
    await mkdir(isolatedHome, { recursive: true, mode: 0o700 });
    await chmod(isolatedHome, 0o700);
    const disabledSkillConfiguration = await this.#disabledSkillConfiguration();
    const isolatedDirectory = await mkdtemp(
      join(this.#options.temporaryRoot, "memstore-luna-")
    );
    const schemaPath = join(isolatedDirectory, schemaFilename);
    await writeFile(
      schemaPath,
      `${JSON.stringify(outputJsonSchema, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 }
    );
    try {
      const inheritedEnvironment = Object.fromEntries(
        ["PATH", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"]
          .flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]])
      );
      const lunaPath = process.env.PATH === undefined
        ? dirname(process.execPath)
        : `${dirname(process.execPath)}:${process.env.PATH}`;
      const invocationStartedAt = performance.now();
      const standardInput = JSON.stringify(prompt);
      const configuredTimeoutMilliseconds = this.#options.timeoutMilliseconds ?? timeoutMilliseconds;
      const processTimeoutMilliseconds = deadline === undefined ? configuredTimeoutMilliseconds
        : Math.min(configuredTimeoutMilliseconds, Math.floor(deadline - performance.now()));
      if (processTimeoutMilliseconds <= 0) {
        throw new LunaInvocationError("timeout", true, "Luna assessment deadline exhausted between pages.",
          { stage: "invocation", code: "process_deadline_exceeded", timeoutMilliseconds: configuredTimeoutMilliseconds });
      }
      const result = await (this.#options.runProcess ?? runLunaProcess)({
        executable: this.#options.codexExecutable,
        arguments: [
          "exec",
          "--strict-config",
          "-c",
          disabledSkillConfiguration,
          "-c",
          'service_tier="default"',
          "-c",
          'model_reasoning_effort="medium"',
          "--model",
          lunaModelIdentity,
          ...codexSessionArguments(this.#options.codexHome),
          "--sandbox",
          "read-only",
          "--disable",
          "shell_tool",
          "--disable",
          "unified_exec",
          "--disable",
          "code_mode_host",
          "--disable",
          "apps",
          "--disable",
          "browser_use",
          "--disable",
          "plugins",
          "--disable",
          "multi_agent",
          "--disable",
          "image_generation",
          "--disable",
          "in_app_browser",
          "--disable",
          "browser_use_external",
          "--disable",
          "browser_use_full_cdp_access",
          "--disable",
          "memories",
          "--skip-git-repo-check",
          "--ignore-user-config",
          "--ignore-rules",
          "--color",
          "never",
          "--output-schema",
          schemaPath,
          "--cd",
          isolatedDirectory,
          "-"
        ],
        currentWorkingDirectory: isolatedDirectory,
        environment: {
          ...inheritedEnvironment,
          HOME: isolatedHome,
          PATH: lunaPath,
          CODEX_HOME: this.#options.codexHome
        },
        standardInput,
        timeoutMilliseconds: processTimeoutMilliseconds
      });
      if (result.timedOut === true) {
        throw new LunaInvocationError("timeout", true, "Luna invocation timed out.", {
          stage: "invocation", code: "process_deadline_exceeded",
          timeoutMilliseconds: processTimeoutMilliseconds,
          elapsedMilliseconds: Math.max(0, Math.round(performance.now() - invocationStartedAt)),
          inputCharacters: standardInput.length,
          stdoutBytes: Buffer.byteLength(result.stdout),
          stderrBytes: Buffer.byteLength(result.stderr)
        });
      }
      if (result.exitCode !== 0) throw classifyProcessFailure(result);
      let decoded: unknown;
      try {
        decoded = JSON.parse(result.stdout) as unknown;
      } catch {
        throw new LunaInvocationError(
          "schema_invalid",
          true,
          "Luna returned invalid JSON output.",
          { stage: "output_decode", code: "invalid_json" }
        );
      }
      const parsedOutput = outputSchema.safeParse(decoded);
      if (!parsedOutput.success) {
        const firstIssue = parsedOutput.error.issues[0];
        throw new LunaInvocationError(
          "schema_invalid",
          true,
          "Luna returned output that does not match the required schema.",
          {
            stage: "output_schema",
            code: firstIssue?.code ?? "schema_mismatch",
            ...(firstIssue === undefined || firstIssue.path.length === 0
              ? {}
              : { path: firstIssue.path.join(".") })
          }
        );
      }
      return parsedOutput.data;
    } finally {
      await rm(isolatedDirectory, { recursive: true, force: true });
    }
  }
}

function requireKnownEvidenceIds(
  citedEvidenceIds: readonly string[],
  availableEvidenceIds: readonly string[],
  requireCitation: boolean
): void {
  const available = new Set(availableEvidenceIds);
  if (
    (requireCitation && citedEvidenceIds.length === 0) ||
    citedEvidenceIds.some((evidenceId) => !available.has(evidenceId))
  ) {
    throw new LunaInvocationError(
      "schema_invalid",
      true,
      "Luna structured output cites unavailable evidence.",
      { stage: "evidence_binding", code: "unknown_evidence_id" }
    );
  }
}

function restoreMemoryId(
  alias: string,
  memoryIdByAlias: ReadonlyMap<string, string>
): string {
  const memoryId = memoryIdByAlias.get(alias);
  if (memoryId === undefined) {
    throw new LunaInvocationError(
      "schema_invalid",
      true,
      "Luna compact work returned an unavailable Memory alias.",
      { stage: "evidence_binding", code: "unknown_memory_alias" }
    );
  }
  return memoryId;
}

function requireExactMemoryIds(
  returnedMemoryIds: readonly string[],
  requestedMemoryIds: readonly string[]
): void {
  const returned = [...returnedMemoryIds].sort();
  const requested = [...requestedMemoryIds].sort();
  if (
    returned.length !== requested.length ||
    new Set(returned).size !== returned.length ||
    returned.some((memoryId, index) => memoryId !== requested[index])
  ) {
    throw new LunaInvocationError(
      "schema_invalid",
      true,
      "Luna compact work must return every supplied Memory identity exactly once.",
      { stage: "evidence_binding", code: "memory_identity_mismatch" }
    );
  }
}

function requireValidImportanceReasons(
  candidates: readonly DistilledCandidate[],
  availableEvidenceIds: readonly string[]
): void {
  for (const candidate of candidates) {
    const tags = new Set(candidate.importanceTags);
    const reasonTags = candidate.importanceReasons.map((item) => item.tag);
    if (
      tags.size !== candidate.importanceTags.length ||
      new Set(reasonTags).size !== reasonTags.length ||
      reasonTags.length !== tags.size ||
      reasonTags.some((tag) => !tags.has(tag))
    ) {
      throw new LunaInvocationError(
        "schema_invalid",
        true,
        "Luna must provide exactly one bounded reason for each importance tag.",
        { stage: "importance_validation", code: "importance_reason_mismatch" }
      );
    }
    requireKnownEvidenceIds(
      candidate.importanceReasons.flatMap((item) => item.evidenceIds),
      availableEvidenceIds,
      candidate.importanceTags.length > 0
    );
  }
}

function retentionDecisionOf(candidate: DistilledCandidate):
  | "long_term"
  | "project_phase"
  | "session_only"
  | "no_memory"
  | "uncertain" {
  return candidate.retentionDecision ?? candidate.durability.disposition;
}

const retentionStrictness = {
  long_term: 0,
  project_phase: 1,
  uncertain: 2,
  session_only: 3,
  no_memory: 4
} as const;

function clampRetentionUpgrades(
  outputCandidates: readonly DistilledCandidate[],
  batchResults: ConsolidateSessionRequest["batchResults"]
): {
  readonly candidates: readonly DistilledCandidate[];
  readonly summary: z.infer<typeof consolidationSummarySchema>;
} {
  const inputCandidates = batchResults.flatMap((batch) => batch.candidates);
  const candidates: DistilledCandidate[] = [];
  const samples: Array<z.infer<typeof consolidationSummaryWireSchema>["samples"][number]> = [];
  let downgradeCount = 0;
  for (const output of outputCandidates) {
    const outputEvidence = new Set([
      ...output.evidenceIds,
      ...output.importanceReasons.flatMap((reason) => reason.evidenceIds)
    ]);
    const matchedInputs = inputCandidates.filter((candidate) =>
      candidate.evidenceIds.some((evidenceId) => outputEvidence.has(evidenceId)) ||
      candidate.importanceReasons.some((reason) =>
        reason.evidenceIds.some((evidenceId) => outputEvidence.has(evidenceId))
      )
    );
    const strictestInput = matchedInputs.reduce<DistilledCandidate | undefined>(
      (strictest, candidate) =>
        strictest === undefined ||
        retentionStrictness[retentionDecisionOf(candidate)] >
          retentionStrictness[retentionDecisionOf(strictest)]
          ? candidate
          : strictest,
      undefined
    );
    if (
      strictestInput !== undefined &&
      retentionStrictness[retentionDecisionOf(output)] <
        retentionStrictness[retentionDecisionOf(strictestInput)]
    ) {
      downgradeCount += 1;
      if (samples.length < maximumRejectionSamplesPerReason) {
        samples.push({
          action: "downgrade",
          evidenceIds: [...outputEvidence].slice(0, 4),
          note: "MemStore clamped the Candidate to the strictest cited input retention."
        });
      }
      const strictestDecision = retentionDecisionOf(strictestInput);
      if (strictestDecision !== "long_term" && strictestDecision !== "project_phase") {
        continue;
      }
      candidates.push({
        ...output,
        retentionDecision: strictestDecision,
        durability: {
          ...strictestInput.durability,
          disposition: strictestDecision
        }
      });
      continue;
    }
    candidates.push(output);
  }
  return {
    candidates,
    summary: consolidationSummarySchema.parse({
      schemaVersion: 1,
      counts: { dedup: 0, source_echo: 0, downgrade: downgradeCount },
      samples
    })
  };
}
