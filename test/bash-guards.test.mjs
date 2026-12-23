// bash-guards.mjs must decide exactly what the separately registered guards decided.
// Every sample command goes through each guard as its own process (how they used to run) and through
// the one-process version, and the outcomes are compared.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS = '.claude/hooks';
const SEPARATE = {
  pre: [
    [`${HOOKS}/agent-worktree-guard.mjs`, 'pre-tool'],
    ['.claude/scripts/merge-guard.mjs'],
    [`${HOOKS}/destructive-git-guard.mjs`],
    [`${HOOKS}/commit-guard.mjs`],
    [`${HOOKS}/worktree-session-owner-guard.mjs`],
    [`${HOOKS}/pre-ship-review-guard.mjs`],
  ],
  post: [[`${HOOKS}/agent-worktree-guard.mjs`, 'post-tool'], [`${HOOKS}/worktree-owner-tracker.mjs`]],
};

// [command, must it be denied from the main checkout]
const FROM_MAIN = [
  ['ls -la', false],
  ['git status --short', false],
  ['echo "git reset --hard is dangerous"', false],
  ['git reset --hard HEAD~1', true],
  ['cd sub && git reset --hard', true],
  ['git clean -fd', true],
  ['git restore .', true],
  ['git push --force origin main', true],
  ['git rebase main', true],
  ['git commit -m "x"', true],
  ['git -C .worktrees/feature/a commit -m "x"', true], // owned by another session
  ['git commit --amend --no-edit', true],
  ['git checkout -b feature/y', true],
  ['git merge feature/a', true], // staged changes would be lost
  ['git worktree add ../b -b feature/b', true],
  ['gh pr merge 12 --squash --delete-branch', true],
  ['cat <<EOF\ngit reset --hard\nEOF', false],
];
const FROM_WORKTREE = [
  ['git commit -m "x"', true], // owned by another session
  ['git merge origin/main', true],
  ['gh pr merge 12 -d', true],
  ['npm run check:fast', false],
];

let repo;
let env;

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe' });
}

function runHook(script, args, payload) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(root, script), ...args], { cwd: payload.cwd, env });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', fail);
    child.on('close', () => done(stdout.trim() ? JSON.parse(stdout) : {}));
    child.stdin.end(JSON.stringify(payload));
  });
}

const reasons = (out) => out.hookSpecificOutput?.permissionDecisionReason ?? out.reason;
const verdict = (out) => out.hookSpecificOutput?.permissionDecision ?? out.decision ?? 'pass';

before(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'bag-guards-')));
  env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|ECC_|AWTG_)/.test(k)));
  env.CLAUDE_PROJECT_DIR = repo;
  git(repo, 'init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'sub'));
  writeFileSync(join(repo, 'sub/a.txt'), 'a');
  writeFileSync(join(repo, '.gitignore'), '.worktrees/\n.tmp/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', '.worktrees/feature/a', '-b', 'feature/a');
  for (const cwd of [repo, join(repo, '.worktrees/feature/a')]) {
    writeFileSync(join(cwd, 'staged.txt'), 's');
    git(cwd, 'add', 'staged.txt');
  }
});

after(() => rmSync(repo, { recursive: true, force: true }));

async function compare(cwd, samples) {
  for (const [command, denied] of samples) {
    const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, session_id: 'session-1' };
    const separate = await Promise.all(SEPARATE.pre.map(([script, ...args]) => runHook(script, args, payload)));
    const one = await runHook(`${HOOKS}/bash-guards.mjs`, ['pre'], payload);
    const denials = separate.filter((o) => verdict(o) === 'deny');
    assert.equal(verdict(one), denials.length ? 'deny' : 'pass', command);
    assert.equal(reasons(one), denials.length ? denials.map(reasons).join('\n\n') : undefined, command);
    assert.equal(verdict(one) === 'deny', denied, `the sample itself: ${command}`);
  }
}

async function ownWorktree(session) {
  // Where the owner file goes is the tracker's business; let it write the file.
  const payload = {
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: repo, session_id: session,
    tool_input: { command: 'git worktree add .worktrees/feature/a feature/a' }, tool_response: { exit_code: 0 },
  };
  await runHook(SEPARATE.post[1][0], [], payload);
}

test('PreToolUse: same decision and reasons as the separate guards', async () => {
  await ownWorktree('another-session');
  await compare(repo, FROM_MAIN);
  await compare(join(repo, '.worktrees/feature/a'), FROM_WORKTREE);
});

test('PostToolUse: records the owner and the ledger like the separate hooks', async () => {
  const command = 'git worktree add .worktrees/feature/c -b feature/c';
  git(repo, 'worktree', 'add', '-q', '.worktrees/feature/c', '-b', 'feature/c');
  const payload = (session) => ({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_response: { exit_code: 0 }, cwd: repo, session_id: session,
  });
  const places = ['.tmp', '.worktrees/feature/c/.tmp'];
  const outOf = async (run) => {
    for (const place of places) rmSync(join(repo, place), { recursive: true, force: true });
    const out = await run();
    const files = execFileSync('find', ['.', '-path', '*/.tmp/*', '-type', 'f'], { cwd: repo, encoding: 'utf8' }).split('\n').filter(Boolean).sort();
    const owner = files.find((f) => f.includes('/feature/c/') && f.endsWith('.session-owner'));
    return { out, files, owner: owner && readFileSync(join(repo, owner), 'utf8') };
  };
  const separate = await outOf(async () => {
    const ledger = await runHook(SEPARATE.post[0][0], ['post-tool'], payload('s'));
    await runHook(SEPARATE.post[1][0], [], payload('s'));
    return ledger;
  });
  const one = await outOf(() => runHook(`${HOOKS}/bash-guards.mjs`, ['post'], payload('s')));
  assert.ok(separate.owner, 'the sample must create an owner file');
  assert.deepEqual(one, separate);
});

test('a profile switch still turns off only that guard', async () => {
  const payload = { tool_name: 'Bash', tool_input: { command: 'git reset --hard' }, cwd: repo, session_id: 's' };
  env.ECC_DISABLED_HOOKS = 'destructive-git-guard';
  try {
    assert.equal(verdict(await runHook(`${HOOKS}/bash-guards.mjs`, ['pre'], payload)), 'pass');
    payload.tool_input.command = 'git commit --amend';
    assert.equal(verdict(await runHook(`${HOOKS}/bash-guards.mjs`, ['pre'], payload)), 'deny');
  } finally {
    delete env.ECC_DISABLED_HOOKS;
  }
});

test('settings.json registers the one-process form and every guard file exists', () => {
  const hooks = JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8')).hooks;
  for (const [name, event] of [['PreToolUse', 'pre'], ['PostToolUse', 'post']]) {
    const bash = hooks[name].filter((e) => /\bBash\b/.test(e.matcher)).flatMap((e) => e.hooks);
    assert.equal(bash.length, 1, `${name} must start one process per Bash call`);
    assert.ok(bash[0].command.endsWith(`bash-guards.mjs" ${event}`));
    for (const [script] of SEPARATE[event]) assert.ok(existsSync(join(root, script)));
  }
});
