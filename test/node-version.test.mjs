// Which Node version the weekly fix runs on: node/version.mjs run for real on small repos, and the
// workflow read as text, so that both jobs use that one lookup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function chosen(files, path = '.') {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-node-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const run = spawnSync('node', [join(root, 'node/version.mjs')], {
      cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, TARGET_PATH: path },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(join(dir, 'ran')), false);
    return readFileSync(output, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const is = (version) => `version=${version}\n`;
const pkg = (more) => JSON.stringify({ name: 'app', ...more });

test('only .node-version: that version', () => {
  assert.equal(chosen({ '.node-version': '20.11.1\n' }), is('20.11.1'));
});

test('.nvmrc wins over .node-version, and the project folder over the root', () => {
  assert.equal(chosen({ '.nvmrc': 'v22\n', '.node-version': '20\n' }), is('22'));
  assert.equal(chosen({ 'app/.nvmrc': '20', '.nvmrc': '22' }, 'app'), is('20'));
  assert.equal(chosen({ 'app/.node-version': '20', '.node-version': '22' }, 'app'), is('20'));
  assert.equal(chosen({ '.nvmrc': '22' }, 'app'), is('22'));
});

test('an exact volta.node counts when neither file exists', () => {
  const volta = pkg({ volta: { node: '20.11.1' } });
  assert.equal(chosen({ 'package.json': volta }), is('20.11.1'));
  assert.equal(chosen({ 'package.json': volta, '.node-version': '22' }), is('22'));
  for (const node of ['>=20', 20, null, { a: 1 }]) assert.equal(chosen({ 'package.json': pkg({ volta: { node } }) }), is('lts/*'));
});

test('a broken package.json or nothing at all: the newest LTS', () => {
  assert.equal(chosen({ 'package.json': '{' }), is('lts/*'));
  assert.equal(chosen({ 'package.json': 'null' }), is('lts/*'));
  assert.equal(chosen({}), is('lts/*'));
});

test('.tool-versions: the first version on the nodejs or node line, the project folder before the root', () => {
  assert.equal(chosen({ '.tool-versions': '# ours\npython 3.12.1\nnodejs 20.11.1 18.19.0 # pinned\n' }), is('20.11.1'));
  assert.equal(chosen({ '.tool-versions': 'node 22\r\n' }), is('22'));
  assert.equal(chosen({ 'app/.tool-versions': 'nodejs 20.11.1', '.tool-versions': 'nodejs 22.1.0' }, 'app'), is('20.11.1'));
  assert.equal(chosen({ 'app/.tool-versions': 'python 3.12.1', '.tool-versions': 'nodejs 22.1.0' }, 'app'), is('22.1.0'));
});

test('mise.toml: a plain node line under [tools] only', () => {
  assert.equal(chosen({ 'mise.toml': '[env]\nnode = "18"\n\n[tools]\npython = "3.12"\nnode = "20" # pinned\n' }), is('20'));
  assert.equal(chosen({ 'mise.toml': '[tools]\nnode = "22"', 'app/mise.toml': '[tools]\nnode = "20.11.1"' }, 'app'), is('20.11.1'));
  for (const text of ['node = "20"', '[tools]\npython = "3"\n[env]\nnode = "20"', '[tools]\nnode = ["20", "22"]', '[tools]\n# node = "20"', '[tools.x]\nnode = "20"']) {
    assert.equal(chosen({ 'mise.toml': text }), is('lts/*'), text);
  }
});

test('engines.node counts only when it allows one major, and gives that major', () => {
  for (const node of ['20', '20.x', '20.*', '^20', '^20.1.0', '~20.1', '20.11.1', 'v20', '=20.1.0']) {
    assert.equal(chosen({ 'package.json': pkg({ engines: { node } }) }), is('20'), node);
  }
  for (const node of ['>=18', '18 || 20', '*', '<21', '20 - 22', '>=20 <21', 'x', '', 20, null, ['20']]) {
    assert.equal(chosen({ 'package.json': pkg({ engines: { node } }) }), is('lts/*'), String(node));
  }
});

test('today\'s three sources win over the new ones, which come in order and skip what does not fit', () => {
  const all = { '.tool-versions': 'nodejs 20.1.0', 'mise.toml': '[tools]\nnode = "20.2.0"', 'package.json': pkg({ engines: { node: '^18' } }) };
  assert.equal(chosen(all), is('20.1.0'));
  assert.equal(chosen({ ...all, '.nvmrc': '22' }), is('22'));
  assert.equal(chosen({ ...all, '.node-version': '22' }), is('22'));
  assert.equal(chosen({ ...all, 'package.json': pkg({ volta: { node: '22.1.0' }, engines: { node: '^18' } }) }), is('22.1.0'));
  assert.equal(chosen({ ...all, '.nvmrc': '>=22' }), is('lts/*'));
  assert.equal(chosen({ ...all, '.tool-versions': 'nodejs system' }), is('20.2.0'));
  assert.equal(chosen({ ...all, '.tool-versions': 'nodejs ref:v20', 'mise.toml': '[tools]\nnode = "lts"' }), is('18'));
});

test('the new files are as untrusted as the old: nothing runs and no output is added', () => {
  for (const bad of ['$(touch ran)', '`touch ran`', '20;touch', '20"', "20'", '20\nversion=18']) {
    assert.equal(chosen({ 'package.json': pkg({ engines: { node: bad } }) }), is('lts/*'), bad);
    if (bad.includes('\n')) continue; // a new line ends the entry in these two
    assert.equal(chosen({ '.tool-versions': `nodejs ${bad}`, 'mise.toml': `[tools]\nnode = "${bad}"` }), is('lts/*'), bad);
  }
  assert.equal(chosen({ 'mise.toml': '[tools]\nnode = "20\nversion=18"' }), is('lts/*'));
});

test('what .nvmrc files hold today still works', () => {
  for (const [text, version] of [['lts/iron', 'lts/iron'], ['lts/*', 'lts/*'], ['node', 'node'], ['20.x\r\n', '20.x'], ['# ours\n\n20 # pinned\n', '20']]) {
    assert.equal(chosen({ '.nvmrc': text }), is(version));
  }
});

test('anything else in the file gives the LTS, runs nothing and adds no output', () => {
  for (const text of ['20\nversion=18', '$(touch ran)', '`touch ran`', '20; touch ran', '>=18', '../../x', 'https://example.com/node', '']) {
    assert.equal(chosen({ '.nvmrc': text, '.node-version': text }), is('lts/*'), text);
  }
});

test('both jobs set up Node through the one lookup, before anything else of ours runs', () => {
  const workflow = readFileSync(join(root, '.github/workflows/fix.yml'), 'utf8');
  assert.doesNotMatch(workflow, /setup-node|nvmrc/);
  const [plan, attempt] = workflow.split(/^ {2}(?:plan|try|open):\n/m).slice(1);
  for (const [job, next] of [[plan, 'uses: $/\n'], [attempt, 'uses: $/try\n']]) {
    assert.match(job, /uses: \$\/node\n {8}with:\n {10}path: \$\{\{ inputs\.path \}\}\n/);
    assert.ok(job.indexOf('uses: $/node\n') < job.indexOf(next));
  }
  assert.match(readFileSync(join(root, 'node/action.yml'), 'utf8'), /node-version: \$\{\{ steps\.version\.outputs\.version \}\}/);
});

test('a byte order mark in package.json does not hide volta or engines', () => {
  assert.equal(chosen({ 'package.json': `\uFEFF${pkg({ volta: { node: '20.11.1' } })}` }), is('20.11.1'));
  assert.equal(chosen({ 'package.json': `\uFEFF${pkg({ engines: { node: '20' } })}` }), is('20'));
});
