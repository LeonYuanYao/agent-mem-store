# MemStore

[English](README.md) | [简体中文](README.zh-CN.md)

MemStore 是给 coding agent 用的长期记忆。它记录 Codex、Claude Code 和 Antigravity
会话里发生的事，把值得复用的知识（规则、命令、决策、踩过的坑）存成 Obsidian Vault
里的 Markdown 笔记，并在你每次提问时把相关的几条放进 agent 的上下文。每条记忆都可以在
Obsidian 里阅读和修改，也可以让 agent 或用命令行检索，还能在本地 Web 管理界面里浏览。

程序、知识和本机运行状态分开存放：

| 部分 | 位置 | 内容 |
| --- | --- | --- |
| 程序 | 本仓库，克隆到一个固定路径 | CLI、Hooks、MCP server、Skills、Worker、dashboard |
| 知识 | 你选定的 Obsidian Vault | 记忆笔记、历史修订、策略、Review Inbox、dreaming 报告 |
| Runtime | 默认 `~/Library/Application Support/MemStore` | SQLite 状态、采集的事件、检索回执、向量模型、索引、本机配置 |

## 工作方式

1. **采集**：Hooks 把每次提问、回复和工具调用记进 Runtime 数据库，[标成私密](#不让-memstore-记录)的文字除外。
2. **提炼**：后台的 Worker 把采集到的内容变成记忆，有两条路径：
   - **逐轮提炼**（默认）：Codex `gpt-6-luna` 从最近几轮里提炼候选，通过准入检查的候选才成为长期记忆。
   - **夜间 dreaming**（需手动开启，见[夜间 dreaming](#夜间-dreaming)）：每个项目每天跑一次，
     对近期会话做提炼、合并、长期价值判断，再对照代码仓库核实；apply 模式下，留下来的写进 Vault。
3. **注入**：每次提问时，Hook 向 Worker 要相关记忆。排序依据本地 E5 向量、关键词匹配、
   作用域和适用条件，还可以再经 Jev 相关性模型过滤。最多 6 条放进 agent 的上下文。
4. **按需检索**：agent 通过 `memstore-recall` Skill 或 MCP 工具检索、读全文；你可以用
   `memstore recall` 或 dashboard。
5. **治理**：Worker 把参与检索的在用记忆控制在容量以内，定时治理由 Luna 复查已存的记忆，归档的记忆过了保留期会被清除。

你自己写下的记忆是 Human-authored（人工撰写），模型提炼的是 Agent-derived（模型提炼）。
模型提炼的知识不会覆盖人工撰写的记忆。

## 在 macOS 上安装

### 前置条件

- macOS 13 或更新版本。
- Node.js `>=22.17.0 <23`，pnpm `>=10.25.0 <11`。
- Xcode Command Line Tools，含 Swift 6 和 `codesign`，用来构建通知程序。
- 已登录的 Codex CLI，账号能用 `gpt-6-luna` 和 `gpt-6.1-terra`。所有模型调用都经过 Codex。
  安装时只检查有没有可执行的 `codex`，没登录或没有模型权限，要等到后台任务失败时才会发现。
- Obsidian，且准备使用的 Vault 至少打开过一次。
- Codex 已生成 `~/.codex/config.toml`。Active 模式还要求其中 `[memories]` 段显式写明
  `generate_memories` 和 `use_memories` 两个布尔值，回滚时才能原样恢复。

### 安装

把 MemStore 克隆到一个以后不会移动的位置，然后构建并预览：

```sh
git clone https://github.com/LeonYuanYao/agent-mem-store.git ~/Applications/MemStore
cd ~/Applications/MemStore
./install.sh                              # 在仓库里构建，然后预览；仓库之外不写入任何东西
./install.sh --vault /path/to/Vault       # 有多个 Vault 符合条件时指定一个
./install.sh --apply                      # 安装并启动
```

安装器会选用唯一打开的 Obsidian Vault，或唯一登记过的 Vault。加 `--apply` 后，默认的
Active 模式会：

- 下载并校验 E5-base q8 向量模型（约 295 MB），放进 Runtime；
- 创建 Vault 策略文件、Runtime 配置和数据库；
- 安装 `~/.local/bin/memstore` 命令、`~/.codex/hooks.json` 里的 Codex Hooks、
  `~/.codex/config.toml` 里的 MCP server、链接到 `~/.agents/skills/` 的三个 Skills，
  以及 Worker 的 LaunchAgent；
- 启动 Worker，最多等 30 秒，直到它的 socket 能连上；
- 切换 Codex：备份 Hook 和配置文件，关闭 Codex 原生记忆（`generate_memories`、
  `use_memories`），打开 MemStore 注入。原生记忆的数据不读取、不移动、不删除；
- 申请 macOS 通知权限。拒绝只会关掉通知，其他功能照常。

`./install.sh --mode shadow --apply` 在切换之前停下：MemStore 照常采集和提炼，但不注入，
Codex 原生记忆的设置保持原样。

安装器管理的每个目标都记在 `<runtime>/install/ownership-manifest.json`，连同安装时用的各个路径；安装前已有的文件备份在
`<runtime>/install/backups/`。`<runtime>/install/setup.json` 记录你要求的模式。装好后不要移动或删除这个仓库目录：命令、Hooks、MCP server、
Skills 和 LaunchAgent 都指向它。给脚本用时加 `--json`：构建进度和错误输出到 stderr，成功时 stdout
只有最终的 JSON 结果。

检查安装结果：

```sh
memstore doctor --deep
memstore status
```

如果安装器提示文件已装好但 Worker 不可用，按 `doctor --deep` 报告的问题修好，再运行同一条命令。
在此之前安装停在 Shadow 模式，重跑会接着完成。Codex 可能要求你审阅新加的 Hooks；
`doctor --deep` 会报告被 Codex 停用或还没审阅的 Hooks。

### 升级

```sh
git pull
./install.sh --apply
memstore dashboard restart    # 装了 dashboard 才需要
```

重跑安装器会重新构建程序、重启 Worker。不加 `--mode` 时保持原来的模式：Active 仍是 Active，Shadow 仍是 Shadow
（预览会提示加 `--mode active` 才会切换），Worker 没能启动而中断的 Active 安装会接着完成。对 Active 安装传
`--mode shadow` 会被拒绝，要先回滚切换（见[卸载](#卸载)）。Active 安装如果记录的切换状态和 Codex 文件仍然一致，重跑会更新
`memstore` 命令和通知程序，Hooks 和 Codex 配置保持不变。已经切换过、且 Hooks 和 MCP 配置符合当前约定的
旧版安装，会被直接接管（`adopt_legacy_active_installation`），不重写它们；受管 Hooks 有未知改动时会拒绝。

### 卸载

Active 安装要先恢复 Codex，再删除受管目标：

```sh
memstore integration rollback-cutover --backup "<runtime>/cutover/<id>/manifest.json"
memstore integration uninstall --preview
memstore integration uninstall
```

卸载先停掉 Worker，再按清单删除或还原各个目标；Worker 停不掉就什么也不删。预览会列出停止 Worker 这一步和每个要删除或还原的文件
（包括 `~/.local/bin/memstore`），并标出被其他工具改过的目标。这两个 integration 命令会先检查要还原的文件是否仍和安装时记录的一致，被其他工具改过就停下；
原始文件在 `<runtime>/install/backups/` 和 `<runtime>/cutover/` 里。Vault、Runtime 数据和 Codex
原生记忆的数据都保持原样。

## 接入 agent

| | Codex | Claude Code | Antigravity |
| --- | --- | --- | --- |
| 由谁配置 | `install.sh` | 你自己，写在 `~/.claude/settings.json` | 你自己，写在 `~/.gemini/config/hooks.json` |
| Hook 事件 | SessionStart、UserPromptSubmit、PostToolUse、Stop、SessionEnd | 同样五个 | SessionStart、PreInvocation、PostToolUse、Stop |
| 采集 | 一直采集¹ | 只在 `[dreaming].enabled = true` 时 | 只在 `[dreaming].enabled = true` 时 |
| 注入 | Active 切换之后 | 设了 `MEMSTORE_INJECTION_MODE=active` 时 | 设了 `MEMSTORE_INJECTION_MODE=active` 时 |
| Skills 和 MCP | 安装器装好 | 自己链接或配置 | 自己链接或配置 |

¹ 例外：dreaming 关闭且 `human_authored_only_injection = true` 时不采集。

三者用同一个入口 `node <repo>/dist/cli/hook.js <codex|claude|antigravity> <Event>`，共用一份数据。
Claude Code 要加上述五个 hook，命令前带这几个环境变量：

```sh
NODE_NO_WARNINGS=1 MEMSTORE_INJECTION_MODE=active \
MEMSTORE_RUNTIME_ROOT="$HOME/Library/Application Support/MemStore" \
MEMSTORE_VAULT_ROOT=/path/to/Vault \
/path/to/node22 <repo>/dist/cli/hook.js claude UserPromptSubmit
```

UserPromptSubmit 必须同步执行才能注入；其余四个可以设 `"async": true`。只有打开了 SessionStart
注入，SessionStart 才需要同步。Node 22 写绝对路径，免得 hook 用到 `PATH` 里别的 `node`。
Claude Code 的 Hook 按 `CLAUDE_PROJECT_DIR` 确定项目。Antigravity 每次调用模型都会触发
PreInvocation，MemStore 只在每轮用户提问的第一次调用时采集和注入，记忆以 system message 送入。
它的 `hooks.json` 写法见 [Antigravity 适配器说明](src/adapters/antigravity/README.md)。

安装器把 Skills 装在 `~/.agents/skills/`，供读取这个目录的 agent 使用。Claude Code 需要把
`<repo>/skills/memstore-*` 链接到 `~/.claude/skills/`。没有配 MCP server 时，Skills 会改用
`memstore` 命令。

## 日常使用

### 注入长什么样

默认每次注入显示一行，例如 `MemStore (UserPromptSubmit): 3 memories · 412 tokens`
（可用 `hook_display` 调整，见[配置](#runtimeconfigtoml)）。在模型的上下文里，每条记忆带一个短标签，
例如 `[M:9339 S:P A:A R:C+]`：

- `M:9339` 是稳定编号，所有命令都用它。
- `S:` 是作用域：`P` 表示当前项目，`G` 表示全局。
- `A:` 是权威：`H` 表示人工撰写，`A` 表示模型提炼。
- `R:` 是表示层级。`C+` 表示全文还有更多内容（步骤、命令、细节），用
  `memstore recall show M:<id> --detail full` 读。

一段对话里第一次注入时，还会附上这些标签的说明，并提醒 agent 把这些条目当作候选，对照当前任务和指令再决定用不用。

下面的预算都是上限，不必用满：

- **UserPromptSubmit**：最多 6 条、1,024 token。整个检索限时 1.5 秒，超时就不带记忆直接发出提问。
- **SessionStart**（默认关闭）：项目和全局的背景知识，最多 12 条（可用 `session_start_item_limit` 调低）、1,200 token，不按提问排序。
- **整段对话**：累计注入 8,192 token 之后，只有匹配很强的条目还能进，每次最多 2 条；累计到 12,288 token 后不再注入。
- **最近工作**（只要开启 dreaming 就有，shadow 模式也一样）：会话空闲 20 分钟后，生成一条简短笔记，
  记下工作进行到哪里。每个新会话至多在第一条提问送出一次，不占上面的预算（ADR-0203）；开启 Jev 时最多 3 条笔记搭车同一次前台 Jev 请求，只附相关的，纯续接短语或未开启 Jev 时直接附最新 3 条（ADR-0204）。

### 记住与检索

让 agent 记住什么，它会用 `memstore-remember` Skill。命令行里也有同样的操作：

```sh
memstore remember assert --scope project --text "这个仓库用 pnpm。"
memstore remember doc --file notes/deploy.md --scope project      # 或 --lark URL
memstore remember extract --from file:notes/incident.md           # 让 MemStore 提炼
```

- `assert` 按原话存成人工撰写的记忆。重复存同一句话，会返回原来那条，不新建。
- `doc` 把整篇文档存成一条人工撰写的记忆，来源可以是 Markdown 文件、标准输入，或经 `lark-cli`
  读取的飞书文档；检索时靠自动生成的摘要卡片命中。同一来源再次导入会修订原来那条。
- `extract` 提炼一个文件（`file:<path>`）、一轮已记录的对话（`turn:<id>`），或当前项目最近采集到的
  一轮对话或一个会话（`current-turn`、`current-session`）。dreaming 开启时，它会只针对这些内容跑一次
  dreaming，只有 apply 模式才写入记忆；否则排队交给 Luna 提炼。结果属于模型提炼，照常要过检查。
- 默认作用域是项目。只有处处适用的知识才用 `--scope global`。
- 每条记忆按它主要告诉 agent 什么，归入五类之一：`preference_constraint`（要求与决定）、`architecture_contract`
  （系统机制）、`workflow_environment_toolchain`（操作与环境）、`failure_recovery_hazard`（坑与故障）、
  `durable_reference`（资料与背景）。dreaming 用 judge 模型选；`assert` 可以用 `--category` 指定，不指定就是
  `durable_reference`。标了 `safety` 的记忆保持最高优先级，也不会被自动归档。

检索和阅读：

```sh
memstore recall search "发布检查清单"
memstore recall show M:9339 --detail full
memstore recall provenance M:9339
memstore recall related M:9339
memstore recall sources M:9339        # dreaming 记忆来自哪段对话
```

显式检索用 BM25（含中文 bigram）和 E5 相似度融合排序，按 token 预算分页，不受注入预算限制。
配置了 Terra 的 Codex 目录时（安装器配的 MCP server 就是这样），每页结果由 `gpt-6.1-terra`
判断保留哪些。用 `show`、`provenance` 或 `related` 读一条记忆，会写一张显式检索回执，也算这条记忆被用过一次。

### 不让 MemStore 记录

- 用 `<pv>…</pv>`（或 `<private>…</private>`）包住提问里的一段文字，MemStore 在记录、匹配和发给 Jev
  之前会去掉这一段。同一轮里 agent 的回复和工具调用照常记录，所以 agent 复述了这段内容的话，仍会被记下。
- 消息以 `p：` 或 `p:` 开头，整轮都不记录，包括 agent 的回复。

agent 本身照常读到你写的原文。

### 归档、恢复、改作用域、改类别和删除

这些命令默认只预览，加 `--apply` 才生效：

```sh
memstore archive M:123 --reason obsolete --apply
memstore restore M:123 --apply
memstore rescope M:123 --scope global --apply
memstore rescope M:123 --scope project --project-id msproj_... --apply
memstore recategorize M:123 --category failure_recovery_hazard --apply
```

- 归档的记忆不再注入，过了保留期（默认 3 个月）会被清除。恢复后重新开始一个在用周期。
- 修订不能改变作用域，所以 `rescope` 会在目标作用域新建一条记忆，正文、权威和 startup 设置都和原来一样，
  再把原记忆归档，并指向新的那条。
- `recategorize` 用一个新修订把记忆改到另一类，正文不变。`--classify` 让 judge 模型给每条在用记忆提出类别，写成计划文件；
  `--plan FILE --apply` 再按计划修改，计划生成后被改过的记忆会跳过。
- 永久删除只能用命令行，见[维护](#维护)。

MCP 客户端也能做归档、恢复和改作用域；不传 `apply` 就是预览。

### Dashboard

记忆宫殿·Dashboard 是基于同一份数据的本地 Web 界面：

- 总览页是宫殿平面图：每个项目一座厅，每条记忆一块按类别着色的地砖；还有「最近整理」，跨项目列出 dreaming 最近新写入、修订和标为待复核的记忆，内容同 `memstore dream digest`；
- 记忆库可以筛选，每条记忆能看正文、修订历史、出处、注入记录和相似记忆；
- 另有搜索、语义星图、项目、注入记录、dreaming 运行、待处理事项和系统状态；
- 立体宫殿（Three.js）画出从数据里看出的关联：同厅高度相似、跨厅回响、常被一起注入、主题群、枢纽记忆，以及从没被注入过的记忆（分成从没被检索到、检索到但没被选上两类）。高度相似和跨厅回响可以就地归档其中一条或标记为不是一回事，跨厅回响还可以直接移动到正殿或其他项目厅。

归档、恢复、改作用域、改类别、新建人工记忆、合并，以及回应 dreaming 的各种建议，调用的都是和 CLI 相同的操作，
每一步生效前 dashboard 都会先给出预览。它没有永久删除功能。

```sh
memstore dashboard install            # 预览
memstore dashboard install --apply    # 写入 LaunchAgent 并启动
memstore dashboard open               # http://127.0.0.1:7788/
```

安装器不会装 dashboard；装好之后每次登录自动启动。`memstore dashboard status`、`restart`、
`uninstall [--apply]` 管理服务，`memstore dashboard serve [--port N]` 在前台运行。它只监听 127.0.0.1，拒绝发往其他主机名的请求和来自
其他来源的写请求，日志在 `<runtime>/state/dashboard.log`。重新构建 MemStore 后执行
`memstore dashboard restart`。详见 [src/dashboard/README.md](src/dashboard/README.md)。

### Skills 和 MCP 工具

| Skill | 用途 |
| --- | --- |
| `memstore-recall` | 检索记忆，再按 `M:<id>` 读全文、出处或关联知识 |
| `memstore-remember` | 原话保存、存整篇文档、让 MemStore 提炼一轮对话、一个会话或一个文件，或者把记忆移到别的作用域 |
| `memstore-repair` | 和用户一起排查不相关的检索结果（Bad Case），中间有两道人工确认 |

MCP server（在 Codex 里注册为 `memstore`，对应的程序是 `memstore-mcp`）提供 `memstore_search`、`memstore_get`、`memstore_provenance`、
`memstore_related`、`memstore_report_irrelevant`、`memstore_archive`、`memstore_restore` 和
`memstore_rescope`，没有保存记忆和永久删除的工具。它读取 `MEMSTORE_VAULT_ROOT` 和
`MEMSTORE_RUNTIME_ROOT`；stdout 只用于协议，诊断信息写到 stderr。

## 夜间 dreaming

dreaming 把逐轮提炼换成每个项目每天跑一次。默认关闭，在 `<runtime>/config.toml` 里开启：

```toml
[dreaming]
enabled = true
mode = "apply"     # 默认 "shadow"：只写报告
host_skill_roots = ["~/.agents/skills", "~/.codex/skills", "~/.claude/skills"]
host_instruction_files = ["~/.codex/AGENTS.md", "~/.claude/CLAUDE.md"]
```

Worker 运行中会重新读取这一段。开启后：

- 新事件交给 dreaming，不再逐轮提炼；已经排队的 Luna 任务照常做完。Claude Code 和 Antigravity 开始采集。
- 每天 03:00（Asia/Shanghai）之后，每个项目跑一次，处理最近 7 天内已结束、或已空闲两小时的会话，每次最多 40 个。
- 一次运行的步骤：分块提炼（Luna）→ 按类型合并（Terra）→ 只留有长期价值的条目（Terra）→
  用只读的 `msverify` 工具对照仓库在基线提交时的代码逐条核实（Luna）→ 对被否定的结论再做一轮辩护（Terra）→
  分层：注入、分支、可检索池、待复核、丢弃。
- **Shadow 模式**只在 `<vault>/_MemStore/Dreams/` 写报告、在 Runtime 里写表，不写记忆；最近工作笔记照常生成和注入。
  那里的 `总览.md` 列出 dreaming 最近 14 天留下的内容，每次运行另有一份报告，附验证器的证据。
- **Apply 模式**还会把注入层写成模型提炼的记忆（策略版本 `dreaming-v1`），写之前先和同作用域里最接近的
  人工撰写记忆、dreaming 之前写的记忆和指令文件段落比对，人工撰写的记忆始终优先。你原话里的规则和其他知识一样要过长期价值判断，判断和验证器都认为长期有效才写入。

在 Git 项目里，如果在这里工作的每个 agent 都会从 `host_skill_roots` 或 `host_instruction_files` 加载某条知识，
它就不会再写成记忆。开了
`human_authored_only_injection = true` 时，设 `dreaming_injection = true` 可以让 dreaming 写的记忆参与自动注入。

```sh
memstore dream status
memstore dream run --project-id PROJECT_ID     # 立即跑一次，dreaming 关闭时也能跑
memstore dream report [RUN_ID]                 # 重新生成报告和总览
memstore dream apply --from 2026-10-16 --preview
memstore dream rollback [RUN_ID] [--apply]     # 归档某次（或所有）运行写入的记忆
memstore dream digest [--since ISO]            # 把 dreaming 的变化整理成一条聊天消息
```

`dream apply` 不加 `--preview` 就会直接写入记忆。

**给指令文件的规则建议。**「用中文回复」这类每个会话都适用的规则，和具体提问往往不够相似，很少被注入。
新增全局记忆或其内容改动时，下一次运行会让判断模型看它是不是这类规则、`host_instruction_files` 里各文件写了没有，
没写的建议一句写法和放在哪一节。改这些文件只会复查还挂着建议的规则，精简文件不会让已经判过的规则再冒出来。
MemStore 不会改这些文件。`memstore instructions [--refresh]` 查看建议，`memstore instructions dismiss M:<id>`
让某条不再出现；`instruction_suggestions = false` 关闭这个功能。

**合并同一话题的碎片。** dreaming 一条事实写一条记忆，同一个话题常被拆成好几条，注入时互相挤占名额。
每周一次，模型查看「同一个厅里全是 dreaming 记忆」的主题群，判断哪些成员是同一个话题，并起草合并后的记忆：
一句会被注入的核心陈述，加上其余事实。随后逐份核对：原文里的端口、参数、路径和标识符必须原样出现在草稿里，
另一个模型（`merge_check_model`，默认 `gpt-6.2-sol`）对照原文检查有没有漏、有没有多、有没有把适用范围说宽。
没通过的改一稿再核对。通过的直接合并（每周最多 10 组；有安全类成员的不自动合并）：写入合并的新记忆，原来几条归档并指向它。
其余的连同核对意见留在 dashboard 的「待处理」，你可以先改再合并，或运行 `memstore merges accept <id>`。
每次合并都列在总览「最近整理」里，可以点「撤销」，或运行 `memstore merges undo <id>`：恢复原来几条、归档合并出的新记忆。
`memstore merges [--refresh]` 查看草稿（或立即起草、核对并合并），`memstore merges dismiss <id>` 让这几条不再被建议合并，
`merge_auto = false` 改回全部由你决定，`merge_suggestions = false` 关闭这个功能。

**早期的规则提议。** ADR-0193 之前的运行，会把从你原话里找到的规则拿来问你。`memstore rules [all]` 列出还没处理的，
`memstore rules accept <id> [--text TEXT] [--scope project|global]` 把一条存成你自己的记忆，
`memstore rules dismiss <id>` 不要它。

**项目。** 一个 Git 仓库就是一个项目。在主目录启动过会话之后，主目录下的非 Git 目录都归入这个兜底项目，
dreaming 从中只保留全局知识。要让某个目录成为独立项目，先运行
`memstore project register --path <dir> [--name <name>] --preview`，确认后去掉 `--preview`。
`catch_all_projects = false` 不再给兜底项目排 dreaming；`skip_roots` 里列出的目录（比如某个编辑器为每次评测建的工作区），
如果项目的所有根目录都在其下，就不跑 dreaming。

**已停用的系统。** 用 `[[dreaming.retired]]`（`note`、`paths`）声明不再使用的系统：dreaming 不再提炼只有它才有的知识，
证据全在它路径下的条目也会丢弃。

模型调用都通过只读沙箱里的 `codex exec` 进行。在 `~/.codex` 里调用时加 `--ephemeral`；
用专门的 Codex 目录则会保留会话文件，读取 Codex 会话的工具就能统计用量。详见
[SPEC](SPEC.md#nightly-dreaming) 和 ADR [0147](docs/adr/0147-nightly-dreaming.md)、
[0148](docs/adr/0148-apply-dreaming-to-canonical-memory.md)、
[0177](docs/adr/0177-keep-only-dream-items-of-lasting-value.md)、
[0193](docs/adr/0193-appraise-the-users-own-rules-instead-of-asking.md)。

## 配置

### `<runtime>/config.toml`

本机配置，不进 Vault。每个事件或请求都会重新读取，改了不用重启 Worker，另有说明的除外。

**`[adapters]`**

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `session_start_injection` | `false` | 在 SessionStart 注入项目和全局的背景知识 |
| `session_start_item_limit` | `12` | SessionStart 最多注入几条，取 1–12；超出范围时 SessionStart 注入关闭 |
| `subagents_enabled` | `false` | 采集和注入子 agent 的会话，三个宿主都适用；打开后也会采集 Claude Code 的 task-notification 报告 |
| `exec_sessions_enabled` | `true` | 是否服务独立运行的 `codex exec`（仅 Codex）；这类运行大多是自动化任务的机器上可设为 `false` |
| `excluded_roots` | `[]` | 在这些目录启动的会话不采集也不注入，三个宿主都适用。`~` 会展开，末尾的 `*` 按名称前缀匹配（如 `/tmp/mcp_test_multi_*`）。以 `ms：` 或 `ms:` 开头的提问可以为该会话重新打开 MemStore |
| `human_authored_only_injection` | `false` | 只注入人工撰写的记忆，在排序和 Jev 之前就过滤。dreaming 关闭时，Codex Hooks 同时停止采集新事件 |
| `dreaming_injection` | `false` | 上一项打开时，也注入 dreaming 写的记忆 |
| `hook_display` | `"summary"` | Codex 每次注入显示什么：`off`、`summary`（一行条数和 token 数）、`items`（再加每条记忆一行）或 `full`（再加完整注入文本）。`off` 仍会显示采集失败。各模式下模型收到的上下文都一样 |
| `claude_hook_display`、`antigravity_hook_display` | `"summary"` | Claude Code 和 Antigravity 的同一设置；它们的采集失败只写到 hook 的 stderr |

没写的键按上表默认处理，未知的键会被忽略（`memstore doctor` 会报出来）。配置文件解析失败，或两个注入开关的值无效时，注入退回到只用人工撰写的记忆
（dreaming 关闭时 Codex 还会停止采集）。`[adapters]` 里任何一个值无效，三个显示设置都会退回 `"summary"`。
子 agent 和 `codex exec` 两个开关不影响显式的 MCP 和 Skill 调用，也去不掉子 agent 从父会话继承来的上下文。

**`[dreaming]`**

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `false` | 开启 dreaming |
| `mode` | `"shadow"` | `"apply"` 时把注入层写成记忆 |
| `hour`、`timezone` | `3`、`"Asia/Shanghai"` | 每个项目每天几点之后可以开跑 |
| `lookback_days` | `7` | 每次运行回看的天数；采集的事件至少保留这么久 |
| `inactivity_minutes` | `120` | 没有 SessionEnd 的会话空闲多久算结束 |
| `max_sessions_per_run` | `40` | 每次运行最多处理的会话数 |
| `model` | `"gpt-6-luna"` | 提炼、核实和最近工作笔记 |
| `judge_model` | `"gpt-6.1-terra"` | 合并、长期价值判断、apply 时的比对、辩护、改写检查和规则建议 |
| `extract_effort`、`verify_effort` | `"medium"`、`"high"` | 前者用于提炼和各类判断，后者用于核实和辩护 |
| `verify_parallelism`、`verify_batch_size` | `3`、`3` | 核实的并发数和每次调用的条数 |
| `appraise` | `true` | 只留有长期价值的条目；`remember extract` 发起的运行不做这一步 |
| `check_refinements` | `true` | 验证器的改写偏离了原意时撤回改写 |
| `recent_work`、`recent_work_idle_minutes`、`recent_work_days` | `true`、`20`、`7` | 最近工作笔记的开关、空闲多久后写、保留几天 |
| `catch_all_projects` | `true` | 是否给兜底项目排 dreaming 和写最近工作笔记 |
| `skip_roots` | `[]` | 根目录全在这些目录下的项目不排定时 dreaming、不写最近工作；采集、注入和 `dream run` 不受影响 |
| `host_skill_roots` | `[]` | agent 会加载的 Skill 目录；每个 agent 都会从中加载的知识不再写成记忆 |
| `host_instruction_files` | `[]` | 每个会话都会加载的指令文件；apply 时当作人工撰写的知识 |
| `instruction_suggestions` | `true` | 为 `host_instruction_files` 建议全局规则 |
| `merge_suggestions` | `true` | 每周为同一话题的 dreaming 记忆起草合并建议 |
| `merge_auto` | `true` | 用另一个模型核对合并稿，通过的自动合并 |
| `merge_check_model` | `gpt-6.2-sol` | 核对合并稿用的模型 |
| `codex_home` | 不设置 | dreaming 模型调用用的 Codex 目录。设置了就优先于 `MEMSTORE_LUNA_CODEX_HOME`；不设置时用这个环境变量（安装器按 `--luna-codex-home` 写进 Worker，默认 `~/.codex`），再没有就用 `~/.codex` |

这一段整体校验：有一个未知或拼错的键，整段就无效，dreaming 回到默认值，也就是关闭。`memstore doctor` 会在 `runtime_config` 一项里指出是哪个键。

**`[projects]`**

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `container_roots` | `[]` | 普通项目容器父目录：其下的一级非隐藏普通子目录首次进入会话即自动登记为独立项目，不被主目录兜底吞掉（ADR-0209）；Git 仓库始终优先 |

普通目录项目与混合工作区（普通根目录 + 嵌套独立 Git 子仓）与 Git 仓库同等参与夜间 dreaming 核实：嵌套子仓仍按 Git 基线核实，单个通过准入检查的普通根目录按工作区只读核实，带 `.git`/虚拟环境剪枝、三层密钥护栏和防自证规则（ADR-0209）。

**`[jev]`** 配置可选的 [Jev 相关性过滤](#可选的-jev-相关性过滤)。

### `<vault>/_MemStore/policy.toml`

随 Vault 迁移的策略。保留期默认值：

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `retention.archive_months` | `3`（由 `init` 写入） | 归档的记忆过了这个期限被清除；受保护的记忆和单独设了期限的记忆按生命周期规则处理 |
| `retention.capture_payload_days` | `30` | 已处理完的采集事件删除正文，记录本身保留。dreaming 开启时不少于 `lookback_days + 1` |
| `retention.capture_dead_letter_payload_days` | `90` | 处理失败的采集事件，同上 |
| `retention.injection_receipt_days` | `30` | 删除旧的检索回执，保留受保护的证据和每日汇总 |
| `retention.sensitivity_metadata_days` | `15` | 删除旧的敏感信息诊断 |
| `retention.candidate_tombstone_days` | `180` | 删除过期候选留下的无正文删除标记；不影响记忆本身的删除标记 |

容量只限制参与检索的在用集合（Working Set）：移出在用集合的记忆仍然保存，之后还能回来。项目默认目标 2,500 条、
硬上限 3,500、回落线 2,200；全局默认 300、500、270。
`[corpus_retention]`（默认 `mode = "off"`，可选 `"preview"`、`"apply"`）还能在单个项目在用的模型提炼记忆超过
3,000 条、或所有项目合计超过 6,000 条时，归档 14 天没有动静的模型提炼记忆，直到回落到 2,700 和 5,500 条。
用 `memstore capacity corpus status|preview` 查看。

治理需要 Worker 配有 Luna 的 Codex 目录。增量治理从 2026-09-11 起每三天一次，19:00 执行；全量治理每周一 19:00。
时区取 `governance.timezone`，`init` 时写入 `Asia/Shanghai`，之后不能再改。错过的运行会合并补跑，重启不会重置间隔。

## 存储与安全

| 位置 | 内容 |
| --- | --- |
| `<vault>/Memories/` | 当前的记忆文件，包括尚未清除的已归档记忆 |
| `<vault>/_MemStore/Revisions/` | 历史修订 |
| `<vault>/_MemStore/policy.toml` | 保留期、容量和治理策略 |
| `<vault>/_MemStore/Review Inbox.md` | 待复核事项和运行通知 |
| `<vault>/_MemStore/Dreams/` | dreaming 报告和 `总览.md` |
| `<runtime>/config.toml` | 本机路径和设置 |
| `<runtime>/state/memstore.sqlite` | 采集的事件、队列、候选、回执等运行状态 |
| `<runtime>/models/`、索引 | 向量模型和可重建的索引 |

- 不要让 Obsidian 同步正在使用的 SQLite 数据库及其 WAL 文件。
- Vault 是明文存储，MemStore 不加密。不要把密码、令牌等凭据存成记忆。
- 不能让两个 MemStore 安装同时写一个同步的 Vault。
- 迁移 Vault 只带走知识，不带走待处理任务、会话路由等本机状态。迁移前先运行 `memstore portability pause`，
  等 `memstore portability readiness` 报告 `ready`（采集和 Worker 已暂停，没有未完成的任务）。
- 安装器只管理 Codex，且只支持 macOS。模型调用需要联网和 Codex 登录；本地向量模型不能让提炼离线进行。
- 删除数据只是让 SQLite 复用空间，文件不会变小。要缩小文件，依次执行 `memstore portability pause`、
  `memstore runtime compact`、`memstore portability resume`。

## 健康状态

`memstore doctor --deep` 检查当前健康状况；`memstore status` 另外给出历史和计数。两者都支持 `--json`。

- `healthy`：当前检查都通过，也满足了所需的恢复证据。
- `observing`：恢复还待确认，或索引处在有时限的同步、重试期内。这既不是确认的故障，也不代表恢复已经完成。
- `degraded`：至少还有一项警告，看它的恢复条件。
- `error`：有完整性错误或检查错误要处理。

前台检索要在最后一次失败后连续十分钟没有新失败，并完成五次请求，才算恢复。光等待、返回空结果或取消请求都不算，
所以用得少时，`awaiting_verification` 可能会显示一阵。索引发布了待同步的版本后，相关警告自动消失。

治理和其他模型任务分开检查，`status --json` 会给出卡住的治理任务的错误和重试次数。因登录或连接失败卡住的任务，
在其他模型任务重新成功后会自动重试，最多两次，间隔六小时。修好原因后想自己恢复，先运行
`memstore operation retry RUN_ID --preview`，再去掉 `--preview` 运行，从失败的那一页接着做，已完成的页会保留。

`doctor` 还会校验 `config.toml` 里的 `[dreaming]`、`[jev]`、`[adapters]` 和 `[projects]`：拼错的键、无效的值或与已有项目冲突的 `container_roots` 会显示为 `runtime_config` 警告，并指出原因。

## 可选的 Jev 相关性过滤

不用 Jev，MemStore 也能正常工作。开启后，由一个远程模型给每次提问的候选打分，只注入分数达到阈值的。
在 `<runtime>/config.toml` 里加：

```toml
[jev]
enabled = true
threshold = 0.5      # 0–1
timeout_ms = 1300    # 50–1300
# proxy = "http://127.0.0.1:PORT"   # 只让 Jev 请求走这个 HTTP 代理
```

密钥可以放在 Worker 进程的环境变量 `JEV_MODEL_API_KEY` 里（LaunchAgent 不继承 shell 里 export 的变量，
MemStore 也不读 `.zshrc`），也可以单独一行写进 `<runtime>/secrets/jev-api-key`：属于你的普通文件，权限 `0600`，
不能是符号链接。这个文件每次请求都会读。凭据不要放进 Vault、TOML 文件或 Git。只配密钥不会开启远程调用。

工作方式：

- 每次提问发一个请求，最多 18 个记忆候选：本地选中的条目，加上 E5 和 BM25 融合排序后的次优条目（摘要与正文都已在长提示词里写明的自动候选会先记为 `already_in_prompt` 跳过，显式 `M:<id>` 引用豁免，ADR-0206）。每个候选附最多 300 token 的正文。新会话第一条提问还会把最多 3 条最近工作笔记搭车放进同一次请求（总数 ≤24），分数 ≥0.15 才附上（ADR-0204）。
- 请求还带上对话里最近的用户和助手消息、当前宿主助手身份（`current_agent`，用于拒绝仅限另一助手自身风格/行为的跨宿主规则，同时保留委派或调用规则，ADR-0205），不带身份相关的请求头。这些文字或任何候选里只要有疑似敏感的内容（比如凭据），
  这次请求就不发出。这不等于完全匿名；只有允许发给 TypeSafe 的内容才应开启 Jev。
- 分数达到 `threshold` 的条目保留下来，按 Jev 分数排序。本地排序较弱的候选要达到 0.6，且最多留 2 条。
- 模型固定为 `jev-1.13.0`。开启了 Jev 却没拿到判断时（没有凭据、出错、配额用尽、超时、内容敏感），只注入本地把握很大的条目，
  可能一条也没有，其余记为 `unfiltered_low_confidence`。不会立即重试，失败后的冷却期会自动结束。返回结果把所有候选都拒掉时，这次不注入。
- SessionStart 和显式检索不调用 Jev。
- 检索回执在 `timings.jev` 下记录状态、退回原因、耗时和用量；被过滤掉的条目标为 `jev_below_threshold`。

`[jev]` 整段校验，有未知的键就会以 `configuration_unavailable` 关闭 Jev，并注入完整的本地选择结果。TypeSafe 会对部分地区返回 HTTP 451；
设了 `proxy` 后，经代理的连接在请求之间保持不断开，因为经代理建立连接会用掉大部分时间预算。

## 维护

`memstore --help`（或在任何命令后加 `--help`）会列出全部常用命令。下面是日常使用之外最可能用到的。装好的命令知道 Vault 和 Runtime
在哪，在仓库里直接运行时要加 `--vault` 和 `--runtime`。

### 永久删除

删除单条记忆只能用命令行，只接受已归档的记忆，拒绝受保护的内容，还需要一份已验证的 Vault 备份。应用时必须和预览的目标、备份一致：

```sh
memstore purge-memory M:123 --backup /path/to/verified-vault-backup
memstore purge-memory M:123 --backup /path/to/verified-vault-backup \
  --gate <预览给出的 approvalDigest> --apply
```

Worker 会在准备并验证好自己管理的备份后，自动清除到期的归档。手动批量清除（`memstore purge preview|run`）同样需要另外验证过的备份。

### 把一个会话移到另一个项目

会话路由只对一个确定的 Codex thread ID 生效。之后这个 thread 的采集、自动检索和排队的提炼都用目标项目，即使工作目录没变；
其他 thread 和分叉出去的会话仍按各自的项目处理。

```sh
memstore project route-session --session-id THREAD_ID --project-id TARGET_PROJECT_ID --preview
```

路由不会搬动已经提炼出的知识。要把一个已有会话的记忆搬过去，用离线迁移：

```sh
memstore project migrate-session --session-id THREAD_ID \
  --from SOURCE_PROJECT_ID --project-id TARGET_PROJECT_ID --preview
```

应用前先暂停并停掉 Worker（`worker_control.worker_paused = 1`），并备份 Runtime 数据库和 Vault。迁移会移动这个会话的候选所关联的
当前项目记忆，给每条写一个新修订，编号、作者、正文和出处保持不变，同时装上会话路由。多个来源共用的记忆和目标项目里的冲突要另外复核。
可重放的迁移计划在 `<runtime>/state/session-migrations/`；中途中断时，只要 Worker 还停着，用同样的参数重试即可。
完成后重启 Worker 并取消暂停；检索快照重建好以后，检索恢复。

会话绑定以 JSON 文件存在 `<runtime>/state/session-projects/`。`memstore recall search` 接受 `--session-id`，
`memstore_search` 接受 `session_id`；不传时，显式检索按当前工作区的项目处理。

### 其他命令

| 命令 | 用途 |
| --- | --- |
| `memstore project status\|list\|collisions` | 查看目录如何对应到项目 |
| `memstore project register\|link\|unlink\|relink-root\|resolve-collision` | 管理项目的根目录 |
| `memstore review generate` | 重新生成 `Review Inbox.md` |
| `memstore capacity corpus status\|preview\|apply` | 按容量归档 |
| `memstore runtime backup --output PATH` | 备份 Runtime 数据库 |
| `memstore portability readiness` | 迁移 Vault 前确认采集和 Worker 已暂停、没有未完成的任务 |
| `memstore integration upgrade [--preview]` | 按安装时记录的路径，只更新 `memstore` 命令和通知程序 |
| `pnpm exec tsx scripts/prune-codex-eval-sessions.ts [--retain-days 14] [--apply]` | 对照 kaboo `ingest-file-snapshot.json` 的精确终态大小与时间，预览或清理专用 `codex_home`（如 `~/.codex-eval`）里的旧会话 `.jsonl`（拒绝 `~/.codex`，ADR-0207） |

## 开发

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm benchmark:retrieval
```

默认测试在干净的克隆里就能跑，会自己创建临时的 Vault 和 Runtime；不要让测试指向真实的 Vault。历史 Gate 和清除证据
（`pnpm evidence:gate3`、`evidence:gate4`、`evidence:gate5`、`evidence:purge`）会在 `artifacts/` 下生成本机 JSON，生成后再运行
`pnpm test:evidence`。

在仓库里对测试 Vault 试运行命令：

```sh
pnpm exec tsx src/cli/main.ts init --vault /tmp/test-vault --runtime /tmp/test-runtime --preview --json
pnpm exec tsx src/cli/main.ts recall search "package manager" \
  --vault /tmp/test-vault --runtime /tmp/test-runtime --json
```

装好的 CLI、Hooks 和 Worker 运行的都是这个仓库的 `dist/`，所以 `pnpm build` 会直接改变它们。构建后重启 Worker
（`launchctl kickstart -k gui/$(id -u)/com.leonyuanyaoyao.memstore.worker`）和 dashboard（`memstore dashboard restart`）。

开发规则先看 [AGENTS.md](AGENTS.md)，再看[源码地图](src/README.md)和要改的模块的 README。
[CONTEXT.md](CONTEXT.md) 定义术语，[SPEC.md](SPEC.md) 定义产品契约，[docs/adr/](docs/adr/) 记录设计决策。
历史 Gate 证据只是工程证据，不代表线上健康状况或记忆质量。

## 许可证

MemStore 使用 [MIT License](LICENSE)，版权所有 2026 Yuan Yao。第三方依赖和模型文件遵循各自的许可证。
你私人 Vault 里的内容不受本软件许可证约束。
