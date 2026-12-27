// npm 12 skips an install script nobody approved and still exits 0. If the tests then fail, the reason says so.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));
// As npm 12.2.3 and npm 11.19.1 print them.
const BLOCKED = 'npm warn install-scripts 1 package had install scripts blocked because they are not covered by allowScripts:\nnpm warn install-scripts   needs-build@1.0.0 (install: node make.js)';
const NOT_YET = 'npm warn install-scripts 1 package has install scripts not yet covered by allowScripts:\nnpm warn install-scripts   needs-build@1.0.0 (install: node make.js)';
const FAILS = 'exit 1', FAILS_UPGRADED = '! grep -q upgraded package.json';

// The reason try.sh gives, with an npm that prints `base` before the upgrades and `upgraded` with them.
function reason(command, base, upgraded = base) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-blocked-'));
  try {
    const repo = join(dir, 'repo'), plan = JSON.stringify({ group: { 'package.json': '{"upgraded":true}' }, leaveOneOut: [] });
    for (const folder of ['repo', 'bin']) mkdirSync(join(dir, folder));
    writeFileSync(join(dir, 'base.txt'), `${base}\n`);
    writeFileSync(join(dir, 'upgraded.txt'), `${upgraded}\n`);
    writeFileSync(join(dir, 'bin', 'npm'), `#!/bin/sh\nif grep -q upgraded package.json; then cat '${dir}/upgraded.txt'; else cat '${dir}/base.txt'; fi\n`);
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), '{}');
    writeFileSync(join(dir, 'plan.json'), plan);
    execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 60_000 });
    const done = spawnSync('bash', [script], {
      cwd: repo, encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'),
        PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: createHash('sha256').update(plan).digest('hex'), TARGET_PATH: '.', TEST_COMMAND: command,
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    return readFileSync(join(dir, 'output'), 'utf8').match(/^reason=(.*)$/m)[1];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const APPROVE = '. npm blocked install scripts. If the tests need them, run npm install-scripts ls, approve those and commit package.json';
const NEW_VERSIONS = '. npm blocked install scripts of the new versions. If the tests need them, allow those versions in allowScripts in package.json';

test('blocked on the base commit and the tests fail: says how to approve them, without a package name', () => {
  const said = reason(FAILS, BLOCKED);
  assert.ok(said.startsWith('no PR: the tests fail on the base commit') && said.endsWith(APPROVE), said);
  assert.doesNotMatch(said, /needs-build/);
});

test('blocked with and without the upgrades, and the tests fail with them: the same advice', () => {
  assert.equal(reason(FAILS_UPGRADED, BLOCKED), `no PR: the tests fail with every candidate set of upgrades${APPROVE}`);
});

test('blocked only with the upgrades: npm install-scripts ls would list nothing, so it names the new versions', () => {
  assert.equal(reason(FAILS_UPGRADED, 'added 1 package', BLOCKED), `no PR: the tests fail with every candidate set of upgrades${NEW_VERSIONS}`);
});

test('no such line at the start of a line: the reason stays as it was', () => {
  for (const text of ['added 1 package', NOT_YET, `> ${BLOCKED.split('\n')[0]}`]) {
    assert.doesNotMatch(reason(FAILS, text), /install scripts/, text);
    assert.equal(reason(FAILS_UPGRADED, text), 'no PR: the tests fail with every candidate set of upgrades', text);
  }
});

test('blocked and the tests pass: nothing changes', () => {
  assert.equal(reason('true', BLOCKED), 'tests pass with file set 0');
});
