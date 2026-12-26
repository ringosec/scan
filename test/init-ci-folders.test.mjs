// `ringosec init` off GitHub, where the lockfile is not at the top: the job it writes has to be able to pass. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'init-ci-')); made.push(d); return d; };
const LOCK = '{"name":"a","lockfileVersion":3,"packages":{}}';
const yaml = (text) => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.dump(YAML.safe_load(STDIN.read))'], { input: text, encoding: 'utf8' }));

const CIS = {
  GitLab: ['git@gitlab.com:acme/app.git', '.gitlab-ci.yml', (t) => yaml(t).ringosec.script.join('\n')],
  Bitbucket: ['git@bitbucket.org:acme/app.git', 'bitbucket-pipelines.yml', (t) => yaml(t).pipelines['pull-requests']['**'][0].step.script[0]],
  Azure: ['https://acme@dev.azure.com/acme/app/_git/app', 'azure-pipelines.yml', (t) => yaml(t).steps[1].script],
  // Nothing is written for Jenkins: the stage is in the output. Groovy's '…' unescapes \\ and \'.
  Jenkins: ['git@git.acme.io:x/app.git', null, (t) => t.match(/script: '(.*)'\)/)[1].replace(/\\(.)/g, '$1')],
  'a CI init does not know': ['git@git.acme.io:x/app.git', null, (t) => t.split('\n').find((l) => l.includes('npm install -g'))],
};

function init(ci, files) {
  const [remote, file, command] = CIS[ci];
  const dir = temp();
  const all = ci === 'Jenkins' ? { Jenkinsfile: 'pipeline {}\n', ...files } : files;
  for (const [name, body] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('remote', 'add', 'origin', remote);
  git('add', '-A');
  const r = spawnSync('node', [resolve('src/cli.mjs'), 'init', dir], { encoding: 'utf8' });
  assert.equal(r.stderr, '');
  const wrote = file !== null && existsSync(join(dir, file));
  return { status: r.status, out: r.stdout, wrote, command: () => command(wrote ? readFileSync(join(dir, file), 'utf8') : r.stdout) };
}

/** Runs the job with npm and ringosec replaced. `codes` has the scan's exit for each folder; anything else exits 2. */
function job(line, codes) {
  const bin = temp();
  const scan = `#!/bin/sh\necho "$1|$2" >> "${bin}/log"\ncase "$2" in\n${Object.entries(codes).map(([f, c]) => `  "${f}") exit ${c};;`).join('\n')}\nesac\nexit 2\n`;
  writeFileSync(join(bin, 'scan'), scan);
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\nto="${bin}"\nwhile [ $# -gt 0 ]; do [ "$1" = --prefix ] && to="$2/bin"; shift; done\nmkdir -p "$to"; cp "${bin}/scan" "$to/ringosec"; chmod +x "$to/ringosec"\n`, { mode: 0o755 });
  // -e, as the CI systems run it: a scan with findings must not end the job before the next folder.
  const { status } = spawnSync('sh', ['-ec', line], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
  return { status, ran: readFileSync(join(bin, 'log'), 'utf8').trim().split('\n') };
}
// GitLab and Jenkins read exit 1 as a warning; the others get 0 for it.
const warns = (ci) => (ci === 'GitLab' || ci === 'Jenkins' ? 1 : 0);

for (const ci of Object.keys(CIS)) {
  test(`${ci}: a lockfile only in web/ is the one the job checks`, () => {
    const r = init(ci, { 'web/package-lock.json': LOCK });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(job(r.command(), { web: 0 }), { status: 0, ran: ['scan|web'] });
    assert.match(r.out, /web/);
  });

  test(`${ci}: every folder is scanned, and the worst exit code is the job's`, () => {
    const r = init(ci, { 'api/package.json': '{}', 'api/yarn.lock': '# yarn lockfile v1\n', 'web/package-lock.json': LOCK });
    const ran = ['scan|api', 'scan|web'];
    assert.deepEqual(job(r.command(), { api: 0, web: 0 }), { status: 0, ran });
    assert.deepEqual(job(r.command(), { api: 1, web: 0 }), { status: warns(ci), ran });
    for (const codes of [{ api: 2, web: 1 }, { api: 1, web: 2 }]) {
      const { status, ran: both } = job(r.command(), codes);
      assert.ok(status > warns(ci), `${JSON.stringify(codes)} gave ${status}`);
      assert.deepEqual(both, ran);
    }
  });

  test(`${ci}: a folder name with a space and a quote stays one name`, () => {
    const r = init(ci, { "it's a: #1/package-lock.json": LOCK });
    assert.deepEqual(job(r.command(), { "it's a: #1": 0 }), { status: 0, ran: ["scan|it's a: #1"] });
  });

  test(`${ci}: a folder name the CI would fill in is refused`, () => {
    const r = init(ci, { 'a$(id)/package-lock.json': LOCK });
    assert.equal(r.status, 2);
    assert.equal(r.wrote, false);
    assert.match(r.out, /a\$\(id\).*No file was written/s);
  });

  test(`${ci}: with only a Bun lockfile, init says so and writes nothing`, () => {
    const r = init(ci, { 'package.json': '{}', 'bun.lock': '{}' });
    assert.equal(r.status, 2);
    assert.equal(r.wrote, false);
    assert.match(r.out, /bun\.lock is not supported.*No file was written/s);
    assert.doesNotMatch(r.out, /npm install -g/);
  });

  test(`${ci}: with a lockfile at the top, only the top is scanned`, () => {
    const r = init(ci, { 'package-lock.json': LOCK, 'web/package-lock.json': LOCK });
    assert.equal(r.status, 0);
    assert.deepEqual(job(r.command(), { '': 0 }), { status: 0, ran: ['scan|'] });
  });
}

test('a folder whose lockfile cannot be read is named, and the others are scanned', () => {
  const r = init('GitLab', { 'old/package-lock.json': '{"lockfileVersion":1}', 'web/package-lock.json': LOCK });
  assert.deepEqual(job(r.command(), { web: 0 }).ran, ['scan|web']);
  assert.match(r.out, /cannot be read.*old/s);
});
