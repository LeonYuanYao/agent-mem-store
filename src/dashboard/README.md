# Dashboard (记忆宫殿·Dashboard)

[Source map](../../src/README.md) · [Agent guide](../../AGENTS.md)

## Responsibility

Serves a local web UI for viewing, visualizing and managing every Memory: overview,
memory library and detail, search, palace map, projects, injection history, dreaming
runs, pending items and system health. It is another surface over the same
operations as the CLI and MCP; it owns no domain policy.

## Start here

- [server.ts](server.ts) — HTTP server: loopback only, request guard, static files, API dispatch.
- [context.ts](context.ts) — per-process state: read-only database access, caches, lazy embedding model.
- [store.ts](store.ts) — every catalogued Memory with its parsed canonical file (cached by mtime), Projects, injection counts.
- [api/](api/) — one module per area, each exporting `routes`; [api/index.ts](api/index.ts) registers them.
- [embedder.ts](embedder.ts) and [embedder-main.ts](embedder-main.ts) — semantic search embeds queries in a child
  process that starts on first use and exits after ten idle minutes: the model runtime keeps its native
  memory after disposal, so it never loads into the resident server.
- [cli.ts](cli.ts) and [launch-agent.ts](launch-agent.ts) — `memstore dashboard serve|install|uninstall|status|restart|open`.
- [web/](web/) — browser assets: plain ES modules, no build step. `app.js` is the shell and router;
  `lib/` holds shared components; `pages/` holds one module per route.

## Flow and collaborators

```text
browser ──HTTP──► server.ts guard ──► api/<area>.ts ──reads──► context.read (read-only SQLite) / store (Vault files)
                                               └──writes──► operations/* (memory-lifecycle, memory-scope, remember, rule-suggestions)
                                                            dreaming/instructions (dismiss)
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
- Receipts are shown by kind: `user_prompt`, `session_start`, `explicit` (a search) and `read`. A read is an explicit receipt with scope binding `identity`, written when a Memory is read by ID (`recall show`, `provenance`, `related`); its query is the operation. Derive the kind with `receiptKindSql()` from [api/shared.ts](api/shared.ts) wherever receipts are grouped or filtered, so reads never show as searches with a query of `show`. The receipt list shows a read as the Memory's reference and its body on one line (`readMemory`), never a private Memory's text.

## State and side effects

Read-only except explicit writes through operations. The server starts at about 120 MB and stays a few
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
- Static files resolve inside `web/` after `realpath`; anything else is a 404.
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
