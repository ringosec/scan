// An organization can allow only chosen actions. init and init --fix print the line to add, and it covers every action used. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function init(...args) {
  const dir = mkdtempSync(join(tmpdir(), 'init-allowed-'));
  made.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'], { cwd: dir });
  writeFileSync(join(dir, 'package.json'), '{"name":"app","version":"1.0.0"}');
  writeFileSync(join(dir, 'package-lock.json'), '{"name":"app","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"app","version":"1.0.0"}}}');
  const r = spawnSync('node', [CLI, 'init', ...args, dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [name] = readdirSync(join(dir, '.github/workflows'));
  return { out: r.stdout, workflow: readFileSync(join(dir, '.github/workflows', name), 'utf8') };
}
// The owners of the actions a file uses. './' and '$/' are in the same repository.
const owners = (text) => [...text.matchAll(/^\s*(?:- )?uses:\s*([\w-]+)\//gm)].map((m) => m[1]);
const ours = ['.github/workflows/fix.yml', 'action.yml', 'node/action.yml', 'try/action.yml']
  .filter((f) => existsSync(f)).flatMap((f) => owners(readFileSync(f, 'utf8')));
// 'a/*, b/*' alone on a line, as GitHub's setting takes it.
const allowed = (text) => {
  const line = text.match(/^\s*((?:[\w-]+\/\*, )+[\w-]+\/\*)\s*$/m);
  assert.ok(line, `no line to paste in:\n${text}`);
  return line[1].split(', ').map((p) => p.slice(0, -2));
};

for (const args of [[], ['--fix']]) {
  test(`init ${args.join(' ')} prints a line that allows every action it uses`, () => {
    const { out, workflow } = init(...args);
    const used = new Set([...owners(workflow), ...(args.length ? ours : [])]);
    assert.ok(used.has('ringosec') && used.has('actions'), [...used].join());
    assert.deepEqual(allowed(out.slice(out.indexOf('Nothing was committed'))).sort(), [...used].sort());
    assert.match(out, /If your organization limits/);
    assert.match(out, /owner/);
  });
}

test('the README names the same line for the weekly fix', () => {
  const line = readFileSync('README.md', 'utf8').match(/`((?:[\w-]+\/\*, )+[\w-]+\/\*)`/);
  assert.ok(line, 'no line in README.md');
  assert.deepEqual(line[1].split(', ').map((p) => p.slice(0, -2)).sort(), [...new Set(['ringosec', ...ours])].sort());
});
