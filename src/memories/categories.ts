import { z } from "zod";

export const memoryCategorySchema = z.enum([
  "safety_data_integrity",
  "applicability_limitation",
  "preference_constraint",
  "architecture_contract",
  "failure_recovery_hazard",
  "workflow_environment_toolchain",
  "durable_reference"
]);

export type MemoryCategory = z.infer<typeof memoryCategorySchema>;

export const memoryCategoryPrecedence: readonly MemoryCategory[] = [
  "safety_data_integrity",
  "applicability_limitation",
  "preference_constraint",
  "architecture_contract",
  "failure_recovery_hazard",
  "workflow_environment_toolchain",
  "durable_reference"
];

export const memoryCategoryJsonSchema = {
  enum: memoryCategorySchema.options
} as const;

export const memoryCategoryPromptInstruction =
  "Use one or more controlled categoryTags. Set primaryCategory to the first matching tag in this exact precedence: safety_data_integrity, applicability_limitation, preference_constraint, architecture_contract, failure_recovery_hazard, workflow_environment_toolchain, durable_reference. MemStore also enforces this deterministically.";

export function selectPrimaryCategory(
  categories: readonly MemoryCategory[]
): MemoryCategory {
  const categorySet = new Set(categories);
  return memoryCategoryPrecedence.find((category) => categorySet.has(category)) ??
    "durable_reference";
}

export interface LegacyCategoryMapping {
  readonly legacyCategory: string;
  readonly primaryCategory: MemoryCategory;
  readonly categoryTags: readonly MemoryCategory[];
  readonly matchedSignals: readonly string[];
  readonly usedFallback: boolean;
}

const categorySignals: readonly {
  readonly category: MemoryCategory;
  readonly expressions: readonly RegExp[];
}[] = [
  {
    category: "safety_data_integrity",
    expressions: [
      /safety|security|secret|integrity|data[_ -]?loss|destructive|protection|safe[_ -]?guard/u,
      /安全|完整性|数据丢失|破坏性|机密/u
    ]
  },
  {
    category: "applicability_limitation",
    expressions: [
      /applicab|limit|scope|boundary|uncertain|caveat|exception|compatib|rollout|truncat|interpretation/u,
      /适用|限制|范围|边界|不确定|兼容|截断/u
    ]
  },
  {
    category: "preference_constraint",
    expressions: [
      /preference|constraint|decision|requirement|policy|instruction|user[_ -]?(?:request|decision|requirement)|goal/u,
      /偏好|约束|决定|要求|规则|指令|目标/u
    ]
  },
  {
    category: "architecture_contract",
    expressions: [
      /architect|api|contract|invariant|schema|state[_ -]?machine|identity|hierarch|serializ|structure|design|artifact|format|coordinate|geometry|wiring|binding|composition|dsl|model/u,
      /架构|契约|不变量|身份|结构|格式|坐标|模型/u
    ]
  },
  {
    category: "failure_recovery_hazard",
    expressions: [
      /failure|recovery|repair|hazard|diagnos|troubleshoot|pitfall|error|recurrence|cleanup/u,
      /失败|恢复|修复|故障|诊断|清理/u
    ]
  },
  {
    category: "workflow_environment_toolchain",
    expressions: [
      /workflow|procedure|verification|evaluation|build|install|configur|environment|tooling|operation|protocol|process|execution|delivery|publication|test|validation|editing|synchron|migration|maintenance|governance|implementation|method|planning|status|state|outcome|behavior|result|observation|discovery|input|interaction|render|preview|session|repository|spreadsheet|resource|runtime|telemetry|preflight|development|project|movement|physics|material|camera|animation|ui/u,
      /工作流|流程|验证|评估|构建|安装|配置|环境|工具|操作|执行|交付|维护|治理|实现|状态|结果|输入|交互|渲染|会话|仓库|运行/u
    ]
  }
];

function normalizedLegacyCategory(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase("en-US");
}

const importanceTagCategories: Readonly<Record<string, MemoryCategory>> = {
  security_boundary: "safety_data_integrity",
  data_loss_risk: "safety_data_integrity",
  irreversible_operation: "safety_data_integrity",
  limitation: "applicability_limitation",
  negation: "applicability_limitation",
  applicability_correction: "applicability_limitation",
  exception: "applicability_limitation",
  user_decision: "preference_constraint",
  stable_preference: "preference_constraint",
  constraint: "preference_constraint",
  architecture_invariant: "architecture_contract",
  api_contract: "architecture_contract",
  failure_root_cause: "failure_recovery_hazard",
  effective_repair: "failure_recovery_hazard",
  recovery_procedure: "failure_recovery_hazard",
  recurrence_hazard: "failure_recovery_hazard",
  expensive_rediscovery: "workflow_environment_toolchain"
};

export function mapLegacyCategory(
  value: string,
  importanceTags: readonly string[] = []
): LegacyCategoryMapping {
  const legacyCategory = z.string().min(1).max(256).parse(value);
  const direct = memoryCategorySchema.safeParse(legacyCategory);
  if (direct.success) {
    return {
      legacyCategory,
      primaryCategory: direct.data,
      categoryTags: [direct.data],
      matchedSignals: [`controlled:${direct.data}`],
      usedFallback: false
    };
  }

  const normalized = normalizedLegacyCategory(legacyCategory);
  const matches = categorySignals.filter((signal) =>
    signal.expressions.some((expression) => expression.test(normalized))
  );
  const importanceCategories = importanceTags.flatMap((tag) => {
    const category = importanceTagCategories[tag];
    return category === undefined ? [] : [category];
  });
  const tags = memoryCategoryPrecedence.filter((category) =>
    matches.some((match) => match.category === category) ||
    importanceCategories.includes(category)
  );
  const categoryTags = tags.length === 0
    ? (["durable_reference"] as const)
    : tags;
  return {
    legacyCategory,
    primaryCategory: selectPrimaryCategory(categoryTags),
    categoryTags,
    matchedSignals: [
      ...matches.map((match) => `legacy:${match.category}`),
      ...importanceTags.flatMap((tag) => {
        const category = importanceTagCategories[tag];
        return category === undefined ? [] : [`importance:${tag}->${category}`];
      })
    ],
    usedFallback: tags.length === 0
  };
}

/**
 * The five kinds of knowledge a Memory is filed under (ADR-0197). Each Memory takes exactly one,
 * chosen for what it mainly tells an agent. `safety_data_integrity` and `applicability_limitation`
 * stay valid for older Memory but are no longer assigned: safety is the `safety` importance tag,
 * and applicability lives in the applicability fields.
 */
export const knowledgeCategorySchema = z.enum([
  "preference_constraint",
  "architecture_contract",
  "workflow_environment_toolchain",
  "failure_recovery_hazard",
  "durable_reference"
]);

export type KnowledgeCategory = z.infer<typeof knowledgeCategorySchema>;

/** The importance tag for safety-relevant Memory: critical priority and protection from automatic archiving. */
export const safetyImportanceTag = "safety";

/**
 * How to choose the category, in the words the 2026-12-08 evaluation validated (two models agreed
 * on 84% of 400 Memories, kappa 0.78), followed by the safety mark.
 */
export const knowledgeCategoryInstruction = `类别（共 5 类，键名用英文）。判断时只问一个问题：这条记忆主要告诉 agent 什么？安全相关、适用范围这类性质不单独成类，按主旨归入下面五类。

- preference_constraint（要求与决定）：用户或团队定下的偏好、要求、决定和规矩：agent 应该或不许怎么做，产出应该是什么样。来源是人的意愿，换一个用户可能就不同；违反它是「没按用户要求办」，不是「技术上做错」。
- architecture_contract（系统机制）：某个系统、代码、工具、API 或服务客观上怎么运作：设计和结构、行为规则、接口契约和参数含义、默认值、不变量。描述的是「它就是这样」，可以通过读代码或做实验核实。
- workflow_environment_toolchain（操作与环境）：怎么做事、在哪做：完成某件事的步骤、命令组合、构建、测试、发布、评测流程和检查方法，以及这台机器或这个账号上的实际环境和配置（路径、端口、安装位置、运行着的服务）。
- failure_recovery_hazard（坑与故障）：容易踩的坑、反直觉的行为、已知缺陷，故障的现象、原因、排查和恢复办法。重点是「不知道就会出错或误判」，或「出了这个问题该怎么办」。
- durable_reference（资料与背景）：资料和信息在哪里、项目背景、组织与人、目标、术语和代号、版本或 tag 定位。提供上下文或指向信息来源，本身不是规则、机制或步骤。

两类都沾边时，按这些规则判断：
- 要求与决定 和 系统机制：来自人的意愿 → preference_constraint；软件本身的设计规则、协议、不变量，哪怕写成「必须」「应」→ architecture_contract。
- 要求与决定 和 操作与环境：用户要求 agent 按某种方式做 → preference_constraint；从经验总结出的做法 → workflow_environment_toolchain。
- 系统机制 和 坑与故障：描述系统行为，并且重点在会导致出错或误判 → failure_recovery_hazard；只是说明行为 → architecture_contract。
- 系统机制 和 操作与环境：说明某个接口、命令、参数或配置项是什么、有什么效果 → architecture_contract；为完成一件事给出做法、流程，或者说明本机实际环境 → workflow_environment_toolchain。
- 资料与背景：人名代号、版本定位、文档和资料在哪、项目背景，即使是用户手写的也归这里；只有在要求 agent 做或不做某事时才是 preference_constraint。

另外判断 safety：主旨是保护机密或凭据、防止数据丢失、防止不可逆或破坏性的操作时填 true，其余填 false。只是顺带提到安全不算。`;
