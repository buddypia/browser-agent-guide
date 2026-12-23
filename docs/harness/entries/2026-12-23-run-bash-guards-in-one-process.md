# Run the Claude Code Bash guards in one process

- **date**: 2026-12-23
- **dimension**: INV
- **motivation**: Every Bash call started six Node processes before it and two after, `ls` included. `2026-10-21-ci-gate-fast-local-loop.md` records the machine saturated (load average 100-316) with about 40 sessions, and `2026-10-24-shared-scratchpad-and-scoped-gates.md` a live `PreToolUse` timeout on `git grep`. Those changes made each guard cheaper; the process count stayed.

## Edits

### `.claude/hooks/bash-guards.mjs`
- **change**: New. Runs the six PreToolUse and two PostToolUse Bash guards in order in one process. Any deny denies, all reasons are reported, and a guard that fails to load, throws or (guard.py) exceeds 5 s does not stop the others.
- **observed**: 53 commands from two working directories (106 comparisons, 43 of them denials) gave the same decision and the same reason text as the separate guards. For `git status`, six guards one after another took 796 ms and the one process 100 ms on a busy 4-core Linux machine. Claude Code ran the six in parallel, so the wait saved per call is smaller than that; the processes saved are not.
- **verdict**: pending

### `.claude/settings.json`
- **change**: The Bash matchers register `bash-guards.mjs pre` and `bash-guards.mjs post` in place of eight commands. Codex and Antigravity still call the guards separately.
- **observed**: New. Watch for a PreToolUse timeout: the 30 s limit now covers all guards together.
- **verdict**: pending

### `.claude/hooks/agent-worktree-guard.mjs`
- **change**: The body moved into an exported `runGuard(mode, raw)`; run as a script it behaves as before.
- **observed**: `test/antigravity-hooks.test.mjs`, which runs it as a script, passes unchanged.
- **verdict**: no observed effect

### `.claude/scripts/merge-guard.mjs`
- **change**: `main()` became an exported `run(data)`; run as a script it behaves as before. The open row for this file in `2026-07-19-block-gh-pr-merge-delete-branch-from-worktree.md` is not affected.
- **observed**: Covered by the comparison above, including the staged-changes and `--delete-branch` denials.
- **verdict**: no observed effect

### `.agents/skills/harness-rules/SKILL.md`
- **change**: "Adding a hook" says where a new Bash guard goes. Unrelated to the open rows on this skill in `2026-10-18-port-harness2-validator.md`, `2026-10-21-harness-experience-library.md`, `2026-10-25-fold-harness-reflector-into-skill.md` and `2026-10-28-apply-ai-harness-collection.md`.
- **observed**: New.
- **verdict**: pending

## Lesson

NO_ENTRY
