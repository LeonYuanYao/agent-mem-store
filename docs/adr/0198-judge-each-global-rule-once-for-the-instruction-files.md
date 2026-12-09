---
status: accepted
---

# Judge each Global rule once for the instruction files

ADR-0181 judged every Global rule again whenever a Global Memory or an instruction file
changed. On 2026-12-09 the user compressed the three hosts' instruction files from about
27 KB to 7 KB: rules already stated were cut to their core constraint, checks that a hook
can make moved into a `PreToolUse` guard, and detail moved to documents the files point
to. The next judgment re-read all 29 Global rules against the shorter files and suggested
two rules no earlier judgment had suggested: putting back the app list and other detail
of the proxy rule (the prompt counted a rule stated only in part as missing), and "merge
a new rule into the nearest entry when editing rule files", which matters only for one
kind of task. With a third suggestion pending since 2026-11-21 ("Codex should reply in
plain, colloquial Chinese", which the Codex file states as "Reply in plain zh-CN"), the
user dismissed all three. Since the first four suggestions of 2026-11-19, none had been
taken.

Decision:

- A rule is judged once per text: the state keeps, per Global Memory, the hash of the text
  the judge read, whether the rule holds in every session, and per instruction file whether
  the file covers it (with the hash of the file text it was judged against). Only a rule
  that is new or whose text changed is judged in full; a refiled rule (a new revision with
  the same text) is not.
- An edit to an instruction file reopens only the rules still suggested for that file, to
  see whether the edit wrote them. A rule found covered, or not universal, is not reopened:
  the user's own edits to those files are authoritative. A file newly added to
  `host_instruction_files` is judged only for the rules that hold everywhere.
  `memstore instructions --refresh` still judges every rule against every file.
- The judge prompt follows the rules the user applied when compressing the files: a file
  covers a rule when it states the rule's core constraint (examples, lists, names and
  reasons may be left out); rules for one kind of task belong in a skill, and things agents
  do without being told are not universal; a proposal is one sentence with only the core
  constraint and the conditions that change what an agent does. The prompt names the host
  behind each path, including Antigravity's `~/.gemini`.
- State written before this decision has no judgments and is judged in full once; its
  dismissals and first-suggested times are kept.

Evaluation (2026-12-09, `gpt-6.1-terra`, the production call with only the prompt
changed, three runs each, all 29 Global rules including the three dismissed, against the
three hosts' current files): the new prompt never suggested the task-specific rule or the
reply-style rule; the old one suggested the reply-style rule in 3 of 3 runs and twice
suggested rules the Codex file already states. With the long-term-memory, backup and
secret-handling rules removed from all three files, both prompts suggested all three for
every file in every run. The proxy rule is still suggested by the new prompt, as one
sentence about network settings and tools' own proxy configuration (git, npm, pip), which
the compressed files do not state and the guard does not check; the median proposal for it
shrank from 565 to 121 bytes.

Consequences: a rule whose text never changes is judged once, so a judgment the user
disagrees with is settled by dismissing it or by `--refresh`, not by the next edit to a
file. Removing a rule from a file on purpose does not bring it back.
