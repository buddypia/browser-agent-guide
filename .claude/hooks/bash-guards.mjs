#!/usr/bin/env node

/**
 * bash-guards.mjs — every Claude Code Bash guard in one process.
 *
 * Usage (.claude/settings.json): node bash-guards.mjs <pre|post>
 *
 * Each guard used to be registered as its own command, so one `ls` started six Node processes before
 * it ran and two after. This runs the same guards one after another, in the order they were registered.
 * The guards themselves are unchanged and still work as standalone scripts (Codex and Antigravity call
 * them that way); test/bash-guards.test.mjs compares both forms over sample commands.
 *
 * - One guard failing to load, throwing or timing out never stops the others (fail-open per guard).
 * - Any `deny` denies the call. When several guards deny, every reason is reported.
 */

import { readFileSync } from 'node:fs';

globalThis.__HOOK_ORCHESTRATOR__ = true; // keeps the guards' own standalone main from reading stdin

/** `id` is set where the guard honours ECC_HOOK_PROFILE / ECC_DISABLED_HOOKS on its own. */
const GUARDS = {
  pre: [
    { load: () => import('./agent-worktree-guard.mjs'), mode: 'pre-tool' },
    { load: () => import('../scripts/merge-guard.mjs') },
    { load: () => import('./destructive-git-guard.mjs'), id: 'destructive-git-guard' },
    { load: () => import('./commit-guard.mjs'), id: 'commit-guard' },
    { load: () => import('./worktree-session-owner-guard.mjs'), id: 'worktree-session-owner-guard' },
    { load: () => import('./pre-ship-review-guard.mjs'), id: 'pre-ship-review-guard' },
  ],
  post: [
    { load: () => import('./agent-worktree-guard.mjs'), mode: 'post-tool' },
    { load: () => import('./worktree-owner-tracker.mjs') },
  ],
};

// guard.py had its own 5 s limit as a separate hook command; a slow `gh` call must not hold the rest up.
const GUARD_PY_TIMEOUT_MS = 5000;

// A guard can only fire on a command that contains one of these, so anything else ends here.
const RELEVANT = {
  pre: /git|gh|rm/i,
  post: /commit|push|pr|worktree|wt\.new|BR=|BRANCH=|--branch|-b/i,
};

/** Merge guard outputs the way Claude Code merges parallel hooks: deny / block wins, reasons add up. */
export function mergeOutputs(outputs) {
  const said = outputs.filter((o) => o && Object.keys(o).length > 0);
  if (said.length < 2) return said[0] || {};
  const specific = (o) => o.hookSpecificOutput || {};
  const denied = said.filter((o) => specific(o).permissionDecision === 'deny');
  if (denied.length) {
    const reason = denied.map((o) => specific(o).permissionDecisionReason).join('\n\n');
    return { hookSpecificOutput: { ...specific(denied[0]), permissionDecisionReason: reason } };
  }
  const blocked = said.filter((o) => o.decision === 'block');
  if (blocked.length) return { ...blocked[0], reason: blocked.map((o) => o.reason).join('\n\n') };
  return said[0];
}

async function runOne(guard, raw, data, isHookEnabled) {
  try {
    if (guard.id && !isHookEnabled(guard.id)) return {};
    const module = await guard.load();
    if (!guard.mode) return await module.run(data);
    const { stdout } = module.runGuard([guard.mode], raw, { timeout: GUARD_PY_TIMEOUT_MS });
    return stdout.trim() ? JSON.parse(stdout) : {};
  } catch {
    return {};
  }
}

export async function runGuards(event, raw) {
  let data = {};
  try {
    data = JSON.parse(raw);
  } catch {
    // the guards treat an unreadable payload as "nothing to check"
  }
  const command = data?.tool_input?.command;
  if (typeof command === 'string' && !RELEVANT[event].test(command)) return {};
  const { isHookEnabled } = await import('../scripts/lib/hook-flags.mjs');
  const outputs = [];
  for (const guard of GUARDS[event]) outputs.push(await runOne(guard, raw, data, isHookEnabled));
  return mergeOutputs(outputs);
}

const event = process.argv[2];
if (event in GUARDS) {
  console.log(JSON.stringify(await runGuards(event, readFileSync(0, 'utf8'))));
}
