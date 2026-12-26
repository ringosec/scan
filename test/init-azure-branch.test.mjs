// `ringosec init` on Azure: the pipeline's trigger names the repo's own default branch. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const yaml = (text) => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.dump(YAML.safe_load(STDIN.read))'], { input: text, encoding: 'utf8' }));

function init(branch, detach) {
  const dir = mkdtempSync(join(tmpdir(), 'azure-'));
  made.push(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base');
  git('remote', 'add', 'origin', 'https://acme@dev.azure.com/acme/app/_git/app');
  writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
  if (detach) git('checkout', '-q', '--detach');
  const r = spawnSync('node', [resolve('src/cli.mjs'), 'init', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(join(dir, 'azure-pipelines.yml'), 'utf8');
  assert.ok(r.stdout.includes(text), 'the file is shown');
  return { text, out: r.stdout };
}

for (const branch of ['develop', "it's", 'a#b', 'c++', 'release/2.x', '!odd', 'x$&y']) {
  test(`default branch ${branch}: the trigger names it, as one string`, () => assert.deepEqual(yaml(init(branch).text).trigger, [branch]));
}

test('main, master and no known default branch: the same file, with both usual names', () => {
  const { text, out } = init('main');
  assert.match(text, /^trigger: \[main, master\]$/m);
  assert.equal(init('master').text, text);
  assert.equal(init('develop', true).text, text);
  assert.doesNotMatch(out, /by hand/);
});

test('a name the file cannot hold: the usual text, and it says where to add the branch', () => {
  const { text, out } = init('a${{b');
  assert.match(text, /^trigger: \[main, master\]$/m);
  assert.match(out, /Add it under `trigger:` by hand/);
});
