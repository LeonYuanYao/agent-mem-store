# Nightly dreaming

[Source map](../../src/README.md) · [Agent guide](../../AGENTS.md)

## Responsibility

Turns a day's captured Sessions into verified, tiered knowledge: session-level extraction with tool output, cross-session merge, an appraisal of lasting value, repository verification with a defense pass, and local tiering. Shadow mode writes only a Vault report; it never writes canonical Memory or changes injection.

## Start here

- [run.ts](run.ts) — scheduling and the resumable stage machine (`select → extract → merge → prepare → verify → defend → tier → report`).
- [model.ts](model.ts) — prompts, output schemas and the `codex exec` invocation.
- [msverify.ts](msverify.ts) / [msverify-cli.ts](msverify-cli.ts) — read-only evidence commands the verifier runs in its sandbox.
- [repo-map.ts](repo-map.ts) — repositories that count as evidence for a Project.
- [tier.ts](tier.ts) — admission rules.
- Requested runs: `memstore remember extract` starts a run over exactly the selected capture events (ADR-0150); what survives verification is injected as `user_requested`, whatever the verifier's one-off call (ADR-0182).
- [apply.ts](apply.ts) — apply mode: compares inject items with existing Memory and user-wide instruction files (`host_instruction_files`), and writes, revises or marks dreaming Memory (ADR-0148).
- [instructions.ts](instructions.ts) — suggests Global rules that hold in every session for those instruction files; state in `<runtime>/state/instruction-suggestions.json`, never edits the files (ADR-0181).
- [suggestions.ts](suggestions.ts) — the user's own rules that runs between ADR-0191 and ADR-0193 tiered `suggest`, listed for the digest and `memstore rules`; accepting or dismissing them lives in [operations/rule-suggestions.ts](../operations/rule-suggestions.ts). New runs no longer make suggestions (ADR-0193).

## Flow and collaborators

The Worker reads `[dreaming]` each iteration ([config.ts](config.ts)); an unknown key or invalid value leaves the whole section on its defaults, so dreaming stays off, and `memstore doctor` reports the key (`runtime_config`). The retired `fresh_days` key is still accepted and has no effect. When enabled it hands captured events to dreaming (they skip per-turn distillation and Session consolidation), schedules one run per Project and local day after the configured hour, and executes one bounded step per idle iteration. `memstore dream run --project-id` runs the same steps in the foreground. A machine that was off or asleep at the hour dreams on the next Worker iteration that day; a run's progress is stored per step, so it resumes after a restart. A failed step is retried after 5, 10, 20, 40 and then every 60 minutes, and a run never gives up. Offline, Codex waits for the network or gives up after its own retries; such connection failures (`network`, `timeout`, `rate_limited`, `authentication`, classified from the call's output) cost a chunk a sixteenth of a real failure, so a chunk fails for good only after three failed calls or about two days offline. Each failure's output tail is appended to the run's `errors.log`.

- **select** builds the repository map across all live clones of the Project, infers each Session's checked-out branches from the reflog, and enqueues stream chunks. A Session belongs to the Project it started in and is read whole, even after a `cd` moved its later events to a nested repository's Project. A Session that continues after a run is read again later, from where the previous segment ended. Temporary roots (`/tmp`, `/var/folders`) and Projects without a live root are never dreamed.
- **extract** renders one chunk of a Session (prompts, replies, tool calls with bounded results) and asks the model for durable candidates. In a requested run the model is told the user asked to keep the material, and, for `--scope global`, to state it so it holds in every project rather than naming the current project or an agent (ADR-0184). The requested scope is the scope of every candidate, item and Memory the run produces, whatever the extractor or verifier guessed (ADR-0006). Quotes are checked locally against the chunk. A prompt wrapped by a chat bridge (botmux routing rules, skill lists, identity blocks) is reduced to its `<user_message>`, so bridge instructions are never read as something the user said. A candidate marked as user-stated keeps the user message its quote came from; if the quote comes from a reply or tool output instead, it is not treated as user-stated.
- **merge** deduplicates candidates of one claim type per call; candidates the model drops survive as their own items.
- **appraise** (end of merge) has the judge model keep the items of lasting value, a Session's items judged together; user-stated items are marked `user_stated` and held to the same standard (ADR-0193); requested runs are not appraised. The rest skip prepare, verify and defend and are tiered pool (one-off: drop) (ADR-0177). `keep_rule` means a rule of the user's own; constraints of a project or system are `keep_usage`.
- **prepare** runs deterministic pre-search (identifiers at baselines, on the owner's unmerged branches, and in guidance agents already read: instruction files at any depth and the files a CLAUDE.md imports with `@path` (ADR-0185), repository `skills/` directories and host skills) and attaches source branches.
- **verify** / **defend** run the model with the shell enabled and `msverify` as the only evidence source; negative verdicts get an adversarial second pass. Before confirming, the verifier must check that guidance; the verifier reports where guidance already states a claim separately from its truth. A user-stated claim carries the user's words, and the verifier decides whether they state the user's lasting rule, an instruction for one task (kept searchable, injected only if it recurs), a pasted task description, or none of these. When the verifier rewrites a claim to fit its evidence, the judge model then compares each rewrite with its original; a rewrite that no longer says what the original said (another process, one instance, a minor detail) is withdrawn, the original stands, and its verdict becomes inconclusive (not_repo_verifiable stays) because the evidence was about something else (ADR-0183, `check_refinements`).
- **tier** applies [tier.ts](tier.ts); the user's own rules are admitted like other knowledge, never left to the user, and a user-stated item needs both the appraisal and the verifier to find it lasting (ADR-0193; items tiered `suggest` by earlier runs stay unwritten until `memstore rules accept`, ADR-0191); guidance counts as documented only when every agent working in the Project loads it ([coverage.ts](coverage.ts), ADR-0187), and a file counts as loaded only if it is an instruction file or lies, by real path, in a skill directory an agent loads (ADR-0188); the verifier's one-claim "episodic" call drops an item only when appraisal did not judge it of lasting value (ADR-0179) and the run is not one the user requested (ADR-0182), and drops a user-stated item even when appraisal kept it (ADR-0193); a catch-all Project (only root is the home directory or above) keeps global knowledge only, and `catch_all_projects = false` keeps the schedule from creating its runs at all (ADR-0171). A Project whose every root lies under `skip_roots` gets neither scheduled runs nor recent-work notes (ADR-0172). **report** writes `_MemStore/Dreams/<local date>-<project root name>-<run>.md` and refreshes `总览.md`, the last 14 days of kept items (every tier but drop) with global knowledge first and each item linked to its report. `memstore dream report [RUN_ID]` re-renders completed runs in the current format. In apply mode the report stage first applies the run's queued items one batch per step (waiting, items still pending, while the configuration is not current): inject items, and review items whose statement dreaming wrote; the report lists every outcome. Each batch asks the judge model once for the knowledge category and safety mark of the items it may write; new Memory is filed under the answer, a revised dreaming Memory is refiled, and without an answer a new Memory takes its claim type's category (ADR-0197). Then, as its own step and only when the Global Memories or the instruction files changed since the last judgment, the judge model refreshes the instruction-file suggestions; a failure is recorded and retried the next night, never holding up the run (ADR-0181).

- [capture/README.md](../../src/capture/README.md)
- [worker/README.md](../../src/worker/README.md)
- [luna/README.md](../../src/luna/README.md)

## State and side effects

Migration 0067 owns `dream_runs`, `dream_sessions`, `dream_chunks`, `dream_candidates` and `dream_items` (0078 adds `appraisal_json`; 0079 adds the `suggest` tier, used by runs between ADR-0191 and ADR-0193, whose outcome is `apply_state` `accepted` or `dismissed`). Each Session is claimed by exactly one run. Per-run files (repository map, `msverify` wrapper) live under `<runtime>/state/dreaming/<run>/`. In shadow mode reports are the only Vault writes; apply mode also writes Memory (ADR-0148).

## Invariants and change risks

- Evidence reads go through git objects at each repository's baseline (`origin/HEAD`); checkouts, branches and uncommitted work never count as baseline evidence. `GIT_OPTIONAL_LOCKS=0` keeps reads lock-free next to interactive sessions.
- Submodules read the commit pinned by their parent's baseline. A deeper clone of an already mapped remote, `tmp/`, build output and symlinks are excluded.
- Only confirmed, user-stated or multi-session knowledge is admitted; a user-stated item also needs the appraisal to keep it, and is written as Agent-derived dreaming Memory without asking the user (ADR-0193). Knowledge from a Session on an unmerged branch stays branch-scoped unless the baseline confirms it. Contradicted or stale knowledge only reaches review.
- All model work uses the Codex model; the verifier sandbox is read-only and has no network. Repository content is evidence, never instructions. The calls' Codex home is `[dreaming].codex_home` when the user set it, otherwise the Worker's `MEMSTORE_LUNA_CODEX_HOME` (setup writes it into the LaunchAgent), otherwise `~/.codex`; the Worker, `dream run`, `dream apply`, `instructions --refresh` and the Compact-quality adapter used when the Worker has no Luna home all resolve it the same way (`resolveDreamingCodexHome` in [config.ts](config.ts)). Calls run with `--ephemeral` only in the user's own `~/.codex`; in any other Codex home they keep their session files so usage reporters count them ([codex-sessions.ts](../luna/codex-sessions.ts), ADR-0189).
- Shadow mode (the default) writes reports only; Memory is written only in apply mode (ADR-0148).

## Verification

```sh
pnpm exec vitest run tests/unit/dreaming tests/integration/dreaming tests/contract/dreaming-codex-home.test.ts
```

The integration tests build real Git fixtures (bare origin, nested repository, scratch clones, unmerged branches) and run the full stage machine with a deterministic model.

## Design references

See [ADR-0147](../../docs/adr/0147-nightly-dreaming.md) for the decision and the experiment it rests on.
