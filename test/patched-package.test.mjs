// A patch-package patch for the old version makes `npm ci` fail with the new one. The run and the pull request say so.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { planFix, selectionFor } from '../src/fix/plan.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'patched-package-'));
after(() => rmSync(temp, { recursive: true, force: true }));

const lock = (names, version, bumped = names) => JSON.stringify({
  name: 'app', version: '1.0.0', lockfileVersion: 3,
  packages: {
    '': { name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map((n) => [n, '^1.0.0'])) },
    ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: bumped.includes(n) ? version : '1.0.0' }])),
  },
});

let count = 0;
// Plans an upgrade of every package from 1.0.0 to 1.0.1, in a project with these files in patches/.
async function plan(names, patches, along) {
  const repo = join(temp, `${count++}`, 'repo');
  mkdirSync(join(repo, 'patches'), { recursive: true });
  for (const file of patches) writeFileSync(join(repo, 'patches', file), 'a patch\n');
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"node --test"}}');
  writeFileSync(join(repo, 'package-lock.json'), lock(names, '1.0.0'));
  const files = (set) => ({ 'package-lock.json': lock(names, '1.0.1', set) });
  const { plan: made } = await planFix({
    repo,
    lookup: async () => names.map((name) => ({ package: name, version: '1.0.0', id: `GHSA-${name}`, severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: 's' })),
    resolveSets: async ({ upgrades }) => ({
      upgraded: upgrades.map((u) => ({ ...u, remaining: [], ...(along && { along }) })), dropped: [], group: files(names),
      leaveOneOut: names.length < 2 ? [] : names.map((without) => {
        const includes = names.filter((n) => n !== without);
        return { without, includes, files: files(includes) };
      }),
    }),
  });
  return { repo, made };
}

// try.sh with a stand-in for npm: like patch-package, `npm ci` fails when a patched package is not at 1.0.0.
function tried({ repo, made }, patched) {
  const at = join(repo, '..'), text = JSON.stringify(made);
  mkdirSync(join(at, 'bin'));
  const check = 'const p=JSON.parse(require("fs").readFileSync("package-lock.json")).packages;'
    + `process.exit(${JSON.stringify(patched)}.some((n)=>p["node_modules/"+n].version!=="1.0.0")?1:0)`;
  writeFileSync(join(at, 'bin/npm'), `#!/bin/sh\nexec node -e '${check}'\n`);
  chmodSync(join(at, 'bin/npm'), 0o755);
  writeFileSync(join(at, 'plan.json'), text);
  execFileSync('bash', [join(root, 'try/try.sh')], { cwd: repo, timeout: 60_000, stdio: 'pipe', env: {
    PATH: `${join(at, 'bin')}:${process.env.PATH}`, HOME: at, RUNNER_TEMP: at, GITHUB_OUTPUT: join(at, 'output'), GITHUB_STEP_SUMMARY: join(at, 'summary'),
    PLAN_FILE: join(at, 'plan.json'), PLAN_SHA256: createHash('sha256').update(text).digest('hex'), TARGET_PATH: '.', TEST_COMMAND: 'true',
  } });
  const output = readFileSync(join(at, 'output'), 'utf8');
  const get = (key) => new RegExp(`^${key}=(.*)$`, 'm').exec(output)[1];
  return { reason: get('reason'), index: get('index'), noInstall: get('no-install'), failed: get('failed'), summary: readFileSync(join(at, 'summary'), 'utf8') };
}

const note = (name) => `patches/ holds a patch for ${name}, made for another version. Delete it if the new version has the fix, or make it again with: npx patch-package ${name}`;
const none = 'no PR: npm ci fails with every candidate set of upgrades';

test('no upgrade installs: the run names the patched package and what to do', async () => {
  const got = tried(await plan(['lodash'], ['lodash+1.0.0.patch']), ['lodash']);
  assert.equal(got.reason, `${none}. ${note('lodash')}`);
  assert.match(got.summary, /^- `lodash@1\.0\.1`: npm ci failed \(exit 1\), patches\/ holds a patch for another version of `lodash`$/m);
});

test('the rest goes in: the pull request says why the patched package was left out', async () => {
  const project = await plan(['a', 'lodash'], ['lodash+1.0.0.patch']);
  const { index, noInstall, failed } = tried(project, ['lodash']);
  const { upgrades, listed } = selectionFor(project.made, index, noInstall, failed);
  assert.deepEqual(upgrades.map((u) => u.name), ['a']);
  assert.equal(listed[0].reason, `left out: npm ci failed with every upgrade together. ${note('lodash')}.`);
});

test('every way patch-package names a file is read, and only for the package itself', async () => {
  const patched = async (name, file, along) => (await plan([name], [file], along)).made.upgrades[0].patched;
  assert.deepEqual(await patched('@s/x', '@s+x+1.0.0.patch'), ['@s/x']);
  assert.deepEqual(await patched('x', 'parent++x+1.0.0.patch'), ['x']);
  assert.deepEqual(await patched('@s/x', '@o+parent++@s+x+1.0.0.patch'), ['@s/x']);
  assert.deepEqual(await patched('x', 'x+1.0.0+001+first.patch'), ['x']);
  assert.deepEqual(await patched('x', 'x+1.0.0.dev.patch'), ['x']);
  assert.deepEqual(await patched('x', 'moved+1.0.0.patch', [{ name: 'moved', from: ['1.0.0'], to: '1.0.1' }]), ['moved']);
  for (const file of ['xy+1.0.0.patch', '@s+x+1.0.0.patch', 'x++child+1.0.0.patch', 'x+1.0.1.patch', 'x+1.0.0.txt', 'x.patch']) {
    assert.equal(await patched('x', file), undefined, file);
  }
});

test('nothing changes for a patch of another package, without a patch, or when the tests are what failed', async () => {
  assert.equal(tried(await plan(['lodash'], ['other+1.0.0.patch']), ['lodash']).reason, none);
  assert.equal(tried(await plan(['lodash'], []), ['lodash']).reason, none);
  const { made } = await plan(['a', 'lodash'], ['lodash+1.0.0.patch']);
  const why = (noInstall, failed) => selectionFor(made, 2, noInstall, failed).listed[0].reason;
  assert.equal(why('none', '0'), 'left out: the tests did not pass with every upgrade together.');
  assert.doesNotMatch(why('0', '0,1'), /patches/); // it installed in set 1, so the patch is not what failed set 0
  assert.doesNotMatch(why(undefined, undefined), /patches/);
});
