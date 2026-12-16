# Dashboard (记忆宫殿·Dashboard)

[Source map](../../src/README.md) · [Agent guide](../../AGENTS.md)

## Responsibility

Serves a local web UI for viewing, visualizing and managing every Memory: overview,
memory library and detail, search, palace map (floor plan, semantic star map and a 3D palace
with the relationships between Memories), projects, injection history, dreaming runs, pending
items and system health. It is another surface over the same
operations as the CLI and MCP; it owns no domain policy.

## Start here

- [server.ts](server.ts) — HTTP server: loopback only, request guard, static files, the vendor list, API dispatch.
- [context.ts](context.ts) — per-process state: read-only database access, caches, lazy embedding model.
- [store.ts](store.ts) — every catalogued Memory with its parsed canonical file (cached by mtime), Projects (reflecting live disk `.git` status for existing roots, ADR-0209), injection counts.
- [api/](api/) — one module per area, each exporting `routes`; [api/index.ts](api/index.ts) registers them.
- [embedder.ts](embedder.ts) and [embedder-main.ts](embedder-main.ts) — semantic search embeds queries in a child
  process that starts on first use and exits after ten idle minutes: the model runtime keeps its native
  memory after disposal, so it never loads into the resident server.
- [cli.ts](cli.ts) and [launch-agent.ts](launch-agent.ts) — `memstore dashboard serve|install|uninstall|status|restart|open`.
- [api/relations.ts](api/relations.ts) and [api/vectors.ts](api/vectors.ts) — relationships between Memories for the
  3D palace (the semantic ones computed in [quality/relations.ts](../quality/relations.ts)), and the index vectors they
  share with the star map's layout. [relation-dismissals.ts](relation-dismissals.ts) keeps the pairs the user marked
  「不是一回事」 in `<runtime>/state/dashboard-relation-dismissals.json`, the dashboard's only state of its own.
- [web/](web/) — browser assets: plain ES modules, no build step. `app.js` is the shell and router;
  `lib/` holds shared components; `pages/` holds one module per route. The 3D palace is
  [pages/palace3d.js](web/pages/palace3d.js) over [lib/palace3d/](web/lib/palace3d/) (layout without
  Three.js, orbit controls, the Three.js scene); `pages/map.js` imports it only when that view opens.

## Flow and collaborators

```text
browser ──HTTP──► server.ts guard ──► api/<area>.ts ──reads──► context.read (read-only SQLite) / store (Vault files)
                                               └──writes──► operations/* (memory-lifecycle, memory-scope, memory-category, memory-merge, remember, rule-suggestions)
                                                            dreaming/instructions, dreaming/merges (dismiss)
                                                            relation-dismissals.ts (pairs marked not the same)
```

The dashboard reuses `operations/recall.ts` for search, `operations/status.ts` and
`operations/maintenance.ts` for health, and the vault parser for canonical files.
The system page lists every doctor check it receives; `CHECK_LABELS` in
[web/pages/system.js](web/pages/system.js) gives a check its Chinese label, and a
check without one shows its name, so add a label with each new check.

## API conventions

- Every response is the standard envelope: `{ schema_version, ok: true, command: "dashboard.<route name>", result }`
  or `{ ok: false, error: { code, message } }` with an HTTP status from `describeError`.
- Routes are `{ method, pattern, name, handler(request, context) }`; parameters match one path segment.
- Reads use `context.read(db => …)` (a fresh read-only connection) or `context.store`. Never open the
  database writable from an API module and never write Vault files directly.
- Writes call the owning operation. They take `{ apply: boolean }`: `false` returns the operation's
  preview, `true` applies. After any POST the server clears caches (`context.invalidate()`).
- Memories in lists use `MemorySummary` from [api/shared.ts](api/shared.ts).
- Categories (ADR-0197): every list shows the five knowledge categories first, in the order of
  `knowledgeCategorySchema` (要求与决定, 系统机制, 操作与环境, 坑与故障, 资料与背景), then the legacy
  `safety_data_integrity` and `applicability_limitation` (「安全与数据（旧）」「适用边界（旧）」) only where some
  Memory still carries them, then tombstone and unreadable. On the server use `listedCategories()` and
  `categoryRank()` from [api/shared.ts](api/shared.ts) (`/api/meta` `categories`, overview, map tiles); in the
  browser use `CATEGORY_LABELS` key order, `CATEGORY_HINTS` and `categoryRank()` from
  [web/lib/format.js](web/lib/format.js). Safety is the importance tag `safety`, not a category.
- `POST /api/memories/:ref/category` with `{ category, safety?, apply }` files a Memory under one of the five
  through `operations/memory-category.ts`: `category` must be one of the five, `safety` sets (`true`) or clears
  (`false`) the safety mark and is left as it is when omitted. Only an active Memory: archived or tombstoned
  answers 409 (`memory_not_active`, `memory_tombstoned`). `apply: false` returns the preview (`state` `preview` or
  `unchanged`, `from`, `to`, `safety: { from, to }`); `apply: true` writes a new revision (`recategorized`, with
  `revisionId`) changing only the category, its single category tag and the safety tag. A Human-authored Memory
  is revised with Human authority and stays Human-authored. The result also carries the Memory `label`.
- `POST /api/memories` (新建记忆) takes an optional `category`, one of the five; omitted, the operation files the
  assertion under `durable_reference`. The page preselects 要求与决定, since most hand-written notes are rules.
  The detail page's 「改类别」 action previews the change (from → to, safety mark) before applying it.
- `GET /api/dreams/recent?hours=` feeds the overview's 「最近整理」, the dashboard's form of `memstore dream digest`
  ([dreaming/digest.ts](../dreaming/digest.ts)): runs completed in the last `hours` (1–168; default 24, or 72 on a local
  Monday) and the Memories their applied items wrote, revised or flagged `review_due`, newest run first. A Memory several
  runs touched is listed once, under the first of written, revised, review_due; `observed` is only a count. The result
  also lists failed runs updated in the window and every unfinished run, and `merges`: merges made or undone in the
  window, automatic ones marked, each with `undoable` for the panel's 「撤销」 (ADR-0201). Keep the route ahead of
  `/api/dreams/:id`, which would otherwise read "recent" as a run ID. Read-only, like the digest.
- `GET /api/map/relations` (ADR-0199, ADR-0208) feeds the 3D palace. From the active index's vectors:
  same-hall `duplicates` (高度相似) and cross-hall `echoes` (跨厅回响) scored by mean-centered cosine
  (`score`, with raw cosine kept in `similarity`) and mutual top-3 rank (two Human-authored Memories
  require `score >= 0.80`), centered `neighbors` (top-5), and raw-cosine `themes` (unchanged for
  weekly automatic merging); from retrieval receipts: `together` (selected for the same user prompt at
  least twice), `hubs` and `dormant` (never injected, written at least 30 days ago), split into
  `unseen` (never a candidate of a user prompt) and `passedOver` (a candidate, never selected, with how
  often Jev rejected it and how often the rest of retrieval left it out; ADR-0200). Pairs marked not
  the same are left out, counted per current bucket in `hidden: { duplicates, echoes }` alongside the
  total stored `dismissedPairs`. `mergeMembership` maps active Memories that belong to an open merge
  suggestion's `members` (reusing `openMerges` status from `inbox.ts`) so archive and rescope
  confirmations warn before invalidating a draft.
- `GET /api/memories/:ref` computes its top-8 `neighbors` with the same mean-centered `score` helper
  over the current active indexed set, keeping similarity scores identical across the detail page and
  the 3D palace (ADR-0208).
- `POST /api/map/relations/dismiss` with `{ a, b, kind: "duplicate" | "echo", apply }` marks a pair 「不是一回事」;
  `POST /api/map/relations/restore` with `{ apply }` shows every marked pair again. Neither changes a Memory. The 3D
  view also archives either side of a pair through `/api/memories/:ref/lifecycle`, and moves either side of an echo
  to Global or another Project through `/api/memories/:ref/scope` via the shared `web/lib/rescope.js` flow.
- Merge suggestions (ADR-0200) are part of `GET /api/inbox` (`merges`): only those whose members
  are all active at the revision the draft read (or already archived into it by an interrupted acceptance, so it can be finished), each with the members' bodies and the theme's members left out.
  `POST /api/merges/:id/accept` with `{ apply, title?, statement?, detail? }` previews or merges through
  `operations/memory-merge.ts`, with the user's corrections to the draft; a member changed since answers 409
  (`suggestion_stale`). `POST /api/merges/:id/dismiss` with `{ apply }` declines it for good. Each carries `check` (what
  the automatic check found) and `auto`, where automatic merging stands (ADR-0201): `checking`, `revising` and
  `queued` are still the check's and do not count in the badge; `failed`, `safety` and `off` (automatic merging turned
  off) do. `POST /api/merges/:id/undo` with `{ apply }` previews or undoes a merge, automatic or not: the members are
  restored and the merged Memory archived; 409 `undo_unavailable` for a merge that did not record its members. `rules` carries the thresholds and `semanticUnavailable` says why the semantic part
  is empty when it is. The pairwise pass is cached per index revision and Memory set, like the star map's layout.
  Nothing is written and no model is called; the relationships are for the user to read.
- Receipts are shown by kind: `user_prompt`, `session_start`, `explicit` (a search) and `read`. A read is an explicit receipt with scope binding `identity`, written when a Memory is read by ID (`recall show`, `provenance`, `related`); its query is the operation. Derive the kind with `receiptKindSql()` from [api/shared.ts](api/shared.ts) wherever receipts are grouped or filtered, so reads never show as searches with a query of `show`. The receipt list shows a read as the Memory's reference and its body on one line (`readMemory`), never a private Memory's text.

## State and side effects

Read-only except explicit writes through operations and the relation dismissals file. The server starts at about 120 MB and stays a few
hundred MB; the embedding child takes about 1.3 GB only while semantic search is in use. Search through `executeRecall` records an
explicit retrieval receipt (caller identity `dashboard`), like `memstore recall search`.
The LaunchAgent `com.leonyuanyaoyao.memstore.dashboard` runs `dist/cli/main.js dashboard serve`
and logs to `<runtime>/state/dashboard.log`. After `pnpm build`, run `memstore dashboard restart`
so the running process loads the new code; browser assets are read from disk on every request.

## Invariants and change risks

- Listen on loopback only. Every request must carry a loopback `Host` for the bound port (DNS-rebinding
  guard). Every `/api/` request, reads included, needs `X-MemStore-Dashboard: 1` (some reads write a
  receipt or cost CPU, and a foreign page cannot add the header); writes also need
  `Content-Type: application/json` and, if present, a same-origin `Origin`. Do not add CORS headers.
- Static files resolve inside `web/` after `realpath`; anything else is a 404. The one exception is the fixed
  vendor list in `server.ts`: `/vendor/three/three.module.js` and `/vendor/three/three.core.js` map to those files
  of the installed `three` package, and every other `/vendor/` path is a 404. Add a file there only by name.
- Stored Markdown only gets clickable http(s) and in-page links: an `obsidian:` URL in model-written
  text could make Obsidian overwrite Vault files.
- Browser code renders stored text with text nodes only (see `web/lib/dom.js`, `web/lib/markdown.js`);
  never assign stored content to `innerHTML`.
- Keep `memstore dashboard` out of other commands and hooks: `cli/main.ts` routes it straight to `cli.ts`
  by dynamic import, without loading `cli/command.ts`.

## Verification

```sh
pnpm exec vitest run tests/integration/dashboard
```

Tests run against [tests/helpers/dashboard-fixture.ts](../../tests/helpers/dashboard-fixture.ts), an isolated Vault and Runtime.
To look at the UI on real data without installing: `memstore dashboard serve --port 7799`.

## Design references

Design system tokens live at the top of [web/styles.css](web/styles.css): mineral-pigment palette
(石青 azurite, 石绿 malachite, 藤黄 gamboge, 朱砂 cinnabar for the Human-authored seal), Songti headings,
PingFang UI text. The palace floor plan is the one bold visual; other pages stay quiet.
The shell fills the full viewport width with fluid padding, switches the sidebar into a slide-over drawer
below 900 px (keeping Vault status and theme switching accessible), and uses `@container page` queries so
grids, panels and tables adapt to the available content width rather than fixed window sizes.
The floor plan, semantic star map and 3D palace resize with both container width and viewport height;
the 3D palace reads the same CSS tokens through `getComputedStyle`, recolors when the theme changes,
widens its vertical FOV on narrow/portrait stages so the outer halls stay in frame, renders only when
something moves, and disposes the WebGL context on cleanup so leaving the view frees the GPU.
