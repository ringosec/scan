// "Your tests pass" is the promise of every pull request, so a test script that runs nothing is no test script.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function project(scripts) {
  const dir = made[made.push(mkdtempSync(join(tmpdir(), 'ringosec-empty-'))) - 1], repo = join(dir, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 30_000 });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'], { cwd: repo, timeout: 30_000 });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts }));
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
  return { dir, repo };
}

// What the test job ends with. Its npm does nothing and succeeds.
function tryIt(scripts, { command = 'npm test', env = {} } = {}) {
  const { dir, repo } = project(scripts);
  const plan = JSON.stringify({ upgrades: [{ name: 'a', to: '1.0.1' }], group: { 'package.json': '{}' }, leaveOneOut: [] });
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin/npm'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(dir, 'bin/npm'), 0o755);
  writeFileSync(join(dir, 'plan.json'), plan);
  const run = spawnSync('bash', [resolve('try/try.sh')], {
    cwd: repo, encoding: 'utf8', timeout: 50_000, killSignal: 'SIGKILL',
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'),
      PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: createHash('sha256').update(plan).digest('hex'),
      TARGET_PATH: '.', TEST_COMMAND: command, ...env,
    },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return readFileSync(join(dir, 'output'), 'utf8').replace(/ringosec_[0-9a-f]{32}/g, 'END');
}

const init = (scripts) => {
  const r = spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix', project(scripts).repo], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout;
};

const NOTHING = ['echo "No tests yet"', "echo 'a; b' c", 'true', ':', 'exit 0', 'echo a && exit 0', 'echo a; true;'];
const REAL = [
  'echo start && node --test', 'true && jest', 'echo a | tee log', 'echo $(jest)', 'echo "`jest`"', 'echo a & jest', 'echo a > log', 'exit 1', 'echo a || jest', 'echo a\njest', 'echoes',
];

for (const script of NOTHING) {
  test(`runs nothing: ${script}`, () => {
    assert.match(tryIt({ test: script, build: 'x' }), /^result=none$[^]*^reason=no PR: package\.json has no test script\. To check upgrades with your build script, set test-command: npm run build$/m);
    assert.match(init({ test: script }), /This repository has no test script/);
  });
}

test('everything else is a real test script', () => {
  for (const script of REAL) assert.doesNotMatch(init({ test: script }), /has no test script/, script);
  for (const script of ['echo start && node --test', 'echo a | tee log', 'echo a\njest']) assert.match(tryIt({ test: script }), /^result=green$/m, script);
});

test('npm test also runs pretest and posttest: with one of them the script is real', () => {
  for (const name of ['pretest', 'posttest']) {
    const scripts = { [name]: 'node --test', test: 'echo done' };
    assert.match(tryIt(scripts), /^result=green$/m);
    assert.doesNotMatch(init(scripts), /has no test script/);
  }
});

test('a custom test-command is taken as it is', () => {
  assert.match(tryIt({ test: 'true' }, { command: 'echo checked' }), /^result=green$/m);
});

test('FORCE_COLOR changes no output', () => {
  const plain = tryIt({ test: 'node --test' });
  assert.match(plain, /^index=0$/m);
  assert.equal(tryIt({ test: 'node --test' }, { env: { FORCE_COLOR: '1' } }), plain);
});
