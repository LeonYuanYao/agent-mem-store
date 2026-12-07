---
status: accepted
---

# Keep an installation's mode when setup reruns

ADR-0127 made Active the friendly default of `memstore setup`, with Shadow chosen through
`--mode shadow`. Rerunning setup is also how an installation is upgraded (`git pull` then
`./install.sh --apply`), and the mode defaulted to Active on every run. A Shadow installation
recorded no mode, so the documented upgrade switched it over: Codex native memory was turned off
and MemStore injection on, without the user asking for either.

Decision: without `--mode`, setup keeps the mode of an existing installation. Codex files that
match an Active cutover stay Active. A cutover they no longer match (awaiting legacy adoption)
also stays Active, unless Shadow was recorded after it: rolling back an adoption's cutover leaves
the earlier cutover marked active, and the later choice wins. Otherwise setup
uses the mode recorded in `<runtime>/install/setup.json`, which every apply writes before the
Worker starts, so an Active setup whose Worker failed still resumes to Active. An installation
with neither stays Shadow, and the preview says that `--mode active` switches it. A new
installation still defaults to Active, an explicit `--mode` still wins, and `--mode shadow` on
an Active installation is still refused until the cutover is rolled back; a successful
`integration rollback-cutover` records Shadow.

Consequences: upgrading never changes the mode. The preview reports where its mode came from
(`modeSource`). Shadow installations that stopped before this change and were meant to become
Active need `--mode active` once.
