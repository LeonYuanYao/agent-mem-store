# MemStore

[English](README.md) | [简体中文](README.zh-CN.md)

MemStore is a program/data-separated long-term memory system for coding agents.
The program lives in this repository; Canonical Memory lives in a user-selected
Obsidian Vault; machine execution state lives under an explicit runtime root.

The repository includes a preview-first macOS installer for Codex. It builds the
program and notifier, discovers an Obsidian Vault, prepares the local E5 model,
managed-merges Hooks/MCP/Skills, starts the Worker, and verifies foreground
retrieval. Canonical Memory, machine Runtime data, and the program checkout stay
separate. Use `memstore status` and `memstore doctor --deep` for live inspection.

## Install on macOS

### Prerequisites

- macOS 13 or newer.
- Node.js `>=22.17.0 <23` and pnpm `>=10.25.0 <11`.
- Xcode Command Line Tools with Swift 6 and `codesign`.
- Codex CLI installed, authenticated, and entitled to `gpt-6-luna` and
  `gpt-6.1-terra` (explicit retrieval adjudication and dreaming judgments). The current adapters use Luna with `medium` reasoning and
  Terra with `low` reasoning, both with `service_tier="default"` (not Fast mode).
- Obsidian with the intended Vault opened at least once.
- `~/.codex/config.toml` created by Codex. Active setup also requires explicit
  boolean `generate_memories` and `use_memories` values in its `[memories]`
  section so rollback can restore the exact previous state.

Clone MemStore into a path that will remain stable, then ask it for a preview:

```sh
git clone https://github.com/LeonYuanYao/agent-mem-store.git ~/Applications/MemStore
cd ~/Applications/MemStore
./install.sh
```

The default command builds repository-local artifacts and prints a zero-write
preview of all user configuration, Vault, and Runtime effects. It automatically
selects the single open Obsidian Vault, or the only registered Vault. If several
Vaults are equally eligible, pass the intended one explicitly:

```sh
./install.sh --vault /path/to/Obsidian/Vault
```

After reviewing the preview, apply it:

```sh
./install.sh --apply
```

The first apply downloads and verifies approximately 295 MB for E5-base q8.
Active mode is the default: it creates a reversible cutover backup, disables
Codex native memory flags, and activates MemStore injection without reading,
moving, importing, or deleting native memory data. To observe capture and
retrieval without injection or native-memory replacement, choose Shadow:

```sh
./install.sh --mode shadow --apply
```

Setup requests macOS notification permission after the Worker is ready. Denying
it does not disable capture, governance, retrieval, or the Obsidian Review Inbox;
the final result reports the notification state explicitly.

Verify the installation from any directory:

```sh
~/.local/bin/memstore doctor --deep
~/.local/bin/memstore status
```

`setup` waits up to 30 seconds for the foreground Worker socket. If setup reports
that files were installed but the Worker is unavailable, run the deep doctor and
retry the same setup command after correcting the reported prerequisite. The
partial installation stays in Shadow and leaves Codex native memory unchanged;
the retry resumes it. Re-running setup after a successful Active installation is
also safe: it verifies and preserves the recorded cutover instead of applying a
second one. A legacy MemStore installation whose current Active MCP and Hook
contracts are still exact is offered as `adopt_legacy_active_installation`:
apply records a fresh ownership and rollback baseline without rewriting current
Codex configuration, Hook content, or knowledge data. Any unknown managed Hook
change or unrelated target drift is rejected. Do not move or delete the Git
checkout after installation: the managed CLI, Hooks, MCP server, Skills, and
LaunchAgent intentionally reference this reviewed program location.

For automation, add `--json`. Build progress goes to stderr and stdout contains
only the final JSON envelope:

```sh
./install.sh --vault /path/to/vault --apply --json
```

## Everyday use

### Memory capture and retrieval

The Codex integration captures session events for background extraction. Luna
produces Agent-derived candidates; only admitted Durable Memory participates in
normal recall. Human-authored assertions retain their authority, and Project
knowledge does not automatically become Global knowledge.

Automatic capture and injection are **disabled for Codex subagents by default**.
To enable them, add `subagents_enabled = true` to the existing `[adapters]` section
in `<runtime>/config.toml`. Use `false` to disable them again. Hooks read this on
each event; no Worker restart is needed. Missing, invalid or unreadable settings
keep subagents disabled. Primary sessions, including standalone `codex exec`,
keep their normal behavior. Unknown session identity produces a body-free
`session_kind_unknown` notice and skips that event; the next event retries identification.

Standalone `codex exec` runs are captured like any primary session by default. On a
machine where they are mostly automation (E2E harnesses, evaluators, delegated
reviews), set `exec_sessions_enabled = false` in `[adapters]` to skip their capture
and injection the same way. Missing or invalid settings keep the default
([ADR-0170](docs/adr/0170-opt-codex-exec-sessions-out.md)).

To keep Sessions started in particular directories out of MemStore, such as an
editor's per-instance AI workspaces or an evaluation runner's per-case workspaces,
list them in `[adapters].excluded_roots` (`~` expands; a trailing `*` matches sibling
directories by name prefix, for example `/tmp/mcp_test_multi_*`). Their Codex and
Claude Code hooks capture and inject nothing. A prompt that starts with `ms：` or
`ms:` turns MemStore back on for that Session
([ADR-0173](docs/adr/0173-exclude-sessions-under-configured-roots.md)).

This switch leaves explicit MCP/Skill operations available, preserves already
captured work, and cannot remove inherited parent context. Results returned to
the parent can still be captured there. Codex native memory has separate controls:
set `use_memories = false` and `generate_memories = false` under `[memories]` in
the custom agent's TOML file. See the official [memory controls](https://learn.chatgpt.com/docs/customization/memories)
and [custom agent configuration](https://learn.chatgpt.com/docs/agent-configuration/subagents).

SessionStart background injection is **off by default**. To opt in, set
`session_start_injection = true` in `[adapters]` in `<runtime>/config.toml`.
Missing or unreadable settings keep it off. The Hook reads the switch on every
SessionStart; capture remains enabled and UserPromptSubmit retrieval is unchanged.
The first non-empty prompt injection includes the memory legend when needed.
Disabling the switch cannot remove memory text already present in a conversation.

When enabled, SessionStart selects project/global background, with a maximum of 12 items and
1,200 tokens. It does not rank against the first user prompt. UserPromptSubmit
performs task-related retrieval, with a target of 600 tokens, a maximum of 1,024
tokens, and at most six items. These are ceilings, not quotas. Retrieved items
can be irrelevant or overlap; the agent must apply the current task and explicit
instructions before using them. `<memstore-candidates>` labels possible retrieval
matches, not unapproved lifecycle Candidates.

Automatic injection and explicit retrieval have different budgets. Use the
managed `memstore-recall` Skill to search and read full memories when the injected
context is insufficient; the automatic limits above are not explicit-search limits.
`memstore recall sources M:<id>` shows the conversation a dreaming Memory came from
([ADR-0162](docs/adr/0162-show-the-conversation-a-memory-came-from.md)).

To keep text out of MemStore, wrap it in `<pv>…</pv>` (or `<private>…</private>`),
or start the message with `p：` to keep the whole turn out. The agent still reads
it; MemStore does not capture it, match it or send it to Jev
([ADR-0161](docs/adr/0161-keep-text-marked-private-out-of-memstore.md)).

### Nightly dreaming (shadow mode)

Dreaming replaces per-turn distillation with a nightly run that extracts per Session, verifies against the repositories and tiers the result. It is off by default; enable it in machine-local `<runtime>/config.toml`:

```toml
[dreaming]
enabled = true
host_skill_roots = ["~/.agents/skills", "~/.codex/skills", "~/.claude/skills"]
```

When enabled:

- New captured events go to dreaming instead of per-turn distillation and Session consolidation; queued Luna work still completes. Capture resumes even with `human_authored_only_injection`; injection authority is unchanged.
- Each Project runs once a day after 03:00 (Asia/Shanghai) over Sessions that ended in the last 7 days: chunked extraction with tool output → merge per claim type → verification with `msverify`, which reads every repository at its baseline commit → a defense pass for negative verdicts → inject, branch, pool, review and drop tiers.
- Shadow mode writes only reports under `<vault>/_MemStore/Dreams/` and runtime tables. **It never writes canonical Memory or changes injection.** `总览.md` there lists what dreaming kept in the last 14 days, global knowledge first; each run also has its own report with the verifier's evidence.
- With `mode = "apply"` the inject tier is also written as canonical Memory (agent-derived, policy version `dreaming-v1`), after comparison with the closest existing Memory in its scope; Human-authored Memory always wins. Rules in the user's own words are appraised like other knowledge and written without asking the user once both the appraisal and the verifier find them lasting ([ADR-0193](docs/adr/0193-appraise-the-users-own-rules-instead-of-asking.md)); `memstore rules` still answers the suggestions of earlier runs ([ADR-0191](docs/adr/0191-let-the-user-decide-on-the-rules-dreaming-finds.md)). `[adapters].dreaming_injection = true` admits it to automatic injection while `human_authored_only_injection` keeps other agent-derived Memory out. See [ADR-0148](docs/adr/0148-apply-dreaming-to-canonical-memory.md).
- Non-Git directories below the home directory all resolve to one catch-all Project once a Session has started in the home directory, and dreaming keeps only global knowledge from it. Give a directory its own Project with `memstore project register --path <dir> [--name <name>]` (`--preview` first), and set `catch_all_projects = false` in `[dreaming]` to stop scheduling runs for the catch-all Project. See [ADR-0171](docs/adr/0171-register-roots-below-the-catch-all-project.md).
- `skip_roots = ["~/Library/Application Support/SomeEditor"]` in `[dreaming]` stops dreaming for Projects whose every root lies under one of these directories, such as an editor's per-run evaluation workspaces: no nightly run and no recent-work notes. Their Sessions are still captured, and `remember extract` still works. See [ADR-0172](docs/adr/0172-skip-dreaming-under-configured-roots.md).

Claude Code shares the same store: run `node <repo>/dist/cli/hook.js claude <Event>` with `MEMSTORE_RUNTIME_ROOT` from the SessionStart, UserPromptSubmit, PostToolUse, Stop and SessionEnd hooks in `~/.claude/settings.json`. With dreaming enabled the hooks capture sessions; with `MEMSTORE_INJECTION_MODE=active` and a synchronous UserPromptSubmit hook they also inject memory like Codex (`[adapters].claude_hook_display` sets the line shown, default `summary`). See [ADR-0149](docs/adr/0149-inject-memory-into-claude-code.md).

Antigravity (CLI, App and IDE) shares it too: run `node <repo>/dist/cli/hook.js antigravity <Event>` with the same environment from the SessionStart, PreInvocation, PostToolUse and Stop hooks in `~/.gemini/config/hooks.json`. PreInvocation stands in for a submitted prompt: only the first model call of a user turn is captured and gets the injection, as a system message (`[adapters].antigravity_hook_display`, default `summary`, sets the line shown). See [ADR-0192](docs/adr/0192-capture-and-inject-in-antigravity.md) and the [adapter guide](src/adapters/antigravity/README.md).

Run once by hand and inspect runs:

```sh
memstore dream run --project-id PROJECT_ID
memstore dream status
memstore dream report [RUN_ID]   # re-render reports and the overview
memstore dream apply --from 2026-10-16 --preview   # what apply mode would write
memstore dream rollback [RUN_ID] [--apply]          # archive Memory dreaming wrote
memstore dream digest [--since ISO]                 # what dreaming changed, as a chat message
memstore instructions [--refresh]                   # Global rules suggested for the instruction files
memstore instructions dismiss M:<id>                # never suggest this one again
memstore rules [all]                                # your own rules dreaming found, waiting for you
memstore rules accept <id> [--text TEXT] [--scope project|global]  # keep one as your own Memory
memstore rules dismiss <id>                         # do not keep it
```

Rules that hold in every session ("reply in Chinese", "never touch the proxy") are rarely similar
enough to a prompt to be injected. When Global Memories or the `host_instruction_files` change, the
next dream run has the judge model find such rules that a file does not state yet and suggests the
text and the entry to merge it into; the digest lists new suggestions once. MemStore never edits
those files (`instruction_suggestions = false` turns this off;
[ADR-0181](docs/adr/0181-suggest-global-rules-for-the-instruction-files.md)).

A Session idle for 20 minutes gets a short note of where its work stands; the first
prompt of the next Session in the Project receives the latest three
([ADR-0164](docs/adr/0164-recent-work-notes-for-the-next-session.md), [ADR-0174](docs/adr/0174-inject-three-recent-work-notes.md); `recent_work = false` turns it off).

Declare a system you no longer use with `[[dreaming.retired]]` (`note`, `paths`): dreaming stops
extracting what only it holds and drops items whose evidence lies only under its paths. Subagents
(Codex subagent Sessions, Claude Code `agent_id` hook events and task-notification reports) are
neither captured nor retrieved for unless `[adapters] subagents_enabled = true`
([ADR-0165](docs/adr/0165-retired-systems-and-subagents-out-of-dreaming.md)).

Model calls go through Codex (`codex_home`, default `~/.codex`; independent of the legacy Luna adapter). In `~/.codex` they run with `--ephemeral`; set `codex_home` to a Codex home kept for such calls to keep their session files, so tools that read Codex sessions count their token usage ([ADR-0189](docs/adr/0189-keep-model-call-sessions-in-a-dedicated-codex-home.md)). Models: Luna medium for extraction, Luna high for verification (`model`, `extract_effort`, `verify_effort`, `verify_parallelism`); merge, apply-time reconciliation and defense use `judge_model`, default `gpt-6.1-terra` ([ADR-0157](docs/adr/0157-terra-for-dreaming-judgments.md)). See the Nightly dreaming section of the [SPEC](SPEC.md) and [ADR-0147](docs/adr/0147-nightly-dreaming.md).

### Skills and MCP tools

Setup manages three Skills:

- `memstore-recall`: search memories, read by ID, and inspect provenance or related knowledge.
- `memstore-remember`: save an exact Human-authored assertion or queue Luna extraction
  from a turn, session, or file. Project is the default scope; Global requires an
  explicit request. Extraction is asynchronous and still passes admission checks.
- `memstore-repair`: guide a user-initiated investigation of irrelevant-retrieval
  Bad Cases; it does not authorize silent background code repair.

The MCP server exposes `memstore_search`, `memstore_get`, `memstore_provenance`,
`memstore_related`, `memstore_report_irrelevant`, `memstore_archive`,
`memstore_restore`, and `memstore_rescope`. Remembering uses the Skill/CLI path;
physical deletion is CLI-only.

### Dashboard (记忆宫殿·Dashboard)

A local web UI for browsing, visualizing and managing every memory: an overview
with the palace floor plan (projects as halls, memories as tiles colored by
category), the memory library with filters, memory detail (body, revisions,
provenance, injection history, similar memories), search, a semantic star map,
projects, injection history, dreaming runs, pending items and system health.
Archive, restore, rescope and new Human-authored memories go through the same
preview-then-apply operations as the CLI.

Install it once; it then starts at every login:

```sh
memstore dashboard install            # preview
memstore dashboard install --apply    # write the LaunchAgent and start it
memstore dashboard open               # http://127.0.0.1:7788/
```

`memstore dashboard status|restart|uninstall [--apply]` manage the service, and
`memstore dashboard serve [--port N]` runs it in the foreground. It listens on
127.0.0.1 only and rejects requests addressed to other hosts or writes from other
origins. After rebuilding MemStore, run `memstore dashboard restart`. See
[src/dashboard/README.md](src/dashboard/README.md).

### Storage, governance, and retention

| Location | Purpose |
| --- | --- |
| `<vault>/Memories/` | Current canonical memory files, including retained archived memories |
| `<vault>/_MemStore/Revisions/` | Historical memory revisions |
| `<vault>/_MemStore/policy.toml` | Portable governance, retention, and capacity policy |
| `<vault>/_MemStore/Review Inbox.md` | Generated review and operational notices |
| `<runtime>/config.toml` | Machine-local paths and adapter settings |
| `<runtime>/state/memstore.sqlite` | Queues, candidates, receipts, and other execution state |

The default Runtime is `~/Library/Application Support/MemStore`. Embedding models
and rebuildable indexes also live under Runtime, outside the Vault. Do not sync
the live SQLite database or its WAL files through Obsidian.

Incremental governance (internal type `weekly`) runs every three days at 19:00,
anchored to 2026-09-11. Full governance (internal type `monthly`) runs every Monday
at 19:00, using the fixed `Asia/Shanghai` timezone. Missed occurrences are coalesced
for catch-up; restarts do not reset the calendar interval.
The schedule does not follow travel-related changes to the machine timezone.

Default retention settings in `policy.toml` are:

- `retention.archive_months = 3`: eligible archived memories are automatically
  physically purged after their retention deadline. Protected memories and explicit
  per-memory deadlines are handled by the lifecycle rules. The Worker prepares and
  verifies its managed backup before scheduled purge; manual purge commands below
  require a separately supplied verified backup.
- `retention.capture_payload_days = 30`: completed capture payloads are removed after 30 days, dead-letter payloads after `capture_dead_letter_payload_days` (default 90). Event rows remain without bodies. With dreaming enabled the period never drops below its lookback. Freed space is reused; to shrink the file, run `memstore portability pause`, `memstore runtime compact`, then `portability resume`.
- `retention.sensitivity_metadata_days = 15`: old sensitivity diagnostics are cleaned up.
- `retention.injection_receipt_days = 30`: eligible old injection receipts are cleaned
  up, with protected evidence retained and daily summaries recorded.
- `retention.candidate_tombstone_days = 180`: candidate tombstone retention; this does
  not set the retention of canonical Memory tombstones.

Deletion frees space for SQLite reuse; it does not necessarily shrink the database
file immediately. Retention maintenance is distinct from database compaction.

Capacity governance limits the active recall Working Set. Project defaults are a
2,500-item target, 3,500 hard limit, and 2,200 low-water target; Global defaults are
300, 500, and 270. Exclusion from the Working Set preserves the memory and is
distinct from archive or physical deletion, so the total retained knowledge count
can exceed the Working Set limit.

### Support and safety boundaries

The managed host integration currently targets Codex on macOS. A Claude Code
adapter is not included. Model calls use Codex authentication and require network
access; local embedding does not make background extraction fully offline.

The Vault stores plaintext knowledge; MemStore provides no application-level
encryption. Do not store passwords, tokens, or credentials as memories. The current
design does not support two MemStore writers sharing one synchronized Vault.
Moving a Vault preserves portable knowledge, not pending jobs, session routes, or
machine execution state; inspect `portability readiness` before migration.

See [SPEC.md](SPEC.md) for detailed contracts and [the ADRs](docs/adr/) for decisions.
Historical Gate evidence is engineering evidence, not a live health or memory-quality
report. Inspect the running installation and review actual retrievals separately.

## Development and operations

### Optional Jev relevance filtering

MemStore works without Jev: local embedding, lexical matching and applicability
rules remain the default. To enable an additional UserPromptSubmit filter, add
this section to machine-local `<runtime>/config.toml`:

```toml
[jev]
enabled = true
threshold = 0.5
timeout_ms = 1300
```

Provide `JEV_MODEL_API_KEY` to the Worker process, or provision the key as a single
line in `<runtime>/secrets/jev-api-key` (directory mode `0700`, file mode `0600`,
owned by the Worker user, no symlink). A macOS LaunchAgent usually does not inherit
interactive shell exports. MemStore does not source `.zshrc`. Keep credentials
out of the Vault, TOML and Git. Omit this section or set `enabled = false` to use
only local retrieval; a key alone does not enable cloud calls.

Enabling Jev sends the current prompt, limited context-dependent user history and
up to six selected memory representations to TypeSafe. Identity headers are
removed and detected credential patterns skip transmission; this is not complete
anonymization. Only enable it for content you may send to that provider.

TypeSafe rejects some regions with HTTP 451 (`http_error` in receipts). Set
`proxy = "http://127.0.0.1:PORT"` in `[jev]` to send only Jev requests through an
HTTP proxy (CONNECT tunnel); connections stay alive between requests and resume
their TLS session, because the handshake through a proxy costs most of the budget.

To restrict automatic injection to Human-authored knowledge, set
`human_authored_only_injection = true` in the existing `[adapters]` section of
`<runtime>/config.toml`. SessionStart and UserPromptSubmit filter authority before
ranking and Jev, including local fallback. Direct Human assertions and memories
classified as Human-authored after manual edits remain eligible; model extraction
remains Agent-derived even when explicitly requested. Relevance, scope, validity
and deduplication still apply. False restores the original candidate range and is
the default in a valid configuration. After installing this version, the switch
is read on each request without rebuilding the index or restarting the Worker.
An unavailable or invalid configuration document restricts injection to humans.
While true, all Codex Hooks skip new automatic capture. Eligible foreground
injection remains available without first saving the event. Existing captured
evidence and queued extraction, consolidation and Candidate work continue under
their normal policies; newly produced Agent-derived memories stay out of
automatic injection. Explicit saves/searches and stored knowledge remain
available. Setting false also resumes new Hook capture. Retrieval receipts still
support injection accounting and deduplication, without entering distillation.
Previously injected conversation context cannot be retracted.

The pinned model `jev-1.13.0` keeps scores at least 0.5, preserving local order.
Missing credentials, offline service, quota limits, invalid responses or timeout
return the original local candidates. Calls have no immediate retry, a default
and maximum 1,300 ms budget, and a 200 ms reserve inside the 1,500 ms foreground
deadline. Local retrieval can reduce the time available to Jev.
Failure cooldowns expire automatically. A successful response rejecting all items
produces no injection. SessionStart does not call Jev; explicit search/Terra and
background Luna retain their independent policies. Relevance scores do not establish factual correctness or authorize
actions.

Settings are read for each nonempty foreground pack; changing them needs no
Worker restart once this code version is running. Existing installations must
build the updated code and restart their managed Worker once to load it.
Receipt inspection exposes state, fallback reason, latency and available usage
under `timings.jev`; filtered entries use omission reason `jev_below_threshold`.
No additional raw prompt/response logs are created.

### Hook visibility

Set `hook_display` in the `[adapters]` section of the machine-local
`<runtime>/config.toml` to `"off"`, `"summary"` (default), `"items"` or `"full"`.
`summary` shows the event, Memory count, ordered references, and injected token
count. `items` adds one line per Memory (reference, scope, authority and text)
without the pack's legend and tags. `full` adds the exact model-facing injection
text, not the full Vault notes. `claude_hook_display` and `antigravity_hook_display`
take the same values for Claude Code and Antigravity.
`off` hides successful injection notices but preserves capture failure warnings.
Empty retrievals stay silent. Both SessionStart and UserPromptSubmit use the same
setting, which is read on each successful retrieval without a Worker restart.
This changes only `systemMessage` presentation; retrieval, model context, and
token budgets are unchanged. Missing or unreadable display configuration falls
back to summary so presentation cannot block memory delivery; normal configuration
validation rejects invalid values. This preference stays outside the portable Vault.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm benchmark:retrieval
pnpm evidence:gate4
pnpm evidence:purge
pnpm evidence:gate5
```

The default test suite is self-contained in a clean clone. Historical Gate and
purge evidence contracts are separate because their JSON artifacts intentionally
remain machine-local; after generating those artifacts, run `pnpm test:evidence`.

Preview isolated initialization without writing anything:

```sh
pnpm exec tsx src/cli/main.ts init \
  --vault /path/to/test-vault \
  --runtime /path/to/test-runtime \
  --preview --json
```

Development-only explicit-memory examples:

```sh
pnpm exec tsx src/cli/main.ts remember assert \
  --scope project --text "Use pnpm for this project." \
  --vault /path/to/test-vault --runtime /path/to/test-runtime \
  --preview --json

pnpm exec tsx src/cli/main.ts recall search "package manager" \
  --scope current \
  --vault /path/to/test-vault --runtime /path/to/test-runtime \
  --json
```

### Understand health status

`doctor --deep --json` checks current health; `status --json` includes the same
foreground/index health assessments alongside historical counts.

Doctor checks governance separately from ordinary model work. A blocked governance
run remains a warning even when other Luna jobs succeed. `status --json` shows its
safe error diagnostic and retry counts. After correcting the cause, preview with
`memstore operation retry RUN_ID --preview`, then omit `--preview` to resume the
failed page. Completed pages are preserved; automatic retries remain bounded.

- `healthy`: current checks pass, including any required recovery evidence.
- `observing`: recovery still needs confirmation, or the index is within a bounded
  synchronization/retry period. This is neither a confirmed outage nor proof that
  all recovery work is finished.
- `degraded`: at least one current warning remains; inspect its recovery condition.
- `error`: an integrity or inspection error needs attention.

Foreground recovery requires ten minutes without a new failure and five completed
logical requests after the last failure. Merely waiting, receiving empty results,
or cancelling requests cannot prove recovery. Sparse usage may therefore leave an
`awaiting_verification` detail until enough actual requests complete. There is no
LLM probe and no need to reset historical counters. Index warnings automatically
clear when the outstanding generation is published; expected waiting is bounded.

### Move one session to another project

A session route applies only to the exact Codex thread ID. Future Hook capture,
automatic recall, and queued/background extraction use that project even when
the working directory stays unchanged. Other threads and forks keep their own
project resolution. Explicit global extraction remains global.

```sh
memstore project route-session --session-id THREAD_ID --project-id TARGET_PROJECT_ID \
  --vault /path/to/vault --runtime /path/to/runtime --preview --json
```

Remove `--preview` to bind future processing. This command does **not** move
existing knowledge. For an existing session, use the maintenance command below:

```sh
memstore project migrate-session --session-id THREAD_ID \
  --from SOURCE_PROJECT_ID --project-id TARGET_PROJECT_ID \
  --vault /path/to/vault --runtime /path/to/runtime --preview --json
```

Before applying, pause and stop the worker, then back up both the runtime database
and Vault. Applying requires `worker_control.worker_paused = 1`. This is an offline
maintenance command, not a concurrent multi-writer migration. It moves current
project memories linked by session candidates and their live candidate records;
rejected/expired candidate history remains historical. Shared-source memories and
target candidate collisions require separate review. Memory IDs, numeric references,
authorship, body, and provenance stay unchanged. Each moved memory gets a new
revision, while capture events, evidence, old revisions, and injection receipts
retain their original history.

The migration also installs the session route. Its replayable plan lives under
`<runtime>/state/session-migrations/`; keep it until migration verification is
complete. An interrupted move can be retried with the same arguments while the
worker remains stopped. Restart and unpause the worker after successful migration;
the old retrieval snapshot is unselected and must rebuild before recall resumes.
Previously injected conversation text cannot be removed retroactively.

Session bindings live under `<runtime>/state/session-projects/` as atomic JSON
files, avoiding an extra SQLite lock on each Hook. They are machine-local runtime
state, not portable knowledge. Explicit CLI recall can pass `--session-id THREAD_ID`;
`memstore_search` accepts `session_id`. Without that identity, explicit tools keep
their normal configured-workspace scope. They do not guess a thread from inherited
process environment variables.

Repository-local operations examples:

```sh
pnpm exec tsx src/cli/main.ts doctor --deep \
  --vault /path/to/test-vault --runtime /path/to/test-runtime --json

pnpm exec tsx src/cli/main.ts review generate \
  --vault /path/to/test-vault --runtime /path/to/test-runtime \
  --preview --json

pnpm exec tsx src/cli/main.ts runtime backup \
  --output /path/to/backup/memstore.sqlite \
  --vault /path/to/test-vault --runtime /path/to/test-runtime \
  --preview --json

pnpm exec tsx src/cli/main.ts portability readiness \
  --vault /path/to/test-vault --runtime /path/to/test-runtime --json

pnpm exec tsx src/cli/main.ts shadow verify \
  --file /path/to/human-reviewed-source-first-verification.json \
  --vault /path/to/test-vault --runtime /path/to/test-runtime \
  --preview --json
```

`shadow verify` validates a source-first review against exact Capture Event and
active Memory identities. Removing `--preview` records the reviewed result in
machine-local Runtime Data; it never creates or changes Durable Memory.

Existing managed installations can preview a narrowly scoped upgrade before
applying it. The current upgrade can add a missing managed `memstore` CLI or update
an unchanged owned CLI wrapper. It reports other target drift without rewriting
those targets, and refuses a CLI wrapper that differs from its recorded identity:

```sh
pnpm exec tsx src/cli/main.ts integration upgrade \
  --home /path/to/home --repo /path/to/MemStore \
  --vault /path/to/vault --runtime /path/to/runtime \
  --notifier /path/to/MemStore\ Notifier.app \
  --preview --json
```

Destructive archive cleanup always requires a separately verified Vault backup.
Preview is the default review surface:

```sh
pnpm exec tsx src/cli/main.ts purge preview \
  --backup /path/to/verified-vault-backup \
  --vault /path/to/test-vault --runtime /path/to/test-runtime --json

pnpm exec tsx src/cli/main.ts purge run --preview \
  --backup /path/to/verified-vault-backup \
  --vault /path/to/test-vault --runtime /path/to/test-runtime --json
```

`purge run` performs physical deletion and is intentionally not shown as a
copy-paste development example. Outcome 12 evidence executes it only against
operating-system temporary Vaults.

Single-Memory lifecycle controls also preview by default. Archive is reversible
during the configured retention period; restore starts a fresh Active cycle:

```sh
memstore archive M:123 --reason obsolete
memstore archive M:123 --reason obsolete --apply
memstore restore M:123 --apply
```

On the user's request, `rescope` moves one active Memory to Global scope or to
another Project. A revision cannot change scope, so the knowledge moves to a new
Memory in the target scope with the same text, authority and startup, and the old
one is archived pointing at it (ADR-0186):

```sh
memstore rescope M:123 --scope global
memstore rescope M:123 --scope global --apply
memstore rescope M:123 --scope project --project-id msproj_... --apply
```

Permanent single-Memory deletion is CLI-only and accepts Archived Memory only.
It refuses protected content, requires a verified backup, and binds apply to the
exact previewed target and backup:

```sh
memstore purge-memory M:123 --backup /path/to/verified-vault-backup
memstore purge-memory M:123 --backup /path/to/verified-vault-backup \
  --gate <approvalDigest-from-preview> --apply
```

`memstore_archive`, `memstore_restore` and `memstore_rescope` provide the same
operations to MCP clients. Omitting `apply` previews the change. Physical purge is not
exposed through MCP.

The built binaries are `memstore` and `memstore-mcp`. The MCP server reads
`MEMSTORE_VAULT_ROOT` and `MEMSTORE_RUNTIME_ROOT`; protocol output is reserved
for stdout and diagnostics go to stderr.

Do not point development tests at a real Memory Vault. Tests create their own
operating-system temporary directories.

## Agent and module documentation

Start with [AGENTS.md](AGENTS.md) for development boundaries and validation commands,
then use the [source map](src/README.md) to find the README for the module you are
changing. Module guides describe entry points, collaborators, state ownership,
invariants and focused tests. [CONTEXT.md](CONTEXT.md), [SPEC.md](SPEC.md) and
[ADRs](docs/adr/) provide terminology, product contracts and design history.

## License

MemStore is licensed under the [MIT License](LICENSE), copyright 2026 Yuan Yao.
Third-party dependencies and model artifacts retain their respective licenses.
Your private Vault content is separate from this software license.
