// `ringosec init` writes the scan workflow (flows.md C, task G2). Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const SCAN = '.github/workflows/ringosec.yml';
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
function repo(files = {}, remote = 'git@github.com:acme/app.git') {
  const dir = mkdtempSync(join(tmpdir(), 'init-'));
  made.push(dir);
  git(dir, 'init', '-q');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
const run = (...args) => spawnSync('node', [CLI, ...args], { encoding: 'utf8' });
const read = (dir, file) => readFileSync(join(dir, file), 'utf8');
// Ruby ships a YAML parser on macOS and GitHub's runners, so the package needs none. YAML 1.1 reads `on` as true.
const yaml = (text) => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.dump(YAML.safe_load(STDIN.read))'], { input: text, encoding: 'utf8' }));
const pinned = (text) => {
  const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length, text);
  for (const ref of uses) assert.match(ref, /^[\w./-]+@[0-9a-f]{40}$/);
  return uses;
};
const nothingCommitted = (dir) => {
  assert.equal(git(dir, 'rev-list', '--count', '--all').trim(), '1');
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
};

test('init writes a valid, pinned scan workflow with least permissions, shows it, commits nothing', () => {
  const dir = repo();
  const r = run('init', dir);
  assert.equal(r.status, 0, r.stderr);
  const text = read(dir, SCAN);
  assert.ok(r.stdout.includes(text), 'the file is shown');
  assert.match(r.stdout, /Nothing was committed/);
  const doc = yaml(text);
  assert.ok('pull_request' in doc.true);
  assert.deepEqual(doc.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(doc.jobs), ['scan']);
  assert.deepEqual(doc.jobs.scan.permissions, { actions: 'read', contents: 'read', 'security-events': 'write' });
  pinned(text);
  const [, action, upload] = doc.jobs.scan.steps;
  assert.equal(action.with['fail-on'], 'none');
  assert.equal(upload['continue-on-error'], true, 'no code scanning must not fail the job');
  nothingCommitted(dir);
});

test('init from a subfolder writes at the repository root', () => {
  const dir = repo({ 'pkg/a.js': '' });
  assert.equal(run('init', join(dir, 'pkg')).status, 0);
  assert.ok(existsSync(join(dir, SCAN)));
  assert.ok(!existsSync(join(dir, 'pkg', SCAN)));
});

test('init never overwrites: it prints the difference and stops', () => {
  const dir = repo({ [SCAN]: 'name: mine\n' });
  const r = run('init', dir);
  assert.equal(r.status, 2, r.stdout);
  assert.equal(read(dir, SCAN), 'name: mine\n');
  assert.match(r.stdout, /already exists/);
  assert.match(r.stdout, /^-name: mine$/m);
  assert.match(r.stdout, /^\+name: ringosec$/m);
  nothingCommitted(dir);
});

test('init a second time changes nothing and says so', () => {
  const dir = repo();
  run('init', dir);
  const r = run('init', dir);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /already set up/);
});

const PIN = /npm install -g .*"github:ringosec\/scan#[0-9a-f]{40}"/;
// The scan needs a lockfile, so init writes a job for another CI only when there is one.
const LOCKED = { 'package-lock.json': '{"lockfileVersion":3,"packages":{}}' };
const HOSTS = [
  ['.gitlab-ci.yml', ['git@gitlab.com:acme/app.git', 'https://gitlab.acme.io/x/app.git'], (d) => d.ringosec.script.join('\n')],
  ['bitbucket-pipelines.yml', ['git@bitbucket.org:acme/app.git'], (d) => d.pipelines['pull-requests']['**'][0].step.script[0]],
  ['azure-pipelines.yml', ['https://acme@dev.azure.com/acme/app/_git/app', 'git@ssh.dev.azure.com:v3/acme/app/app'], (d) => d.steps[1].script],
];
for (const [file, remotes, command] of HOSTS) {
  test(`init writes a valid, pinned ${file} for its host, once, and commits nothing`, () => {
    for (const remote of remotes) {
      const dir = repo(LOCKED, remote);
      const r = run('init', dir);
      assert.equal(r.status, 0, r.stderr);
      const text = read(dir, file);
      assert.ok(r.stdout.includes(text), 'the file is shown');
      assert.match(command(yaml(text)), PIN);
      assert.ok(!existsSync(join(dir, '.github')));
      nothingCommitted(dir);
      const again = run('init', dir).stdout;
      assert.match(again, /already runs ringosec/);
      assert.doesNotMatch(again, /npm 12/);
      assert.equal(read(dir, file), text);
      // A file from before the flag: still seen as set up, and told what npm 12 needs.
      const old = text.replaceAll(' --allow-git=all', '');
      writeFileSync(join(dir, file), old);
      assert.match(run('init', dir).stdout, /already runs ringosec[^]*npm 12 refuses its install line[^]*--allow-git=all/);
      assert.equal(read(dir, file), old);
    }
  });

  test(`init leaves an existing ${file} alone and prints what to add`, () => {
    const dir = repo({ ...LOCKED, [file]: 'mine: 1\n' }, remotes[0]);
    const r = run('init', dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(dir, file), 'mine: 1\n');
    assert.match(r.stdout, /already exists, so nothing was written/);
    assert.match(r.stdout, PIN);
  });
}

test('on GitLab, findings are a warning and a check that could not run fails the job', () => {
  const dir = repo(LOCKED, 'git@gitlab.com:acme/app.git');
  run('init', dir);
  assert.deepEqual(yaml(read(dir, '.gitlab-ci.yml')).ringosec.allow_failure, { exit_codes: 1 });
});

// npm and ringosec replaced by stubs: [npm's exit, the scan's exit, may the job pass?].
const RUNS = [[0, 0, true], [0, 1, true], [0, 2, false], [1, 0, false]];
function jobExit(line, npm, scan) {
  const bin = mkdtempSync(join(tmpdir(), 'init-bin-'));
  made.push(bin);
  // Installs a stub `ringosec` on the PATH, or below --prefix as npm does.
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\n[ ${npm} -eq 0 ] || exit ${npm}\nto="${bin}"\nwhile [ $# -gt 0 ]; do [ "$1" = --prefix ] && to="$2/bin"; shift; done\nmkdir -p "$to"; printf '#!/bin/sh\\nexit ${scan}\\n' > "$to/ringosec"; chmod +x "$to/ringosec"\n`, { mode: 0o755 });
  return spawnSync('sh', ['-c', line], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } }).status;
}

test('findings pass; a failed install or an unfinished scan never does', () => {
  for (const [file, remotes, command] of HOSTS) {
    const dir = repo(LOCKED, remotes[0]);
    run('init', dir);
    const doc = yaml(read(dir, file));
    for (const [npm, scan, passes] of RUNS) {
      const code = jobExit(command(doc), npm, scan);
      assert.equal(code === 0 || code === doc.ringosec?.allow_failure.exit_codes, passes, `${file}: npm ${npm}, scan ${scan}`);
    }
  }
  const other = run('init', repo(LOCKED, 'git@git.acme.io:x/app.git')).stdout.split('\n').find((l) => PIN.test(l));
  for (const [npm, scan, passes] of RUNS) assert.equal(jobExit(other, npm, scan) === 0, passes, `other: npm ${npm}, scan ${scan}`);
  // The Jenkins stage reads the status itself: 1 is unstable, more is an error.
  const stage = run('init', repo({ ...LOCKED, Jenkinsfile: '' }, 'git@git.acme.io:x/app.git')).stdout.match(/script: '(.*)'\)/)[1];
  for (const [npm, scan, passes] of RUNS) assert.equal(jobExit(stage, npm, scan) <= 1, passes, `Jenkins: npm ${npm}, scan ${scan}`);
});

test('the Jenkins stage installs on a Docker agent whose user has no home folder', () => {
  const stage = run('init', repo({ ...LOCKED, Jenkinsfile: '' }, 'git@git.acme.io:x/app.git')).stdout.match(/script: '(.*)'\)/)[1];
  const bin = mkdtempSync(join(tmpdir(), 'init-bin-'));
  made.push(bin);
  // Jenkins starts such an agent with the user id of Jenkins and HOME=/, so npm's own cache folder, /.npm, cannot be made.
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\nwhile [ $# -gt 0 ]; do case $1 in --prefix) to=$2;; --cache) cache=$2;; esac; shift; done\n[ -n "$cache" ] && mkdir -p "$cache" "$to/bin" || exit 243\nprintf '#!/bin/sh\\nexit 0\\n' > "$to/bin/ringosec"; chmod +x "$to/bin/ringosec"\n`, { mode: 0o755 });
  assert.equal(spawnSync('sh', ['-c', stage], { env: { HOME: '/', PATH: `${bin}:/usr/bin:/bin` } }).status, 0);
});

test('a repo with a Jenkinsfile gets a stage to paste, wherever it is hosted', () => {
  for (const remote of ['git@git.acme.io:x/app.git', 'git@bitbucket.org:acme/app.git', 'git@github.com:acme/app.git']) {
    const dir = repo({ ...LOCKED, Jenkinsfile: 'pipeline {}\n' }, remote);
    const r = run('init', dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /stage\('ringosec'\)/);
    assert.match(r.stdout, PIN);
    assert.equal(read(dir, 'Jenkinsfile'), 'pipeline {}\n');
    assert.equal(git(dir, 'status', '--porcelain').trim(), '?? Jenkinsfile\n?? package-lock.json');
  }
  const both = repo({ Jenkinsfile: '', '.github/x': '' });
  run('init', both);
  assert.ok(existsSync(join(both, SCAN)), 'a repo that uses GitHub Actions keeps its workflow');
});

test('an unknown host gets one command and no file; the weekly fix says it is GitHub only for now', () => {
  const dir = repo(LOCKED, 'git@git.acme.io:x/app.git');
  assert.match(run('init', dir).stdout, PIN);
  assert.equal(git(dir, 'status', '--porcelain').trim(), '?? package-lock.json');
  const fix = run('init', dir, '--fix');
  assert.equal(fix.status, 2);
  assert.match(fix.stdout, /github\.com only for now/);
});

test('no remote yet, or an SSH alias in a repo that has .github, still gets the workflow', () => {
  for (const dir of [repo({}, null), repo({ '.github/x': '' }, 'git@work:acme/app.git'), repo({}, 'https://github.com/acme/app')]) {
    assert.equal(run('init', dir).status, 0);
    assert.ok(existsSync(join(dir, SCAN)));
  }
});

test('outside a git repository: one sentence, no file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'init-'));
  made.push(dir);
  const r = run('init', dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not in a git repository/);
  assert.ok(!existsSync(join(dir, '.github')));
});

// `ringosec init --fix` writes the weekly workflow (flows.md D, task G3).
const FIX = '.github/workflows/ringosec-fix.yml';
// init --fix writes only where the weekly run can read a lockfile.
const NPM = { 'package.json': '{"scripts":{"test":"node --test"}}', 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}' };

test('init --fix writes the weekly workflow: dry run on, least permissions, and prints the setting', () => {
  const dir = repo(NPM);
  const r = run('init', '--fix', dir);
  assert.equal(r.status, 0, r.stderr);
  const text = read(dir, FIX);
  assert.ok(r.stdout.includes(text), 'the file is shown');
  assert.match(r.stdout, /Settings > Actions > General/);
  assert.match(r.stdout, /Allow GitHub Actions to create and approve pull requests/);
  assert.match(r.stdout, /organization/);
  assert.match(r.stdout, /Nothing was committed/);
  assert.match(r.stdout, /public repository[^.]*60 days[\s\S]*Actions tab[\s\S]*https:\/\/docs\.github\.com\//, 'GitHub can stop the weekly run');
  const doc = yaml(text);
  assert.ok('schedule' in doc.true && 'workflow_dispatch' in doc.true);
  assert.deepEqual(doc.permissions, {});
  assert.deepEqual(Object.keys(doc.jobs), ['fix']);
  // What the called workflow's jobs ask for, and nothing else.
  assert.deepEqual(doc.jobs.fix.permissions, { contents: 'write', 'pull-requests': 'write', actions: 'read' });
  // A literal: a scheduled run has no inputs, and must not open a PR either.
  assert.deepEqual(doc.jobs.fix.with, { 'dry-run': true });
  const [ref] = pinned(text);
  assert.ok(!existsSync(join(dir, SCAN)), 'only the weekly workflow');
  nothingCommitted(dir);

  // The pinned commit holds the workflow, and that workflow takes dry-run.
  const [, file, sha] = ref.match(/^ringosec\/scan\/(.+)@(.+)$/);
  const called = spawnSync('git', ['show', `${sha}:${file}`], { encoding: 'utf8' });
  // A shallow CI checkout may not have the commit.
  if (called.status === 0) assert.match(called.stdout, /workflow_call:[\s\S]*\bdry-run:/);
});

test('both workflows pin the same commit of this Action, and it runs on Node 24', () => {
  const dir = repo(NPM);
  for (const args of [['init', dir], ['init', '--fix', dir]]) assert.equal(run(...args).status, 0);
  const ours = [SCAN, FIX].flatMap((file) => pinned(read(dir, file))).filter((ref) => ref.startsWith('ringosec/scan'));
  const shas = new Set(ours.map((ref) => ref.split('@')[1]));
  assert.equal(ours.length, 2);
  assert.equal(shas.size, 1, ours.join(' '));
  const action = spawnSync('git', ['show', `${[...shas][0]}:action.yml`], { encoding: 'utf8' });
  // A shallow CI checkout may not have the commit.
  if (action.status === 0) assert.match(action.stdout, /using: node24/);
});

// The project in web/, nothing at the top.
const sub = (folder, files = NPM) => Object.fromEntries(Object.entries(files).map(([f, body]) => [`${folder}/${f}`, body]));
const fixWith = (dir) => yaml(read(dir, FIX)).jobs.fix.with;

test('init --fix with a folder named writes its path, and the file at the top', () => {
  const dir = repo(sub('web'));
  const r = run('init', '--fix', join(dir, 'web'));
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(fixWith(dir), { path: 'web', 'dry-run': true });
  assert.ok(!existsSync(join(dir, 'web', FIX)));
  assert.doesNotMatch(r.stdout, /no test script/);
});

test('init --fix run from inside the folder does the same', () => {
  const dir = repo(sub('apps/web'));
  const r = spawnSync('node', [CLI, 'init', '--fix'], { cwd: join(dir, 'apps/web'), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(fixWith(dir), { path: 'apps/web', 'dry-run': true });
});

test('init --fix for a workspace member, or a folder that is no project, uses the top lockfile and no path', () => {
  // As npm writes it: the root lockfile lists each workspace by its folder.
  const root = { 'package.json': '{"workspaces":["pkg/*"],"scripts":{"test":"node --test"}}', 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{},"pkg/a":{}}}' };
  for (const [files, folder] of [[{ ...root, 'pkg/a/package.json': '{}' }, 'pkg/a'], [{ ...NPM, 'src/a.js': '' }, 'src']]) {
    const dir = repo(files);
    const r = run('init', '--fix', join(dir, folder));
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual(fixWith(dir), { 'dry-run': true });
    assert.doesNotMatch(r.stdout, /no test script/);
  }
});

test('init --fix quotes an odd folder name for YAML', () => {
  for (const folder of ['my app', "it's", 'say "hi"', 'a: b #c', '-x', '[1]', 'true']) {
    const dir = repo(sub(folder));
    const r = run('init', '--fix', join(dir, folder));
    assert.equal(r.status, 0, `${folder}: ${r.stdout}${r.stderr}`);
    assert.equal(fixWith(dir).path, folder);
  }
});

test('init --fix refuses a folder name the weekly workflow cannot take, and says why', () => {
  for (const [folder, why] of [['a\\b', /backslash/], ['a\nb', /control character/], ['web ', /space at/], ['${{ github.token }}', /\$\{\{/]]) {
    const dir = repo(sub(folder));
    const r = run('init', '--fix', join(dir, folder));
    assert.equal(r.status, 2, `${folder}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, why);
    assert.match(r.stdout, /No file was written/);
    assert.ok(!existsSync(join(dir, '.github')));
  }
});

test('init --fix with nothing named and no top lockfile names up to 3 tracked folders', () => {
  const dir = repo({ ...sub("a'; echo x"), ...sub('b'), ...sub('c'), ...sub('d'), ...sub('untracked'), ...sub('x/node_modules/y') });
  git(dir, 'add', "a'; echo x", 'b', 'c', 'd', 'x');
  const r = spawnSync('node', [CLI, 'init', '--fix'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stdout, /No file was written/);
  assert.ok(r.stdout.includes("  a'; echo x\n  b\n  c\n"), r.stdout);
  assert.doesNotMatch(r.stdout, /untracked|node_modules|^  d$/m);
  assert.ok(!existsSync(join(dir, '.github')));
  // The command shown works when pasted into a shell.
  const [, args] = r.stdout.match(/ringosec init --fix (.+)$/m);
  assert.equal(execFileSync('sh', ['-c', `printf %s ${args}`], { encoding: 'utf8' }), "a'; echo x");
});

test('init --fix never overwrites, and keeps a second run quiet', () => {
  const dir = repo({ ...NPM, [FIX]: 'name: mine\n' });
  const r = run('init', '--fix', dir);
  assert.equal(r.status, 2, r.stdout);
  assert.equal(read(dir, FIX), 'name: mine\n');
  assert.match(r.stdout, /^-name: mine$/m);
  const fresh = repo(NPM);
  run('init', '--fix', fresh);
  assert.match(run('init', '--fix', fresh).stdout, /already set up/);
});

test('init --fix off GitHub writes nothing and says why', () => {
  const dir = repo({}, 'git@gitlab.com:acme/app.git');
  const r = run('init', '--fix', dir);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /github\.com only/);
  assert.ok(!existsSync(join(dir, '.github')));
});

test('--fix belongs to init', () => {
  const r = run('scan', '--fix', repo());
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--fix/);
});

const OLD = 'a'.repeat(40);
const pinOf = (text) => text.match(/ringosec\/scan\S*@([0-9a-f]{40})/)[1];
const setUp = (args, change) => {
  const dir = repo(NPM);
  run('init', ...args, dir);
  const file = args.length ? FIX : SCAN;
  const text = read(dir, file);
  const mine = change(text, pinOf(text));
  writeFileSync(join(dir, file), mine);
  const r = run('init', ...args, dir);
  assert.equal(read(dir, file), mine, 'the file is never written');
  return { ...r, file, mine, pin: pinOf(text) };
};

test('init again on another Ringo commit names the one line to change, and no diff', () => {
  for (const args of [[], ['--fix']]) {
    const { status, stdout, file, mine, pin } = setUp(args, (text, now) => text.replace(now, OLD));
    const line = mine.split('\n').findIndex((l) => l.includes(OLD)) + 1;
    assert.equal(status, 2, stdout);
    assert.ok(stdout.startsWith(`${file}:${line} `), stdout);
    assert.ok(stdout.includes(OLD) && stdout.includes(pin), stdout);
    assert.doesNotMatch(stdout, /older|newer|outdated|^@@/m);
  }
});

const OWN = `      dry-run: false\n      path: './'\n      test-command: |\n        npm run build\n\n        npm run check\n`;
test('init --fix again leaves your own settings out of it', () => {
  const same = setUp(['--fix'], (text) => text.replace('      dry-run: true\n', OWN));
  assert.equal(same.status, 0, same.stdout);
  assert.match(same.stdout, /up to date/);
  const reworded = setUp(['--fix'], (text) => text.replace(/^# Written.*$/m, '# Worded by an older init'));
  assert.equal(reworded.status, 0, reworded.stdout);
  const gone = setUp(['--fix'], (text) => text.replace('    with:\n      dry-run: true\n', ''));
  assert.equal(gone.status, 0, gone.stdout);
  const old = setUp(['--fix'], (text, now) => text.replace('      dry-run: true\n', OWN).replace(now, `${OLD} # v0`));
  assert.equal(old.status, 2);
  assert.doesNotMatch(old.stdout, /dry-run|path:|test-command|npm run/);
});

test('init again shows any other difference after the line to change', () => {
  const r = setUp(['--fix'], (text, now) => text.replace('dry-run: true', 'dry-run: false').replace(now, OLD).replace('17 6 * * 1', '0 3 * * 2'));
  assert.equal(r.status, 2);
  assert.match(r.stdout, /^-.*0 3 \* \* 2/m);
  assert.match(r.stdout, /^\+.*17 6 \* \* 1/m);
  assert.doesNotMatch(r.stdout, /^[-+].*(dry-run: |uses:)/m);
  assert.ok(r.stdout.indexOf(OLD) < r.stdout.indexOf('@@'));
});
