// The store ZIP must hold everything the extension loads and nothing else from the checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

// Real things that sit next to the source in a working checkout, plus junk inside a source folder.
const STRAYS = [
  '.worktrees/feature-x/manifest.json',
  '.worktrees/feature-x/node_modules/pkg/index.js',
  'ai-inbox/20260101-000000__example.com__page__abc/shot.png',
  '.env.local',
  'node_modules/pkg/index.js',
  'some-future-dev-folder/notes.txt',
  'background/.DS_Store',
  'lib/.env',
  'lib/prompt.js.map',
];

let dir;
let entries;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'bag-package-'));
  for (const file of tracked) cpSync(join(root, file), join(dir, file), { recursive: true, verbatimSymlinks: true });
  for (const file of STRAYS) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), 'stray');
  }
  execFileSync('bash', [join(dir, 'package-extension.sh')], { cwd: tmpdir(), stdio: 'pipe' });
  const zip = join(dir, `browser-agent-guide-v${manifest.version}.zip`);
  entries = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n').filter((e) => e && !e.endsWith('/'));
});

after(() => rmSync(dir, { recursive: true, force: true }));

test('leaves out worktrees, captures, env files and other development files', () => {
  const top = [...new Set(entries.map((e) => e.split('/')[0]))].sort();
  assert.deepEqual(top, ['background', 'content', 'icons', 'lib', 'manifest.json', 'offscreen', 'options', 'sidepanel']);
  for (const file of STRAYS) assert.ok(!entries.includes(file), `${file} must not be packaged`);
});

test('contains every file reachable from the manifest', () => {
  const queue = JSON.stringify(manifest).match(/"[\w-]+\/[\w./-]+\.(?:js|css|html|png)"/g).map((s) => s.slice(1, -1));
  const seen = new Set();
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    assert.ok(entries.includes(file), `${file} is loaded by the extension but missing from the ZIP`);
    const source = /\.(?:js|html)$/.test(file) ? readFileSync(join(root, file), 'utf8') : '';
    const refs = file.endsWith('.html')
      ? [...source.matchAll(/(?:src|href)="([^"#:]+\.(?:js|css|png))"/g)]
      : [...source.matchAll(/(?:from|import)\s*\(?\s*'(\.{1,2}\/[^']+)'/g)];
    for (const [, ref] of refs) queue.push(posix.join(posix.dirname(file), ref));
  }
  assert.ok(seen.size > 15, `only ${seen.size} files were reached; the reference scan is broken`);
});
