#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const guard = path.join(repoRoot, 'scripts/agent-worktree-guard/guard.py');
const PRETOOL_CMD_RE = /\b(?:git|gh|rm)\b/;
const PRETOOL_ACTION_RE = /\b(?:worktree|push|pr|rm)\b/;
const POSTTOOL_CMD_RE = /\b(?:commit|push|pr|worktree)\b|\bBR=|\bBRANCH=|--branch|\s-[bB]\b/;

function extractBashCommand(raw) {
  try {
    const data = JSON.parse(raw);
    const cmd =
      data?.tool_input?.command ??
      data?.tool?.input?.command ??
      data?.input?.command;
    return typeof cmd === 'string' ? cmd : null;
  } catch {
    return null;
  }
}

/**
 * Run guard.py for one hook event. `raw` is the hook payload exactly as Claude Code sent it.
 * `timeout` (ms) is for bash-guards.mjs, where the harness no longer times this guard on its own.
 */
export function runGuard(mode, raw, { timeout } = {}) {
  const skip = { status: 0, stdout: '', stderr: '' };
  if (mode[0] === 'pre-tool') {
    const cmd = extractBashCommand(raw);
    if (cmd !== null && (!PRETOOL_CMD_RE.test(cmd) || !PRETOOL_ACTION_RE.test(cmd))) return skip;
  } else if (mode[0] === 'post-tool') {
    const cmd = extractBashCommand(raw);
    if (cmd !== null && !POSTTOOL_CMD_RE.test(cmd)) return skip;
  }
  const result = spawnSync('python3', [guard, 'hook', ...mode], {
    cwd: process.cwd(),
    env: process.env,
    input: raw,
    encoding: 'utf8',
    timeout,
  });
  return { status: result.status ?? 0, stdout: result.stdout || '', stderr: result.stderr || '' };
}

if (!globalThis.__HOOK_ORCHESTRATOR__) {
  const mode = process.argv.slice(2);
  if (mode.length === 0) {
    process.stdout.write('{}\n');
    process.exit(0);
  }
  const result = runGuard(mode, readFileSync(0, 'utf8'));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.status);
}
