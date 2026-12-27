// The reusable workflow's safety rules (read as text: no YAML parser here), and try.sh run for real
// against temporary git repos with a fake `npm` on PATH. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(join(root, file), 'utf8');
const uncommented = (file) => read(file).replace(/^\s*#.*\n/gm, '');

function jobs() {
  const [head, body] = uncommented('.github/workflows/fix.yml').split(/^jobs:\n/m);
  const parts = body.split(/^ {2}([\w-]+):\n/m).slice(1);
  return { head, ...Object.fromEntries(parts.flatMap((p, i) => (i % 2 ? [] : [[p, parts[i + 1]]]))) };
}
const permissions = (job) => Object.fromEntries(
  [...(/^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(job)?.[1] ?? '').matchAll(/([\w-]+): (\w+)/g)].map((m) => [m[1], m[2]]));

test('job permissions are exactly the three in the spec; only the job that reads earlier runs takes the caller\'s', () => {
  const { head, past, plan, try: attempt, open, ...more } = jobs();
  assert.deepEqual(Object.keys(more), []);
  assert.match(head, /^on:\n {2}workflow_call:/m);
  // `past` cannot ask for `actions: read`: a caller that does not grant it would not start at all. So it holds
  // the caller's token, and may run only our own action: no checkout, no shell, nothing from the repo.
  assert.doesNotMatch(head, /^permissions:/m);
  assert.doesNotMatch(past, /permissions:|\brun:/);
  assert.deepEqual([...past.matchAll(/uses: (.*)/g)].map((m) => m[1]), ['$/']);
  assert.match(head, /^concurrency:/m);
  assert.deepEqual(permissions(plan), { contents: 'read', 'pull-requests': 'read' });
  assert.deepEqual(permissions(attempt), { contents: 'read' });
  assert.deepEqual(permissions(open), { contents: 'write', 'pull-requests': 'write' });
  for (const input of ['path', 'test-command', 'dry-run']) assert.match(head, new RegExp(`^ {6}${input}:`, 'm'));
  assert.match(head, /default: npm test$/m);
});

test('try job: no cache, no persisted credentials, no secrets or token', () => {
  const { try: attempt } = jobs();
  assert.match(attempt, /^ {4}cache-mode: none$/m);
  assert.match(attempt, /persist-credentials: false/);
  assert.doesNotMatch(attempt, /github\.token|GITHUB_TOKEN|secrets/);
  for (const file of ['.github/workflows/fix.yml', 'try/action.yml', 'try/try.sh']) assert.doesNotMatch(uncommented(file), /secrets\s*[.:[]/);
  assert.doesNotMatch(uncommented('try/action.yml'), /github\.token|GITHUB_TOKEN/);
  const all = uncommented('.github/workflows/fix.yml');
  assert.equal(all.match(/actions\/checkout@/g).length, all.match(/persist-credentials: false/g).length);
});

test('every action is pinned by full sha, or is our own at the running commit', () => {
  for (const file of ['.github/workflows/fix.yml', 'node/action.yml', 'try/action.yml']) {
    for (const [, ref] of uncommented(file).matchAll(/uses:\s*(.+)/g)) {
      assert.match(ref, /^(\$\/[\w-]*|[\w-]+\/[\w-]+@[0-9a-f]{40} # v[\d.]+)$/, `${file}: ${ref}`);
    }
  }
});

test('no expression is expanded inside a run block', () => {
  for (const file of ['.github/workflows/fix.yml', 'node/action.yml', 'try/action.yml']) {
    const lines = uncommented(file).split('\n');
    lines.forEach((line, i) => {
      const run = /^(\s*(?:- )?)run:(.*)$/.exec(line);
      if (!run) return;
      const block = [run[2]];
      for (const next of lines.slice(i + 1)) {
        if (next.trim() && next.search(/\S/) <= run[1].length) break;
        block.push(next);
      }
      assert.doesNotMatch(block.join('\n'), /\$\{\{/, `${file}:${i + 1}`);
    });
  }
});

test('open job checks nothing out and runs no npm or shell', () => {
  const { open } = jobs();
  assert.doesNotMatch(open, /actions\/checkout|actions\/setup-node|\bnpm\b|^\s*(- )?run:/m);
  assert.match(open, /uses: \$\/$/m);
});

// --- try.sh ---

// `npm test` runs the repo's scripts.test with sh, as npm does.
const FAKE_NPM = `#!/usr/bin/env bash
case "$1" in
  ci) if [ -e node_modules ]; then echo 'node_modules left over'; exit 9; fi; mkdir node_modules; echo installed > node_modules/marker ;;
  test) exec sh -c "$(node -p "require('./package.json').scripts.test")" ;;
  *) echo "unexpected npm $*"; exit 8 ;;
esac
`;

// Fails when an earlier attempt left anything behind, then leaves all three kinds behind itself.
const DIRTY = 'if [ -e junk ] || grep -q dirty tracked.txt; then echo not clean; exit 7; fi; touch junk; echo dirty > tracked.txt';

const pkg = (scripts) => `${JSON.stringify({ name: 'app', version: '1.0.0', scripts })}\n`;
const lock = (...have) => `{"lockfileVersion":3,"have":"${have.join(' ')}"}\n`;
const set = (...have) => ({ 'package-lock.json': lock(...have) });
const plan = (...names) => ({
  group: set(...names),
  leaveOneOut: names.length > 1 ? names.map((out) => ({ without: out, files: set(...names.filter((n) => n !== out)) })) : [],
});

function outputs(text) {
  const out = {}, lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const multi = /^([\w-]+)<<(.+)$/.exec(lines[i]);
    if (multi) {
      const end = lines.indexOf(multi[2], i + 1);
      assert.ok(end > i, 'unterminated output');
      out[multi[1]] = lines.slice(i + 1, end).join('\n');
      i = end;
    } else if (lines[i]) {
      const at = lines[i].indexOf('=');
      assert.ok(at > 0, `bad output line: ${lines[i]}`);
      out[lines[i].slice(0, at)] = lines[i].slice(at + 1);
    }
  }
  return out;
}

function tryRepo({ script, scripts = { test: `${DIRTY}; ${script}` }, upgrades = plan('a', 'b'), sha, command = 'npm test', path = '.' }) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-try-test-'));
  try {
    const repo = join(dir, 'repo');
    const write = (file, content) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), content);
    };
    write('bin/npm', FAKE_NPM);
    chmodSync(join(dir, 'bin/npm'), 0o755);
    write('repo/package.json', pkg(scripts));
    write('repo/package-lock.json', lock('base'));
    write('repo/tracked.txt', 'clean\n');
    write('plan.json', JSON.stringify(upgrades));
    // No background maintenance: its lock file can vanish while try.sh copies the repository.
    for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', 'commit', '-qm', 'base']]) {
      execFileSync('git', args, { cwd: repo, timeout: 30_000 });
    }
    write('output', '');
    write('summary', '');
    mkdirSync(join(dir, 'temp'));
    const run = spawnSync('bash', [join(root, 'try/try.sh')], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 60_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: dir,
        RUNNER_TEMP: join(dir, 'temp'),
        GITHUB_OUTPUT: join(dir, 'output'),
        GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        GITHUB_TOKEN: 'sekret-token',
        PLAN_FILE: join(dir, 'plan.json'),
        PLAN_SHA256: sha ?? createHash('sha256').update(JSON.stringify(upgrades)).digest('hex'),
        TARGET_PATH: path,
        TEST_COMMAND: command,
      },
    });
    assert.equal(run.signal, null, run.stderr);
    return {
      status: run.status,
      stdout: run.stdout + run.stderr,
      out: outputs(readFileSync(join(dir, 'output'), 'utf8')),
      summary: readFileSync(join(dir, 'summary'), 'utf8'),
      untouched: execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8', timeout: 30_000 }) === ''
        && !existsSync(join(repo, 'node_modules')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('green group: index 0, and only base and the group are tried', () => {
  const r = tryRepo({ script: 'echo all good' });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.out.result, 'green');
  assert.equal(r.out.index, '0');
  assert.equal(r.out['base-exit'], '0');
  assert.equal(r.out.exit, '0');
  assert.deepEqual(JSON.parse(r.out['exit-codes']), { base: 0, 0: 0 });
  assert.equal(r.out.node, process.version);
  assert.ok(r.stdout.includes(process.version), 'prints the exact Node version');
  assert.match(r.out.log, /all good/);
  assert.ok(r.untouched, 'the checkout is not written to');
});

test('red base: no PR, with the reason, and no upgrade is tried', () => {
  const r = tryRepo({ script: 'echo broken already; exit 3' });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.out.result, 'none');
  assert.equal(r.out.index, '');
  assert.equal(r.out['base-exit'], '3');
  assert.match(r.out.reason, /base commit/);
  assert.deepEqual(JSON.parse(r.out['exit-codes']), { base: 3 });
  assert.match(r.summary, /base commit/);
});

test('one bad upgrade: the first green leave-one-out set is picked, each attempt clean', () => {
  const r = tryRepo({ script: 'if grep -qw b package-lock.json; then echo b breaks; exit 1; fi', upgrades: plan('a', 'b', 'c') });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.out.result, 'green');
  assert.equal(r.out.index, '2');
  assert.deepEqual(JSON.parse(r.out['exit-codes']), { base: 0, 0: 1, 1: 1, 2: 0 });
});

test('all red: no PR', () => {
  const r = tryRepo({ script: 'grep -qw base package-lock.json' });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.out.result, 'none');
  assert.equal(r.out.index, '');
  assert.match(r.out.reason, /tests fail/);
  assert.deepEqual(JSON.parse(r.out['exit-codes']), { base: 0, 0: 1, 1: 1, 2: 1 });
});

test('no test script, or the npm placeholder: no PR', () => {
  for (const scripts of [{}, { test: 'echo "Error: no test specified" && exit 1' }]) {
    const r = tryRepo({ scripts });
    assert.equal(r.status, 0, r.stdout);
    assert.equal(r.out.result, 'none');
    assert.match(r.out.reason, /test script/);
  }
});

test('no test script: the reason names a command the repo already has, and only a fixed name', () => {
  for (const [scripts, line] of [
    [{ build: 'x' }, 'test-command: npm run build'],
    [{ typecheck: 'x', build: 'x' }, 'test-command: npm run build'],
    [{ check: 'x' }, 'test-command: npm run check'],
    [{ build: 'x', 'test:ci': 'x', 'test:unit': 'x' }, 'test-command: npm run test:unit'],
    [{ build: 'x', 'test:ci': 'x' }, 'test-command: npm run test:ci'],
    [{ build: 'x', 'test:unit': 'echo later' }, 'test-command: npm run build'],
  ]) assert.ok(tryRepo({ scripts }).out.reason.endsWith(line), line);
  for (const scripts of [{}, { build: '' }, { 'build\n::error::x': 'x' }]) {
    assert.equal(tryRepo({ scripts }).out.reason, 'no PR: package.json has no test script');
  }
});

// Watch mode never ends; the second list must never be stopped.
const WATCHES = ['node --test --watch', 'node --watch --test test/', 'npx jest --watchAll', 'jest src --watch', 'NODE_ENV=test jest --watch --silent', 'npm run build && node --test --watch'];
const ENDS = ['node --test', 'jest --watch=false', 'jest --watchAll=false', 'jest --watchAll --watchAll=false', 'node build.js --watch', 'jest --watchman=false', 'jest --watchPathIgnorePatterns x', 'echo --watch && node --test', 'node --watch server.js & node --test', 'ng test', 'react-scripts test'];

test('a test script in watch mode: stopped before the first attempt, with the reason', () => {
  for (const s of WATCHES) {
    const r = tryRepo({ scripts: { test: s } });
    assert.equal(r.out.reason, 'no PR: the test script runs in watch mode and never ends', s);
    assert.doesNotMatch(r.stdout, /attempt base/);
  }
  assert.ok(tryRepo({ scripts: { test: WATCHES[0], 'test:ci': 'x' } }).out.reason.endsWith('test-command: npm run test:ci'));
});

test('a test script that ends by itself is not taken for watch mode', () => {
  const rule = (file) => readFileSync(join(root, file), 'utf8').match(/(?:WATCHING|watching) = \/(.*)\/;/)[1].replaceAll('\\x27', "'");
  assert.equal(rule('try/try.sh'), rule('src/init.mjs'));
  for (const s of ENDS) assert.doesNotMatch(s, new RegExp(rule('try/try.sh')), s);
});

test('a tampered plan is refused before anything runs', () => {
  const r = tryRepo({ script: 'echo RAN', sha: '0'.repeat(64) });
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.out, {});
  assert.match(r.stdout, /does not match its sha256/);
  assert.doesNotMatch(r.stdout, /RAN/);
});

test('a plan path outside the repo, or a path input outside it, is refused', () => {
  for (const bad of [{ upgrades: { group: { '../package.json': '{}' }, leaveOneOut: [] } }, { path: '..' }]) {
    const r = tryRepo({ script: 'echo RAN', ...bad });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /unsafe path|outside the repo/);
    assert.doesNotMatch(r.stdout, /RAN/);
  }
});

test('log lines and test-command text cannot set outputs, and no token reaches the tests', () => {
  const script = [
    'echo "token=${GITHUB_TOKEN:-none} out=${GITHUB_OUTPUT:-none}"',
    "echo EOF; echo ghadelimiter; echo 'index=99'; echo 'result<<X'",
  ].join('; ');
  const r = tryRepo({ script, command: 'npm test # "\nindex=98' });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.out.index, '0');
  assert.equal(r.out.result, 'green');
  assert.match(r.out.log, /token=none out=none/);
  assert.match(r.out.log, /^index=99$/m);
  assert.doesNotMatch(r.stdout, /sekret/);
  const stop = /::stop-commands::(\w+)/.exec(r.stdout)?.[1];
  assert.ok(stop && r.stdout.indexOf(`::${stop}::`) > r.stdout.indexOf('index=99'), 'workflow commands are off while tests print');
});
