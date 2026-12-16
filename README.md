# MemStore

[English](README.md) | [简体中文](README.zh-CN.md)

MemStore is a long-term memory for coding agents. It records what happens in
Codex, Claude Code and Antigravity sessions, keeps the knowledge worth reusing
(rules, commands, decisions, pitfalls) as Markdown notes in an Obsidian Vault,
and adds the relevant notes to the agent's context each time you send a prompt.
You can read and edit every Memory in Obsidian, search it from an agent or the
command line, and browse it in a local web dashboard.

The program, your knowledge and the machine's working state live in separate places:

| Part | Location | Contents |
| --- | --- | --- |
| Program | this repository, cloned to a stable path | CLI, Hooks, MCP server, Skills, Worker, dashboard |
| Knowledge | an Obsidian Vault you choose | Memory notes, revisions, policy, Review Inbox, dreaming reports |
| Runtime | `~/Library/Application Support/MemStore` by default | SQLite state, captured events, receipts, embedding model, indexes, machine config |

## How it works

1. **Capture.** Hooks record each prompt, reply and tool call in the Runtime
   database, leaving out text you [mark private](#keep-text-private).
2. **Learn.** A background Worker turns captured work into Memory, by one of two paths:
   - *Per-turn distillation* (default): Codex `gpt-6-luna` extracts candidates
     from recent turns, and only candidates that pass admission checks become
     Durable Memory.
   - *Nightly dreaming* (opt-in, see [Nightly dreaming](#nightly-dreaming)): once
     a day, each Project's recent Sessions are extracted, merged, appraised for
     lasting value and checked against the repositories; in apply mode, what
     survives is written to the Vault.
3. **Inject.** On each prompt the Hook asks the Worker for related Memory, ranked
   by local E5 embeddings, keyword matching, scope and applicability rules, and
   optionally filtered by the Jev relevance model. Up to six items are added to
   the agent's context.
4. **Recall on demand.** Agents search and read full text through the
   `memstore-recall` Skill or MCP tools; you can use `memstore recall` or the dashboard.
5. **Govern.** The Worker keeps the active recall set within capacity, scheduled
   governance reviews stored Memory with Luna, and archived Memory is purged
   after its retention period.

Memory you write yourself is *Human-authored*; everything a model extracts is
*Agent-derived*. Agent-derived knowledge never overrides Human-authored Memory.

## Install on macOS

### Prerequisites

- macOS 13 or newer.
- Node.js `>=22.17.0 <23` and pnpm `>=10.25.0 <11`.
- Xcode Command Line Tools with Swift 6 and `codesign`, to build the notification helper.
- Codex CLI, signed in, with access to `gpt-6-luna` and `gpt-6.1-terra`. All model
  work runs through Codex. Setup only checks that a `codex` executable exists, so
  a missing login or model access shows up later as failing background work.
- Obsidian, with the Vault you want to use opened at least once.
- `~/.codex/config.toml`, created by Codex. Active mode also needs explicit boolean
  `generate_memories` and `use_memories` values in its `[memories]` section, so
  that rollback can restore them exactly.

### Install

Clone MemStore to a path that will stay put, then build and preview:

```sh
git clone https://github.com/LeonYuanYao/agent-mem-store.git ~/Applications/MemStore
cd ~/Applications/MemStore
./install.sh                              # build in the clone, then preview; nothing else is written
./install.sh --vault /path/to/Vault       # if more than one Vault qualifies
./install.sh --apply                      # install and start
```

Setup picks the single open Obsidian Vault, or the only registered one. With
`--apply`, Active mode (the default):

- downloads and verifies the E5-base q8 embedding model (about 295 MB) into the Runtime;
- creates the Vault policy, the Runtime config and the database;
- installs the `memstore` command in `~/.local/bin`, the Codex Hooks in
  `~/.codex/hooks.json`, the MCP server in `~/.codex/config.toml`, the three Skills
  as links in `~/.agents/skills/`, and the Worker LaunchAgent;
- starts the Worker and waits up to 30 seconds for its socket to accept connections;
- switches Codex over: backs up the Hook and config files, turns Codex native
  memory off (`generate_memories`, `use_memories`) and turns MemStore injection on.
  Native memory data is not read, moved or deleted;
- asks for macOS notification permission. Denying it only turns notifications off.

`./install.sh --mode shadow --apply` stops before the switch-over: MemStore
captures and learns but injects nothing, and Codex native memory settings stay as they are.

Every target setup manages is recorded in `<runtime>/install/ownership-manifest.json`,
together with the paths it was installed with, and files that existed before are
backed up under `<runtime>/install/backups/`. `<runtime>/install/setup.json` records
the mode you asked for.
Do not move or delete the clone afterwards: the command, Hooks, MCP server, Skills
and LaunchAgent all point into it. Add `--json` for automation; build progress
and errors go to stderr, and on success stdout carries only the final JSON result.

Check the installation:

```sh
memstore doctor --deep
memstore status
```

If setup reports that files were installed but the Worker is unavailable, fix what
`doctor --deep` reports and run the same command again. The installation stays in
Shadow until then, and the rerun resumes it. Codex may ask you to review the new
Hooks; `doctor --deep` reports Hooks that Codex has disabled or not yet reviewed.

### Upgrade

```sh
git pull
./install.sh --apply
memstore dashboard restart    # only if you installed the dashboard
```

Rerunning the installer rebuilds the program and restarts the Worker. Without
`--mode` it keeps the installation's mode: Active stays Active, Shadow stays Shadow
(the preview notes that `--mode active` switches it), and an Active setup whose
Worker failed to start resumes. `--mode shadow` on an Active installation is
refused; roll the switch-over back first (see [Uninstall](#uninstall)). On an Active
installation whose recorded switch-over still matches the Codex files, the rerun
refreshes the `memstore` command and the notifier and leaves the Hooks and Codex
config alone. An older installation that already switched over, and whose Hooks
and MCP entry match the current contract, is adopted
(`adopt_legacy_active_installation`) without rewriting them; unknown changes to
managed Hooks are rejected.

### Uninstall

On an Active installation, restore Codex first, then remove the managed targets:

```sh
memstore integration rollback-cutover --backup "<runtime>/cutover/<id>/manifest.json"
memstore integration uninstall --preview
memstore integration uninstall
```

Uninstall stops the Worker, then removes or restores what the manifest lists; if the
Worker cannot be stopped, nothing is removed. The preview lists the Worker stop and
every file it would remove or restore, including `~/.local/bin/memstore`, and flags
targets another tool has changed. Both integration commands first check that the files they restore still match what setup recorded,
and stop if another tool has changed them since; the originals are in
`<runtime>/install/backups/` and `<runtime>/cutover/`. The Vault, the Runtime data
and Codex native memory data stay where they are.

## Connect your agents

| | Codex | Claude Code | Antigravity |
| --- | --- | --- | --- |
| Set up by | `install.sh` | you, in `~/.claude/settings.json` | you, in `~/.gemini/config/hooks.json` |
| Hook events | SessionStart, UserPromptSubmit, PostToolUse, Stop, SessionEnd | the same five | SessionStart, PreInvocation, PostToolUse, Stop |
| Captures | always¹ | only while `[dreaming].enabled = true` | only while `[dreaming].enabled = true` |
| Injects | after the Active switch-over | with `MEMSTORE_INJECTION_MODE=active` | with `MEMSTORE_INJECTION_MODE=active` |
| Skills and MCP | installed | link or configure them yourself | link or configure them yourself |

¹ Unless `human_authored_only_injection = true` while dreaming is off.

All three run the same entry point, `node <repo>/dist/cli/hook.js <codex|claude|antigravity> <Event>`,
and share one store. For Claude Code, add the five hooks with these environment
variables in front of the command:

```sh
NODE_NO_WARNINGS=1 MEMSTORE_INJECTION_MODE=active \
MEMSTORE_RUNTIME_ROOT="$HOME/Library/Application Support/MemStore" \
MEMSTORE_VAULT_ROOT=/path/to/Vault \
/path/to/node22 <repo>/dist/cli/hook.js claude UserPromptSubmit
```

UserPromptSubmit must run synchronously to inject; the other four can be
`"async": true`, and SessionStart must be synchronous only if you turn on
SessionStart injection. Use an absolute path to Node 22 so the hooks do not depend
on which `node` comes first on `PATH`. The Claude Code Hook takes the Project from `CLAUDE_PROJECT_DIR`.
Antigravity runs PreInvocation once per model call; MemStore captures and injects
on the first call of each user turn only, and delivers Memory as a system message.
Its `hooks.json` entry is in the [Antigravity adapter guide](src/adapters/antigravity/README.md).

Setup installs the Skills for agents that read `~/.agents/skills/`. For Claude Code,
link `<repo>/skills/memstore-*` into `~/.claude/skills/`. Without an MCP server the
Skills fall back to the `memstore` command.

## Everyday use

### What injection looks like

By default each injection shows one line such as
`MemStore (UserPromptSubmit): 3 memories · 412 tokens` (see `hook_display` under
[Configuration](#runtimeconfigtoml)). In the model's context every item carries a
short tag, for example `[M:9339 S:P A:A R:C+]`:

- `M:9339` is the stable reference you can use in every command.
- `S:` is the scope: `P` for the current Project, `G` for Global.
- `A:` is the authority: `H` for Human-authored, `A` for Agent-derived.
- `R:` is the representation. `C+` means the full text holds more (steps,
  commands, details); read it with `memstore recall show M:<id> --detail full`.

The first injection in a conversation also explains these tags and tells the agent
to treat the items as candidates to check against the task and its instructions.

These budgets are upper limits:

- **UserPromptSubmit**: at most six items and 1,024 tokens. The whole lookup has
  a 1.5-second deadline; on timeout the prompt goes ahead without Memory.
- **SessionStart** (off by default): Project and Global background, at most 12
  items (lower it with `session_start_item_limit`) and 1,200 tokens, not ranked
  against any prompt.
- **Per conversation**: after 8,192 injected tokens only strongly matching items
  still qualify, at most two per prompt; nothing more is injected after 12,288.
- **Recent work** (whenever dreaming is enabled, in shadow mode too): when a
  Session has been idle for 20 minutes, a short note records where its work
  stands. Delivered at most once per Session on its first prompt, on top of the
  budgets above (ADR-0203); when Jev is enabled, up to three latest notes
  piggyback on the same Jev request and only relevant ones are attached, while
  pure continuation openers or Jev-off setups receive up to three directly
  (ADR-0204).

### Remember and recall

Ask the agent to remember something and it uses the `memstore-remember` Skill.
The same operations are available on the command line:

```sh
memstore remember assert --scope project --text "Use pnpm in this repository."
memstore remember doc --file notes/deploy.md --scope project      # or --lark URL
memstore remember extract --from file:notes/incident.md           # let MemStore distil it
```

- `assert` stores your exact words as Human-authored Memory. Repeating the same
  assertion returns the existing Memory unchanged.
- `doc` stores a whole document (a Markdown file, standard input, or a Feishu/Lark
  document through `lark-cli`) as one Human-authored Memory, found through a
  generated summary card. Importing the same source again revises it in place.
- `extract` distils a file (`file:<path>`), a recorded turn (`turn:<id>`), or
  the most recently captured turn or Session of the current Project
  (`current-turn`, `current-session`). With dreaming on it starts a dreaming run
  limited to that material, which writes Memory only in apply mode; otherwise it
  queues Luna extraction. The result is Agent-derived and still passes the usual checks.
- Project is the default scope. Use `--scope global` only for knowledge that holds
  everywhere.
- Every Memory sits in one of five categories, chosen for what it mainly tells an
  agent: `preference_constraint` (requirements and decisions), `architecture_contract`
  (how a system works), `workflow_environment_toolchain` (how to do something; how
  this machine is set up), `failure_recovery_hazard` (pitfalls and recovery) and
  `durable_reference` (where things are; background). Dreaming chooses one with the
  judge model; `assert` takes `--category` and otherwise uses `durable_reference`.
  Memory marked `safety` keeps the highest priority and is never archived
  automatically.

To search and read:

```sh
memstore recall search "release checklist"
memstore recall show M:9339 --detail full
memstore recall provenance M:9339
memstore recall related M:9339
memstore recall sources M:9339        # the conversation a dreaming Memory came from
```

Explicit search ranks by BM25 (with Chinese bigrams) fused with E5 similarity and
pages results under a token budget; it is not limited by the injection budgets.
When a Terra Codex home is configured, as it is for the MCP server setup installs,
`gpt-6.1-terra` decides which results on each page to keep. Reading a Memory with
`show`, `provenance` or `related` writes an explicit receipt, which also counts as
use of that Memory.

### Keep text private

- Wrap part of a prompt in `<pv>…</pv>` (or `<private>…</private>`) to remove
  that span before MemStore records, matches or sends the prompt to Jev. The
  agent's reply and tool calls in that turn are still recorded, so anything the
  agent repeats from the span is captured.
- Start a message with `p：` or `p:` to keep the whole turn out, reply included.

The agent itself still reads the prompt as written.

### Archive, restore, move and delete

Lifecycle commands preview by default and change nothing until you add `--apply`:

```sh
memstore archive M:123 --reason obsolete --apply
memstore restore M:123 --apply
memstore rescope M:123 --scope global --apply
memstore rescope M:123 --scope project --project-id msproj_... --apply
memstore recategorize M:123 --category failure_recovery_hazard --apply
```

- Archived Memory is no longer injected and is purged after the retention period
  (three months by default). Restoring it starts a fresh active cycle.
- A revision cannot change scope, so `rescope` writes a new Memory in the target
  scope with the same text, authority and startup setting, and archives the old
  one with a pointer to it.
- `recategorize` files a Memory under another category in a new revision; the text
  is unchanged. `--classify` has the judge model propose a category for every active
  Memory into a plan file, and `--plan FILE --apply` applies it, skipping Memory
  revised since.
- Permanent deletion is CLI-only and covered under [Maintenance](#maintenance).

MCP clients get the same archive, restore and rescope operations; omitting `apply`
previews the change.

### Dashboard

记忆宫殿·Dashboard is a local web UI over the same data:

- an overview with the palace floor plan: one hall per Project, one tile per
  Memory, colored by category; and what dreaming wrote, revised or flagged for
  review lately, across Projects, like the chat digest;
- the Memory library with filters, and each Memory's body, revisions, provenance,
  injection history and similar Memory;
- search, a semantic star map, Projects, injection receipts, dreaming runs,
  pending items and system health;
- a 3D palace (Three.js) with the relationships the data shows: same-hall highly
  similar pairs, cross-hall echoes, Memories injected together, themes, hubs,
  and Memories never injected (split into never offered by retrieval and offered
  but always left out). A similar pair or an echo can be archived on either side
  or marked as not the same right there, and an echo can also be moved to Global
  or another Project.

Archive, restore, rescope, recategorize, new Human-authored Memory, merges and the answers to dreaming's
suggestions call the same operations as the CLI, and the dashboard shows a preview
before each one applies. It cannot delete anything permanently.

```sh
memstore dashboard install            # preview
memstore dashboard install --apply    # write the LaunchAgent and start it
memstore dashboard open               # http://127.0.0.1:7788/
```

Setup does not install the dashboard; once installed it starts at every login.
`memstore dashboard status`, `restart` and `uninstall [--apply]` manage the service and
`memstore dashboard serve [--port N]` runs it in the foreground. It listens on
127.0.0.1 only, rejects requests addressed to other hosts and writes from other
origins, and logs to `<runtime>/state/dashboard.log`. Run `memstore dashboard restart`
after rebuilding MemStore. See [src/dashboard/README.md](src/dashboard/README.md).

### Skills and MCP tools

| Skill | Use |
| --- | --- |
| `memstore-recall` | Search Memory, then read full text, provenance or related knowledge by `M:<id>` |
| `memstore-remember` | Save an exact assertion, store a document, have MemStore distil a turn, Session or file, or move a Memory to another scope |
| `memstore-repair` | Investigate irrelevant retrievals (Bad Cases) with the user, through two approval gates |

The MCP server (registered in Codex as `memstore`; the package binary is
`memstore-mcp`) exposes `memstore_search`, `memstore_get`,
`memstore_provenance`, `memstore_related`, `memstore_report_irrelevant`,
`memstore_archive`, `memstore_restore` and `memstore_rescope`. It has no remember
tool and no permanent deletion. It reads `MEMSTORE_VAULT_ROOT` and
`MEMSTORE_RUNTIME_ROOT`, keeps stdout for the protocol and writes diagnostics to stderr.

## Nightly dreaming

Dreaming replaces per-turn distillation with one run per Project per day. It is off
by default. Turn it on in `<runtime>/config.toml`:

```toml
[dreaming]
enabled = true
mode = "apply"     # default "shadow": write reports only
host_skill_roots = ["~/.agents/skills", "~/.codex/skills", "~/.claude/skills"]
host_instruction_files = ["~/.codex/AGENTS.md", "~/.claude/CLAUDE.md"]
```

The Worker rereads this section as it works. Once enabled:

- New events go to dreaming instead of per-turn distillation; Luna work already
  queued still completes. Claude Code and Antigravity start capturing.
- After 03:00 (Asia/Shanghai) each Project gets one run over Sessions from the
  last seven days that have ended or been idle for two hours, at most 40 per run.
- A run extracts claims in chunks (Luna), merges them per claim type (Terra),
  keeps only items of lasting value (Terra), verifies each against the repository
  at its baseline commit with the read-only `msverify` tool (Luna), gives
  negative verdicts a defense pass (Terra), and sorts the results into tiers:
  inject, branch, searchable pool, review, drop.
- **Shadow mode** writes only reports under `<vault>/_MemStore/Dreams/` and
  Runtime tables; it never writes Memory. Recent-work notes are still written and
  injected. `总览.md` there
  lists what dreaming kept in the last 14 days, and each run has its own report
  with the verifier's evidence.
- **Apply mode** also writes the inject tier as Agent-derived Memory (policy
  version `dreaming-v1`), after comparing each item with the closest
  Human-authored Memory, earlier dreaming Memory and instruction-file sections in
  its scope. Human-authored Memory always wins. Rules in your own words
  are appraised like other knowledge and written once both the appraisal and the
  verifier find them lasting.

In a Git Project, knowledge that every agent working there already loads from
`host_skill_roots` or `host_instruction_files` is not written again. With `human_authored_only_injection = true`, set
`dreaming_injection = true` to let dreaming's Memory into automatic injection.

```sh
memstore dream status
memstore dream run --project-id PROJECT_ID     # run now, even while dreaming is off
memstore dream report [RUN_ID]                 # re-render reports and the overview
memstore dream apply --from 2026-10-16 --preview
memstore dream rollback [RUN_ID] [--apply]     # archive Memory one run (or every run) wrote
memstore dream digest [--since ISO]            # what dreaming changed, as a chat message
```

`dream apply` writes Memory unless you pass `--preview`.

**Rules for your instruction files.** Rules that hold in every session ("reply in
Chinese") are rarely similar enough to a prompt to be injected. When a Global
Memory is new or its text changes, the next run asks the judge model whether it is
such a rule and whether each of the `host_instruction_files` states it yet, and
suggests one sentence and where to put it. Editing those files rechecks only the
rules still suggested for them, so trimming a file never brings a rule back.
MemStore never edits those files. `memstore instructions [--refresh]` lists the
suggestions and `memstore instructions dismiss M:<id>` stops one;
`instruction_suggestions = false` turns this off.

**Merging fragments of one topic.** Dreaming writes one statement per fact, so a
topic can end up as several Memories that crowd each other out of injection. Once a
week the model looks at the themes made only of dreaming Memory in one hall, decides
which members are one topic, and drafts a merged Memory: a short statement that is
injected and the remaining facts. Each draft is then checked: every port, flag, path
and identifier of the members must still be in it, and a different model
(`merge_check_model`, default `gpt-6.2-sol`) compares it with the members for anything
lost, added or stated more widely. A draft that fails is revised once and checked
again. Drafts that pass are merged without asking (at most ten a week, never one
with a safety-marked member): the merged Memory is written and the members are
archived pointing at it. The rest wait in the dashboard's 待处理 with what the check
found, where you can edit and accept a draft, or run `memstore merges accept <id>`.
Every merge is listed in the overview's 「最近整理」 with 「撤销」, or undone with
`memstore merges undo <id>`, which restores the members and archives the merged
Memory. `memstore merges [--refresh]` lists drafts (or drafts, checks and merges
now), `memstore merges dismiss <id>` declines one for good, `merge_auto = false`
leaves every draft to you, and `merge_suggestions = false` turns this off.

**Older rule suggestions.** Runs from before ADR-0193 asked you about rules found
in your own words. `memstore rules [all]` lists any left;
`memstore rules accept <id> [--text TEXT] [--scope project|global]` keeps one as
your own Memory and `memstore rules dismiss <id>` drops it.

**Projects.** A Git repository is a Project. Once a Session has started in your
home directory, non-Git directories below it share that catch-all Project, from
which dreaming keeps only Global knowledge. Give a directory its own Project with
`memstore project register --path <dir> [--name <name>] --preview`, then without `--preview`.
`catch_all_projects = false` stops scheduling the catch-all Project, and
`skip_roots` stops dreaming for Projects whose every root lies under the listed
directories, such as an editor's per-run evaluation workspaces.

**Retired systems.** Declare a system you no longer use with `[[dreaming.retired]]`
(`note`, `paths`): dreaming stops extracting what only it holds and drops items
whose evidence lies only under its paths.

Model calls go through `codex exec` in a read-only sandbox. Calls in `~/.codex`
run with `--ephemeral`; a dedicated Codex home keeps their session files, so tools
that read Codex sessions can count the usage. See the
[SPEC](SPEC.md#nightly-dreaming) and ADR [0147](docs/adr/0147-nightly-dreaming.md),
[0148](docs/adr/0148-apply-dreaming-to-canonical-memory.md),
[0177](docs/adr/0177-keep-only-dream-items-of-lasting-value.md) and
[0193](docs/adr/0193-appraise-the-users-own-rules-instead-of-asking.md).

## Configuration

### `<runtime>/config.toml`

Machine-local settings. They stay out of the Vault and are read on each event or
request, so changes need no Worker restart unless noted.

**`[adapters]`**

| Key | Default | Effect |
| --- | --- | --- |
| `session_start_injection` | `false` | Inject Project and Global background at SessionStart |
| `session_start_item_limit` | `12` | At most this many SessionStart items, 1–12. An out-of-range value turns SessionStart injection off |
| `subagents_enabled` | `false` | Capture and inject subagent Sessions on all three hosts; this also captures Claude Code task-notification reports |
| `exec_sessions_enabled` | `true` | Serve standalone `codex exec` runs (Codex only); set `false` where they are mostly automation |
| `excluded_roots` | `[]` | Directories whose Sessions are neither captured nor injected, on all three hosts. `~` expands and a trailing `*` matches by name prefix (`/tmp/mcp_test_multi_*`). A prompt that starts with `ms：` or `ms:` turns MemStore back on for that Session |
| `human_authored_only_injection` | `false` | Inject only Human-authored Memory, filtered before ranking and Jev. While dreaming is off, Codex Hooks also stop capturing new events |
| `dreaming_injection` | `false` | With the previous switch on, also inject Memory that dreaming wrote |
| `hook_display` | `"summary"` | What Codex shows per injection: `off`, `summary` (one line with count and tokens), `items` (plus one line per Memory) or `full` (plus the exact injected text). `off` still shows capture failures. The model's context is the same in every mode |
| `claude_hook_display`, `antigravity_hook_display` | `"summary"` | The same for Claude Code and Antigravity; their capture failures go only to the hook's stderr |

Missing keys use the defaults above and unknown keys are ignored (`memstore doctor`
reports them). If the file cannot be parsed, or the two
injection switches hold invalid values, injection falls back to Human-authored
Memory only (and, with dreaming off, Codex stops capturing). An invalid value
anywhere in `[adapters]` resets the three display settings to `"summary"`. The
subagent and `codex exec` switches leave explicit MCP and Skill calls working, and
cannot remove context a subagent inherited from its parent.

**`[dreaming]`**

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `false` | Turn dreaming on |
| `mode` | `"shadow"` | `"apply"` writes the inject tier as Memory |
| `hour`, `timezone` | `3`, `"Asia/Shanghai"` | When each Project's daily run may start |
| `lookback_days` | `7` | Sessions considered per run; captured events are kept at least this long |
| `inactivity_minutes` | `120` | Idle time after which a Session without SessionEnd counts as ended |
| `max_sessions_per_run` | `40` | Sessions per run |
| `model` | `"gpt-6-luna"` | Extraction, verification and recent-work notes |
| `judge_model` | `"gpt-6.1-terra"` | Merge, appraisal, apply-time reconciliation, defense, refinement checks and instruction suggestions |
| `extract_effort`, `verify_effort` | `"medium"`, `"high"` | Reasoning effort for extraction and judging, and for verification and defense |
| `verify_parallelism`, `verify_batch_size` | `3`, `3` | Concurrent verifier calls and items per call |
| `appraise` | `true` | Keep only items of lasting value; runs started by `remember extract` are not appraised |
| `check_refinements` | `true` | Withdraw verifier rewrites that no longer say what the claim said |
| `recent_work`, `recent_work_idle_minutes`, `recent_work_days` | `true`, `20`, `7` | Recent-work notes, when to write them, how long they last |
| `catch_all_projects` | `true` | Schedule runs and write recent-work notes for the catch-all Project |
| `skip_roots` | `[]` | No scheduled runs or recent-work notes for Projects entirely under these directories; capture, injection and `dream run` are unaffected |
| `host_skill_roots` | `[]` | Skill directories agents load; knowledge that every agent working in a Project loads from them is not written as Memory |
| `host_instruction_files` | `[]` | Instruction files every session loads; apply treats them as Human-authored |
| `instruction_suggestions` | `true` | Suggest Global rules for `host_instruction_files` |
| `merge_suggestions` | `true` | Draft merges of one topic's dreaming Memories once a week |
| `merge_auto` | `true` | Check each draft with another model and merge the ones that pass |
| `merge_check_model` | `gpt-6.2-sol` | The model that checks merge drafts |
| `codex_home` | unset | Codex home for dreaming's model calls. When set it takes precedence over `MEMSTORE_LUNA_CODEX_HOME`; when unset, that variable is used (setup writes it into the Worker from `--luna-codex-home`, default `~/.codex`), then `~/.codex` |

The section is validated as a whole: an unknown or misspelled key makes it invalid,
and dreaming falls back to the defaults, which means off. `memstore doctor` reports
the offending key under `runtime_config`.

**`[projects]`**

| Key | Default | Effect |
| --- | --- | --- |
| `container_roots` | `[]` | Parent directories whose direct non-hidden plain (non-Git) child directories auto-register as independent Projects on first Session, even when an enclosing catch-all root (such as `~`) is registered (ADR-0209). Git repositories always take precedence |

Plain-directory Projects and hybrid workspaces (a plain root containing nested independent Git repositories) participate in nightly dreaming verification alongside Git repositories: nested Git repos verify against their Git baselines, while a single admitted plain root verifies against its live working tree with `.git`/virtualenv pruning, secret filtering and a self-evidence guard (ADR-0209).

**`[jev]`** configures the optional [Jev relevance filter](#optional-jev-relevance-filter).

### `<vault>/_MemStore/policy.toml`

Portable policy that travels with the Vault. Retention defaults:

| Key | Default | Effect |
| --- | --- | --- |
| `retention.archive_months` | `3` (written by `init`) | Archived Memory is purged after this period; protected Memory and explicit per-Memory dates follow the lifecycle rules |
| `retention.capture_payload_days` | `30` | Bodies of completed captured events are removed; the rows stay. With dreaming on, never less than `lookback_days + 1` |
| `retention.capture_dead_letter_payload_days` | `90` | The same for events that failed processing |
| `retention.injection_receipt_days` | `30` | Old receipts are removed, keeping protected evidence and daily summaries |
| `retention.sensitivity_metadata_days` | `15` | Old sensitivity diagnostics are removed |
| `retention.candidate_tombstone_days` | `180` | Body-free tombstones of expired Candidates are removed; Memory tombstones are not affected |

Capacity limits only the active recall Working Set: Memory moved out of it is
kept and can come back. Project defaults are a 2,500-item target, 3,500 hard limit
and 2,200 low-water mark; Global defaults are 300, 500 and 270.

`[corpus_retention]` (`mode = "off"` by default, or `"preview"`, `"apply"`) can also
archive Agent-derived Memory idle for 14 days when a Project holds more than 3,000
active Agent-derived items, or all Projects together more than 6,000, until they
are back at 2,700 and 5,500. Inspect it with `memstore capacity corpus status|preview`.

Governance needs the Worker's Luna Codex home. Incremental governance runs every
three days at 19:00, counted from 2026-09-11; full governance runs every Monday at
19:00. The timezone comes from `governance.timezone`, which `init` sets to
`Asia/Shanghai` and which cannot change afterwards. Missed runs are coalesced and
caught up, and restarts do not reset the interval.

## Storage and safety

| Location | Contents |
| --- | --- |
| `<vault>/Memories/` | Current Memory files, including archived Memory not yet purged |
| `<vault>/_MemStore/Revisions/` | Earlier revisions |
| `<vault>/_MemStore/policy.toml` | Retention, capacity and governance policy |
| `<vault>/_MemStore/Review Inbox.md` | Review items and operational notices |
| `<vault>/_MemStore/Dreams/` | Dreaming reports and `总览.md` |
| `<runtime>/config.toml` | Machine-local paths and settings |
| `<runtime>/state/memstore.sqlite` | Captured events, queues, candidates, receipts and other working state |
| `<runtime>/models/`, indexes | Embedding model and rebuildable indexes |

- Do not sync the live SQLite database or its WAL files through Obsidian.
- The Vault stores plain text and MemStore adds no encryption. Do not store
  passwords, tokens or other credentials as Memory.
- Two MemStore installations must not write to one synchronized Vault.
- Moving a Vault carries the knowledge but not pending jobs, Session routes or
  other machine state. Before moving it, run `memstore portability pause` and wait
  until `memstore portability readiness` reports `ready` (capture and Worker paused,
  no unfinished work).
- Only Codex setup is managed, and only on macOS. Model work needs network access
  and Codex authentication; the local embedding model does not make extraction offline.
- Deleting rows frees space for SQLite to reuse without shrinking the file. To
  shrink it, run `memstore portability pause`, `memstore runtime compact`, then
  `memstore portability resume`.

## Health

`memstore doctor --deep` checks current health; `memstore status` adds history and
counts. Both accept `--json`.

- `healthy`: current checks pass, including any required recovery evidence.
- `observing`: recovery still needs confirmation, or the index is within a bounded
  synchronization or retry period. It is neither a confirmed outage nor proof that
  recovery is complete.
- `degraded`: at least one warning remains; inspect its recovery condition.
- `error`: an integrity or inspection error needs attention.

Foreground recovery needs ten minutes without a new failure and five completed
requests after the last one; waiting, empty results or cancelled requests do not
count, so sparse use can leave `awaiting_verification` showing for a while. Index
warnings clear when the outstanding generation is published.

Governance is checked separately from other model work, and `status --json` shows
a blocked run's error and retry counts. A run blocked by a login or connection
failure is retried automatically, at most twice and six hours apart, once other
model work succeeds again. To resume it yourself after fixing the cause, run
`memstore operation retry RUN_ID --preview`, then again without `--preview`; it
continues from the failed page and keeps completed pages.

`doctor` also validates `[dreaming]`, `[jev]`, `[adapters]` and `[projects]` in `config.toml`: a
misspelled key, invalid value, or conflicting `container_roots` entry shows up as a `runtime_config` warning naming the key.

## Optional Jev relevance filter

MemStore works without Jev. With it, a remote model scores the candidates for each
prompt and only those scoring at least a threshold are injected. Add to `<runtime>/config.toml`:

```toml
[jev]
enabled = true
threshold = 0.5      # 0–1
timeout_ms = 1300    # 50–1300
# proxy = "http://127.0.0.1:PORT"   # send only Jev requests through an HTTP proxy
```

Provide the key as `JEV_MODEL_API_KEY` in the Worker's environment (a LaunchAgent
does not inherit shell exports, and MemStore does not read `.zshrc`), or as a single
line in `<runtime>/secrets/jev-api-key`: a regular file owned by you, mode `0600`,
not a symlink. The file is read on each request. Keep credentials out of the Vault,
TOML files and Git. A key alone does not enable cloud calls.

How it behaves:

- Each prompt sends one request with up to 18 Memory candidates: the local
  selection plus the next best by rank fusion of E5 and BM25 (skipping
  automatic candidates whose compact and full text are already stated in a long
  prompt as `already_in_prompt`, while preserving explicit `M:<id>` references,
  ADR-0206). Each candidate includes up to 300 tokens of its text. On a
  Session's first prompt, up to three eligible recent-work notes piggyback on
  the same request (within the 24-item cap) and are kept at `>= 0.15` (ADR-0204).
- The request also carries recent user and assistant messages from the
  conversation, the active host assistant (`current_agent`, so Jev rejects
  style/behavior rules restricted to a different coding assistant while keeping
  delegation or invocation rules, ADR-0205), and no identity headers. If any of
  that text or any candidate looks sensitive (a credential, for example), the
  request is not sent. This is not full anonymization; enable Jev only for
  content you may send to TypeSafe.
- Kept items are those scoring at least `threshold`, ordered by Jev's score.
  Candidates that ranked weakly locally need at least 0.6, and at most two are kept.
- The pinned model is `jev-1.13.0`. When Jev is enabled but gives no judgment
  (missing credentials, errors, quota limits, timeouts, sensitive text), only
  near-certain local items are injected, possibly none; the rest are recorded as
  `unfiltered_low_confidence`. There is no immediate retry, and failure cooldowns
  expire on their own. A response that rejects everything injects nothing.
- SessionStart and explicit search do not call Jev.
- Receipts record its state, fallback reason, latency and usage under `timings.jev`;
  filtered items carry `jev_below_threshold`.

`[jev]` is validated as a whole; an unknown key turns Jev off with
`configuration_unavailable`, and the full local selection is injected. TypeSafe rejects some regions with HTTP 451; the
`proxy` setting keeps the proxied connection alive between requests because the
handshake through a proxy costs most of the time budget.

## Maintenance

`memstore --help` (or `--help` after any command) lists the commands. The ones
below are those you are most likely to need beyond everyday use. Installed commands
know their Vault and Runtime; repository-local runs need `--vault` and `--runtime`.

### Permanent deletion

Deleting one Memory is CLI-only, accepts Archived Memory only, refuses protected
content and requires a verified Vault backup. Apply is bound to the previewed target
and backup:

```sh
memstore purge-memory M:123 --backup /path/to/verified-vault-backup
memstore purge-memory M:123 --backup /path/to/verified-vault-backup \
  --gate <approvalDigest-from-preview> --apply
```

The Worker purges expired archives on its own after preparing and verifying its
managed backup. Manual bulk purge (`memstore purge preview|run`) also needs a
separately verified backup.

### Move a Session to another Project

A Session route applies to one exact Codex thread ID. Future capture, automatic
recall and queued extraction for that thread use the target Project even if the
working directory stays the same; other threads and forks keep their own Project.

```sh
memstore project route-session --session-id THREAD_ID --project-id TARGET_PROJECT_ID --preview
```

Routing does not move knowledge already extracted. To move an existing Session's
Memory, use the offline migration:

```sh
memstore project migrate-session --session-id THREAD_ID \
  --from SOURCE_PROJECT_ID --project-id TARGET_PROJECT_ID --preview
```

Before applying, pause and stop the Worker (`worker_control.worker_paused = 1`) and
back up the Runtime database and the Vault. The migration moves current Project
Memory linked by the Session's candidates, gives each a new revision, keeps IDs,
authorship, body and provenance, and installs the route. Shared-source Memory and
target collisions need separate review. Its replayable plan lives under
`<runtime>/state/session-migrations/`; an interrupted move can be retried with the
same arguments while the Worker stays stopped. Restart and unpause the Worker
afterwards; recall resumes once the retrieval snapshot is rebuilt.

Session bindings are JSON files under `<runtime>/state/session-projects/`.
`memstore recall search` accepts `--session-id` and `memstore_search` accepts
`session_id`; without one, explicit tools use the current workspace's Project.

### Other commands

| Command | Purpose |
| --- | --- |
| `memstore project status\|list\|collisions` | Show how directories resolve to Projects |
| `memstore project register\|link\|unlink\|relink-root\|resolve-collision` | Manage Project roots |
| `memstore review generate` | Regenerate `Review Inbox.md` |
| `memstore capacity corpus status\|preview\|apply` | Capacity-based archiving |
| `memstore runtime backup --output PATH` | Back up the Runtime database |
| `memstore portability readiness` | Check that capture and the Worker are paused with no unfinished work, before moving the Vault |
| `memstore integration upgrade [--preview]` | Refresh only the `memstore` command and the notifier, from the paths recorded at installation |
| `pnpm exec tsx scripts/prune-codex-eval-sessions.ts [--retain-days 14] [--apply]` | Preview or delete old `.jsonl` files from a dedicated `codex_home` only after verifying exact final size and mtime in kaboo's `ingest-file-snapshot.json` (refuses `~/.codex`, ADR-0207) |

## Development

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm benchmark:retrieval
```

The default test suite is self-contained in a clean clone and creates its own
temporary Vaults and Runtimes; never point tests at a real Vault. Historical Gate
and purge evidence (`pnpm evidence:gate3`, `evidence:gate4`, `evidence:gate5`,
`evidence:purge`)
writes machine-local JSON under `artifacts/`; run `pnpm test:evidence` after
generating it.

To try a command against a test Vault from the checkout:

```sh
pnpm exec tsx src/cli/main.ts init --vault /tmp/test-vault --runtime /tmp/test-runtime --preview --json
pnpm exec tsx src/cli/main.ts recall search "package manager" \
  --vault /tmp/test-vault --runtime /tmp/test-runtime --json
```

The installed CLI, Hooks and Worker run this checkout's `dist/`, so `pnpm build`
changes them. After building, restart the Worker
(`launchctl kickstart -k gui/$(id -u)/com.leonyuanyaoyao.memstore.worker`) and the
dashboard (`memstore dashboard restart`).

Start with [AGENTS.md](AGENTS.md) for development rules, then the
[source map](src/README.md) and the README of each module you change.
[CONTEXT.md](CONTEXT.md) defines the terms, [SPEC.md](SPEC.md) the contracts and
[docs/adr/](docs/adr/) records the decisions. Historical Gate evidence is
engineering evidence from when it was produced; it says nothing about live health or memory quality.

## License

MemStore is licensed under the [MIT License](LICENSE), copyright 2026 Yuan Yao.
Third-party dependencies and model artifacts retain their respective licenses.
Your private Vault content is separate from this software license.
