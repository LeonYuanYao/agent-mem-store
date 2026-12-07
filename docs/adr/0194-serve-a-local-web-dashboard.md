---
status: accepted
---

# Serve a local web dashboard

On 2026-12-07 the user asked for 「记忆宫殿·Dashboard」: one local web page to view, browse,
visualize and manage every Memory, with its server and UI in this repository, starting with the
system once it has been set up. Until then the only ways in were the CLI, MCP and the Obsidian
Vault, none of which shows the corpus as a whole, how injection behaves or what dreaming did.

Decision:

- `src/dashboard/` is another surface over the existing read paths and operations, like the CLI and
  MCP. Reads use read-only database connections and the canonical Vault parser; every write calls
  the operation the CLI uses (archive, restore, rescope, `remember assert`, rule and instruction
  suggestions) with the same preview-then-apply step. It adds no domain policy, migrations or
  physical deletion; dream rollback is shown as a command, not run.
- The server is Node's `http` module on loopback only (127.0.0.1:7788 by default). It answers only
  requests whose `Host` names this machine and port, against DNS rebinding; every API request must
  carry `X-MemStore-Dashboard: 1`, which a page on another origin cannot add, and writes also need a
  JSON body and, when present, a same-origin `Origin`. It sends a strict CSP and no CORS headers.
  There is no login: anything that can reach loopback can already run `memstore`.
- The browser code is plain ES modules served from `src/dashboard/web/`, with no framework, bundler
  or chart library: the repository has none, and a local tool does not need them. Stored text is
  only ever inserted as text nodes, Markdown included, and only http(s) links in it are clickable.
- `memstore dashboard install --apply` writes the LaunchAgent `com.leonyuanyaoyao.memstore.dashboard`
  (RunAtLoad, KeepAlive) that runs `dist/cli/main.js dashboard serve`; `uninstall`, `status`,
  `restart` and `open` manage it. It is a separate command rather than part of `memstore setup`, so
  the reviewed setup and rollback path is unchanged and the dashboard stays optional.
- The dashboard is resident, so it must stay small. `cli/main.ts` routes `memstore dashboard`
  without loading `cli/command.ts`; seven modules that each built an o200k tokenizer at import time
  (about 100 MB apiece) now share one built on first use; and semantic search embeds queries in a
  child process that exits after ten idle minutes, because the model runtime keeps several hundred
  MB of native memory after disposal. The server starts at about 120 MB and stays at a few hundred.
- Rule suggestions left from ADR-0191 are listed and can be handled, but do not count toward the
  pending badge: dreaming no longer makes them (ADR-0193), and the user chose to leave the
  remaining ones as they are.

Consequences: after `pnpm build`, run `memstore dashboard restart` so the service loads the new
code; browser assets are read from disk on each request. Search from the dashboard records an
explicit retrieval receipt with caller `dashboard`, like `memstore recall search`.
