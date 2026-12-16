---
status: accepted
---

# First-class support for plain (non-Git) and hybrid directories

Many active workspaces are plain directories without `.git` (fresh non-Git folders or workspaces whose `.git` was removed), and several are hybrid workspaces: a plain root containing independent nested Git repositories. Previously MemStore treated plain directories as second-class across discovery, session attribution and dreaming verification:

1. Once the home directory is registered as a catch-all `non_git` root, every unregistered plain directory under it resolves to the catch-all Project. With `[dreaming].catch_all_projects = false` (ADR-0171), new plain directories are silently skipped by dreaming until manually registered with `memstore project register`.
2. Both `eligibleSessions` (`src/dreaming/run.ts`) and `runNextRecentWorkStep` (`src/dreaming/recent-work.ts`) pinned a Session's Project strictly to its first non-null `capture_events.project_id` and ignored explicit session routes (`state/session-projects/*.json`). A Session started before its non-Git Project was registered (or explicitly routed afterwards) was orphaned forever.
3. Dreaming gated repository map construction on SQLite's recorded `project_roots.root_kind = 'git'`, and `buildRepoMap()` skipped any clone without `.git`. Pure `non_git` Projects had no verification map (hardcoding `not_repo_verifiable` and blocking single-session `inject`), while de-gitted Projects built an empty map (`repos = []`), dropping nested Git repositories too and spending verification calls with no usable evidence.

## Decision

### 1. Foundational reliability fixes

- **Zero readable baselines skip verification**: `verify` and `defend` skip model calls when `map === undefined || !map.repos.some(isReadableRepo)`, marking items `not_repo_verifiable` without wasting tokens.
- **Accurate run mode**: `startDreamRun` accepts optional `mode` (passed `configuration.mode` by `memstore dream run`), and the `tier` stage syncs `dream_runs.mode` to `appliesRun(run, configuration)` so reports and the dashboard always reflect actual execution mode.
- **Recent-work re-homing**: `recent_work_notes` upserts update `project_id` on conflict, and sessions whose resolved home changed are re-summarized under the new Project.
- **Concurrent registration safety**: both the Git and non-Git branches of `resolveProject()` re-query inside `BEGIN IMMEDIATE` so concurrent Hooks for a new directory never collide or create orphan Projects.

### 2. Shared Session home resolution (amends ADR-0171 Consequences)

`src/dreaming/session-home.ts` provides a single SQL expression (`sessionHomeSql`) and precomputed bind parameters (`sessionHomeParams`) shared by `eligibleSessions`, `scheduleDueDreams` and `runNextRecentWorkStep`:

1. Explicit session routes in `state/session-projects/*.json` win first (malformed files or routes pointing to deleted Projects are counted and ignored without failing the run).
2. Otherwise, choose the first non-null `capture_events.project_id` ordered by `(created_at, event_id)` that is **not** a catch-all Project (`isCatchAllRoot`). Real-to-real `cd` into a nested repository still stays with the starting Project, and `skip_roots` / temporary-directory Projects are never skipped over.
3. Only when every event belongs to catch-all Projects does home fall back to the first `project_id`.

`scheduleDueDreams` derives candidate Projects directly from this mapping, so routed Sessions schedule their target Project even when that Project has no recent capture events of its own. When `[dreaming].catch_all_projects = false`, `recent-work` also skips catch-all Projects and withholds their existing notes.

This amends the ADR-0171 consequence stating that Sessions already captured under the catch-all Project stay there: immutable `capture_events` remain untouched, while dreaming and recent-work attribute Sessions that moved into a real Project (or received an explicit route) to the real Project. A Session already claimed by an older run under another home only dreams its unread segment after `dream_sessions.last_event_at`.

### 3. Automatic discovery via `[projects].container_roots` (amends ADR-0171 `project register`)

- Machine-local `[projects].container_roots` (array of up to 20 directory paths, default `[]`, `~` expanded and resolved via `realpath`; catch-all roots and OS temporary roots are rejected unless tests opt in) names parent directories whose direct non-hidden child directories act as **virtual registered roots**.
- Precedence remains: session route → `.memstore-project` marker → Git repository (including nested Git repos inside wrapper folders) → longest match across real registered roots and virtual container children (real registered roots win equal-length ties or deeper paths).
- Opening a Session inside `container/app/src` registers `container/app` (not `src`). Opening directly at `container` or a hidden child (`.cache`) falls through. `inspectProject` stays read-only and annotates unresolved results with `candidate: "git" | "container_child" | "plain"`.
- Amends ADR-0171 for `memstore project register`: unregistered `container_child` paths are accepted (e.g. to pre-register with `--name`), while Git repositories remain refused.
- Running `git init` inside an already-registered plain directory reuses its existing `project_id` via exact `canonical_root` match inside `resolveProject`.
- `memstore doctor` validates `[projects]` under `runtime_config`, warning on invalid keys, dropped unsafe container roots, or a container root placed at/inside an existing non-catch-all Project root. The dashboard `#/system` page surfaces `projects.container_roots`.

### 4. First-class plain and hybrid directory verification

- `RepoEntry.kind` adds `"directory"` (additive on `schemaVersion: 1`; `RepoMap.notes` defaults to `[]`).
- `projectRoots()` stops gating on stale SQLite `root_kind`. `buildRepoMap()` inspects disk `.git` live:
  - Plain roots never run Git commands on `"."` (preventing an enclosing outer repository from leaking into a plain Project), but still run `discoverNested()` to map nested independent Git repositories and their submodules at their Git baselines.
  - When no Git root claims `"."` and the Project has exactly one plain root that passes `directoryRootAllowed` (rejects catch-all roots, temp roots, `~/Library`, roots containing Vault/runtime, and Vault `Memories/`/`_MemStore/`, while allowing sibling user directories placed beside Vault data such as `personal-copilot`), `"."` is added as `kind: "directory"` with `docsOnly: false` and label `.@working-tree`. Multiple plain roots skip working-tree mapping and record a note.
  - `routePath()` always checks `"."` strictly last so single-character nested repository names are never shadowed.
- **Boundary & secret guards** (`src/dreaming/directory-evidence.ts`):
  - Tree walking never follows symlinks and prunes any subdirectory containing `.git` (file or directory, covering worktrees, local-only repos and remote-deduplicated clones) or `pyvenv.cfg`, as well as noise/build dirs (`tmp`, `node_modules`, `dist`, `logs`, etc.) and hidden directories outside `.claude`, `.agents`, `.codex`, `.ai` (`.md` only) and `.github` (`.md`/`.yml`/`.yaml` only).
  - Bounded walk & search budgets: depth ≤ 8, ≤ 5,000 files, ≤ 32 MB total, ≤ 512 KiB per file, ~3 s grep budget, binary/NUL-byte filtering, deterministic lexicographic ordering.
  - Matching runs system POSIX grep (`/usr/bin/grep`, fallback `/bin/grep`, JS per-line fallback with POSIX class translation only on ENOENT) with `LC_ALL=C`, `-E`/`-F`, `--null` and git-style pathspec `--path`.
  - Three-layer secret defense: secret filenames (`.env*` except templates, `*.pem`, `*.key`, `*.har`, `*.p8`, `*.tfstate`, `cookies*`, `service-account*`, etc.) are skipped; files containing PEM private key blocks are skipped in `grep` and rejected in `show`; matched lines, `show` output and Vault report evidence/reasons (`report.ts`) pass dreaming-specific `evidenceLineSensitive()` (redacting `classifyLocalSensitivity` `secret`/`uncertain`, common token prefixes, JWTs and non-identifier token assignments without altering global capture rules).
- **Guidance & presearch parity**: `directoryImports()` follows in-root `@path` imports from `CLAUDE.md`/`CLAUDE.local.md`; Git and plain directories share one autoload predicate (including `AGENTS.override.md` and `CLAUDE.local.md`); `EvidenceReader.repositories()` and `claudeImports()` include `directory` entries so `coverage.ts` recognizes skills (including symlinked `.claude/skills/* -> ../../.agents/skills/*` via `realpath`) and instruction files; `presearch` queries `directory` entries via fixed-string matching.
- **Self-evidence guard (`tier.ts`)**: `relevantRepositories` recognizes `@working-tree` labels. When a `confirmed` item cites at least one `@working-tree` evidence line and **no** independent evidence (Git commit, host skill, R1 implementation code, or a working-tree file strictly older than `first_seen_at` in UTC `YYYY-MM-DD`, with rank and mtime resolved deterministically on disk), single-session non-user items are downgraded to `pool` (`working_tree_self_evidence`) rather than entering `inject`. Explicit user rules, recurring facts (`sessions >= 2`) and `remember extract` runs remain unaffected.

### 5. Live disk `root_kind` consumption

SQLite `project_roots.root_kind` is treated as registration-time history rather than live truth (no lazy self-healing write on hook paths):

- `buildRepoMap`, legacy `candidates` file-evidence verification, `projectRelinkRoot` (checks `!hasGitMarker(to)` and updates `root_kind = 'non_git'` on explicit relink) and dashboard `store.projects()` inspect disk `.git` directly.
- `memstore doctor` emits an informational `project_roots` check when live directories differ from their recorded `root_kind`.

## Consequences

- Plain directories under configured `container_roots` auto-register and participate fully in capture, injection, dreaming and recent-work; hybrid workspaces verify nested Git repos against their Git baselines and root files against the working tree.
- Plain projects previously spent zero verification tokens; after this change they run the verifier like Git projects (roughly ~25–30k tokens per verification batch). Run stats record `directory_repos` and `working_tree_self_evidence` counts for cost and quality observation.
- Wrapper directories under `container_roots` that contain nested Git repos only register if a Session opens directly in the wrapper directory itself; if opened there, nested repos may be dreamed under both the wrapper and their own Project.
- **Rollback note**: `repomap.json` written with `kind: "directory"` cannot be parsed by older builds; confirm no dream run is in progress (or remove pending run directories under `<runtime>/state/dreaming/`) before rolling back to a pre-ADR-0209 build.
