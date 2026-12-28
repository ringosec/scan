// `ringosec init --fix` reads the repo's own CI for what the weekly test job will lack. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const tmp = () => made[made.push(mkdtempSync(join(tmpdir(), 'init-ci-'))) - 1];

const PKG = { 'package.json': JSON.stringify({ scripts: { test: 'node --test', build: 'tsc' } }), 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }) };
function repo(ci, files = PKG) {
  const dir = tmp();
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:acme/app.git');
  for (const [name, body] of Object.entries({ ...files, ...(ci === undefined ? {} : { '.github/workflows/ci.yml': ci }) })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
function fix(dir) {
  const r = spawnSync('node', [CLI, 'init', '--fix', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return { out: r.stdout, file: readFileSync(join(dir, '.github/workflows/ringosec-fix.yml'), 'utf8') };
}
const ci = ({ services = false, steps = ['- run: npm ci', '- run: npm test'] } = {}) => `name: ci
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
${services ? `    services:
      postgres:
        image: postgres:16
    env:
      DATABASE_URL: postgres://localhost/SECRET_TEXT
` : ''}    steps:
      - uses: actions/checkout@v5
${steps.map((s) => `      ${s}`).join('\n')}
`;
const SERVICES = /Your CI runs the tests with `services:`\. The weekly test job has no database or secrets/;
const LINE = '\n  test-command: npm run build && npm test\n';
const BUILD = ['- run: npm ci', '- run: npm run build', '- run: npm test'];
const plain = () => fix(repo(undefined));

test('services: said before the next steps, the file does not change', () => {
  const { out, file } = fix(repo(ci({ services: true })));
  assert.match(out, SERVICES);
  assert.ok(out.search(SERVICES) < out.indexOf('Nothing was committed'));
  assert.ok(!out.includes(LINE) && !out.includes('SECRET_TEXT'), out);
  assert.equal(file, plain().file);
});

test('a build before the tests prints the line to add', () => {
  for (const steps of [
    BUILD,
    ['- name: all', '  run: |', '    npm ci', '    pnpm run build # first', '    pnpm test'],
    ['- run: yarn install && yarn build && yarn test'],
  ]) {
    const { out } = fix(repo(ci({ steps })));
    assert.ok(out.includes(LINE), out);
    assert.doesNotMatch(out, SERVICES);
  }
});

test('other preparation before the tests: one line, in the order CI runs it', () => {
  const scripts = { test: 'node --test', build: 'tsc', codegen: 'x', generate: 'x' };
  const files = { ...PKG, 'package.json': JSON.stringify({ scripts }) };
  for (const [steps, command] of [
    [['npx playwright install --with-deps'], 'npx playwright install --with-deps'],
    [['npx playwright install chromium'], 'npx playwright install'],
    [['npx playwright install firefox --with-deps'], 'npx playwright install --with-deps'],
    [['npx prisma generate'], 'npx prisma generate'],
    [['npm run codegen'], 'npm run codegen'],
    [['pnpm generate'], 'npm run generate'],
    [['npx prisma generate', 'npm run build', 'npx playwright install', 'npm run build'], 'npx prisma generate && npm run build && npx playwright install'],
  ]) {
    const { out } = fix(repo(ci({ steps: ['npm ci', ...steps, 'npm test'].map((s) => `- run: ${s}`) }), files));
    assert.ok(out.includes(`\n  test-command: ${command} && npm test\n`), `${steps}\n${out}`);
  }
  for (const steps of [
    ['npm test', 'npx prisma generate'],
    ['npx prisma generate --schema SECRET_TEXT', 'npm test'],
    ['npx playwright install $(id)', 'npm test'],
    ['npm run prepare-db', 'npm test'],
  ]) assert.ok(!fix(repo(ci({ steps: steps.map((s) => `- run: ${s}`) }), files)).out.includes('test-command: np'), steps[0]);
  // A script that package.json does not have.
  assert.ok(!fix(repo(ci({ steps: ['- run: npm run codegen', '- run: npm test'] }))).out.includes('test-command: np'));
});

const withScripts = (more) => ({ ...PKG, 'package.json': JSON.stringify({ scripts: { test: 'node --test', build: 'tsc', ...more } }) });

test('CI tests with another script: the line names it, only when there is one', () => {
  const files = withScripts({ 'test:unit': 'node --test unit', 'test-api': 'node --test api', 'test:watch': 'node --test --watch' });
  const out = (...steps) => fix(repo(ci({ steps: steps.map((s) => `- run: ${s}`) }), files)).out;
  assert.ok(out('npm run test:unit').includes('Your CI runs `npm run test:unit`, not `npm test`.'));
  assert.ok(out('npm run test:unit -- --coverage').includes('\n  test-command: npm run test:unit\n'));
  assert.ok(out('pnpm test-api').includes('\n  test-command: npm run test-api\n'));
  assert.ok(out('npx prisma generate', 'npm run build', 'npm run test:unit').includes('\n  test-command: npx prisma generate && npm run build && npm run test:unit\n'));
  for (const steps of [
    ['npm test', 'npm run test:unit'],
    ['npm run test:unit', 'npm run test-api'],
    ['npm run test:gone'],
    ['npm run test:unit$(id)'],
    ['npm run test:watch'],
  ]) assert.ok(!out(...steps).includes('test-command: np'), steps.join());
});

test('variables set for the tests are mentioned, without their names or values', () => {
  const ENV = /Your CI sets environment variables for the tests/;
  const job = (env, run) => `    runs-on: ubuntu-latest\n${env ? '    env:\n      SECRET_NAME: SECRET_TEXT\n' : ''}    steps:\n      - run: ${run}\n`;
  const out = (text) => fix(repo(text)).out;
  for (const text of [
    `jobs:\n  test:\n${job(true, 'npm test')}`,
    ci({ steps: ['- run: npm test', '  env:', '    SECRET_NAME: SECRET_TEXT'] }),
    ci({ steps: ['- name: t', '  env:', '    SECRET_NAME: SECRET_TEXT', '  run: npm test'] }),
  ]) {
    assert.match(out(text), ENV);
    assert.ok(!out(text).includes('SECRET_'));
  }
  for (const text of [
    `jobs:\n  lint:\n${job(true, 'npm run lint')}  test:\n${job(false, 'npm test')}`,
    ci({ steps: ['- run: npm run lint', '  env:', '    SECRET_NAME: x', '- run: npm test'] }),
  ]) assert.doesNotMatch(out(text), ENV);
});

test('both', () => {
  const { out } = fix(repo(ci({ services: true, steps: BUILD })));
  assert.match(out, SERVICES);
  assert.ok(out.includes(LINE), out);
});

test('a plain repo, or nothing to read simply, keeps the output byte for byte', () => {
  const today = plain().out;
  const outside = join(tmp(), 'ci.yml');
  writeFileSync(outside, ci({ services: true, steps: BUILD }));
  const linked = repo(undefined);
  mkdirSync(join(linked, '.github/workflows'), { recursive: true });
  symlinkSync(outside, join(linked, '.github/workflows/ci.yml'));
  const unreadable = repo(undefined);
  mkdirSync(join(unreadable, '.github/workflows/ci.yml'), { recursive: true });
  for (const dir of [
    repo(ci()),
    repo(ci({ steps: ['- run: npm test', '- run: npm run build'] })),
    repo(ci({ services: true, steps: ['- run: npm run lint'] })),
    repo('jobs: { test: { services: { db: {} }, steps: [ { run: npm test } ] } }\n'),
    repo(`${ci({ services: true, steps: BUILD })}        working-directory: web\n`),
    linked,
    unreadable,
  ]) assert.equal(fix(dir).out, today);
});

test('a script name with shell characters is not printed', () => {
  const scripts = { test: 'node --test', build: 'tsc', 'build;curl${IFS}x': 'x' };
  const { out } = fix(repo(ci({ steps: ['- run: npm run build;curl${IFS}x', '- run: npm run build$(id)', '- run: npm test'] }), { ...PKG, 'package.json': JSON.stringify({ scripts }) }));
  assert.equal(out, plain().out);
});

test('no build script in package.json, no line', () => {
  const files = { ...PKG, 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) };
  assert.ok(!fix(repo(ci({ steps: BUILD }), files)).out.includes('test-command: npm'));
});

test('system packages, docker compose and --legacy-peer-deps before the tests: said, and nothing of theirs is printed', () => {
  const APT = /Your CI installs system packages before the tests\./, COMPOSE = /Your CI starts `docker compose` before the tests\./, PEERS = /Add `legacy-peer-deps=true` to\n\.npmrc/;
  const npmrc = { ...PKG, '.npmrc': 'legacy-peer-deps=true\n' };
  for (const [steps, said, files] of [
    [['sudo apt-get update && sudo apt-get install -y zebra-lib', 'npm test'], [APT]],
    [['sudo apt-get -y install zebra-lib', 'npm test'], [APT]],
    [['docker compose -f zebra.yml up -d', 'npm test'], [COMPOSE]],
    [['docker-compose up -d zebra', 'npm test'], [COMPOSE]],
    [['npm ci --legacy-peer-deps', 'npm test'], [PEERS]],
    [['npm ci --legacy-peer-deps', 'npm test'], [], npmrc],
    [['sudo apt-get install -y zebra-lib', 'docker compose up -d', 'npm test'], [APT, COMPOSE]],
    [['npm test', 'sudo apt-get install -y zebra-lib', 'docker compose up -d'], []],
    [['sudo apt-get update', 'docker compose pull', 'make zebra', 'npm test'], []],
  ]) {
    const { out } = fix(repo(ci({ steps: steps.map((s) => `- run: ${s}`) }), files));
    for (const hint of [APT, COMPOSE, PEERS]) assert.equal(hint.test(out), said.includes(hint), `${steps}\n${out}`);
    assert.doesNotMatch(out, /zebra/);
  }
  const { out } = fix(repo(ci({ steps: ['- run: docker compose up -d', '- run: npm run build', '- run: npm test'] })));
  assert.ok(COMPOSE.test(out) && out.includes(LINE), out);
});

test('a container started with `docker run` before the tests: said, and nothing of theirs is printed', () => {
  const RUN = /Your CI starts a container with `docker run` before the tests\./;
  for (const [steps, said] of [
    [['- run: docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=zebra postgres:17', '- run: npm test'], true],
    [['- run: sudo docker run --name zebra --rm -dp 5432:5432 postgres:17', '- run: npm test'], true],
    [['- run: docker run --health-cmd "zebra ready" --detach postgres:17', '- run: npm test'], true],
    [['- run: |\n          docker run \\\n            --name zebra \\\n            -d postgres:17\n          npm test'], true],
    [['- run: docker run postgres:17 zebra', '- run: npm test'], false],
    [['- run: docker run --rm zebra -d', '- run: npm test'], false], // the -d is the program's own
    [['- run: npm test', '- run: docker run -d zebra'], false],
    [[`- run: docker run${' --name zebra'.repeat(40)} zebra`, '- run: npm test'], false], // read in one pass, not 2^40
  ]) {
    const { out, file } = fix(repo(ci({ steps })));
    assert.equal(RUN.test(out), said, `${steps}\n${out}`);
    assert.doesNotMatch(out, /zebra|postgres/);
    assert.equal(file, plain().file);
  }
});

test('a database started by a known action before the tests: said, any other action is not', () => {
  const ACTION = /Your CI starts a database with an action before the tests\. The weekly test job has no database or secrets/;
  for (const [steps, said] of [
    [['- uses: supercharge/mongodb-github-action@1.12.0', '- run: npm test'], true],
    [["- name: zebra\n        uses: 'Harmon758/postgresql-action@v1' # zebra", '- run: npm test'], true],
    [['- uses: elastic/elastic-github-actions/elasticsearch@master', '- run: npm test'], true],
    [['- uses: zebra/mongodb-github-action@v1', '- run: npm test'], false],
    [['- uses: supercharge/mongodb-github-action-zebra@v1', '- run: npm test'], false],
    [['- run: npm test', '- uses: ankane/setup-postgres@v1'], false],
  ]) {
    const { out } = fix(repo(ci({ steps })));
    assert.equal(ACTION.test(out), said, `${steps}\n${out}`);
    assert.doesNotMatch(out, /zebra|mongodb|Harmon758/);
  }
  const { out } = fix(repo(ci({ services: true, steps: ['- uses: ankane/setup-postgres@v1', '- run: npm test'] })));
  assert.ok(SERVICES.test(out) && !ACTION.test(out), out); // once is enough
});

test('a tracked file copied to .env before the tests: the line does the same', () => {
  const said = (command, name, tracked = true) => {
    const dir = repo(ci({ steps: [`- run: ${command}`, '- run: npm test'] }), { ...PKG, [name]: 'A=1\n' });
    if (tracked) execFileSync('git', ['add', '--', name], { cwd: dir });
    return fix(dir).out;
  };
  for (const command of ['cp .env.example .env', 'cp -n ./.env.example ./.env']) assert.ok(said(command, '.env.example').includes('\n  test-command: cp .env.example .env && npm test\n'), command);
  for (const [command, name, tracked] of [
    ['cp .env.example .env', '.env.example', false],
    ['cp a b', 'a'],
    ['cp .env.example web/.env', '.env.example'],
    ['cp "a;b" .env', 'a;b'],
  ]) assert.doesNotMatch(said(command, name, tracked), /test-command: |Your CI runs/, command);
});

test('tests that never run on plain Linux: said, and no system, image or label is printed', () => {
  const SYSTEM = /Your CI runs the tests on Windows or macOS only\./, IMAGE = /Your CI runs the tests inside a `container:`\./;
  const job = (name, on, extra = '', run = 'npm test') => `  ${name}:\n    runs-on: ${on}\n${extra}    steps:\n      - uses: actions/checkout@v5\n      - run: ${run}\n`;
  const file = (...jobs) => `name: ci\non: [push, pull_request]\njobs:\n${jobs.join('')}`;
  const image = '    container: zebra:1\n', long = '    container:\n      image: zebra:1\n';
  for (const [jobs, said] of [
    [[job('a', 'windows-latest')], SYSTEM],
    [[job('a', "'macos-15' # zebra"), job('b', 'windows-2025')], SYSTEM],
    [[job('a', 'ubuntu-latest', '', 'npm run lint'), job('b', 'macos-latest')], SYSTEM],
    [[job('a', 'ubuntu-latest', image)], IMAGE],
    [[job('a', 'ubuntu-latest', long), job('b', 'ubuntu-24.04', image)], IMAGE],
    [[job('a', 'ubuntu-latest'), job('b', 'windows-latest')]],
    [[job('a', 'ubuntu-latest', image), job('b', 'ubuntu-latest')]],
    [[job('a', 'ubuntu-latest', '    container: ${{ matrix.zebra }}\n')]],
    [[job('a', '${{ matrix.zebra }}')]],
    [[job('a', '[self-hosted, windows]')]],
    [[job('a', 'windows-zebra')]],
    [[job('a', 'windows-latest'), job('b', '${{ matrix.zebra }}')]],
    [[job('a', 'windows-latest'), job('b', 'ubuntu-latest', '', 'make zebra-test')]], // it may test there
    [[job('a', 'windows-latest'), job('b', 'ubuntu-latest', '', 'npx mocha')]],
    [[job('a', 'windows-latest'), job('b', 'ubuntu-latest', '', 'npm test\n        working-directory: zebra')]],
    [[job('a', 'windows-latest'), job('b', 'ubuntu-latest').replace('run: npm test', 'uses: ./zebra')]],
  ]) {
    const { out, file: written } = fix(repo(file(...jobs)));
    for (const hint of [SYSTEM, IMAGE]) assert.equal(hint.test(out), hint === said, `${file(...jobs)}\n${out}`);
    assert.doesNotMatch(out, /zebra|macos-|windows-/);
    assert.equal(written, plain().file);
  }
  // A workflow too large to read may be the one that tests on Linux.
  assert.doesNotMatch(fix(repo(file(job('a', 'windows-latest')), { ...PKG, '.github/workflows/big.yml': '#'.repeat(262145) })).out, SYSTEM);
});

test('an install with --force before the tests: said, unless .npmrc already covers it', () => {
  const FORCE = /Your CI installs with `--force`\./, PEERS = /Your CI installs with `--legacy-peer-deps`\./;
  const npmrc = (text) => ({ ...PKG, '.npmrc': text });
  for (const [steps, said, files] of [
    [['npm ci --force', 'npm test'], FORCE],
    [['npm ci -f', 'npm test'], FORCE],
    [['npm install --force', 'npm test'], FORCE],
    [['npm i --no-audit -f && npm test'], FORCE],
    [['npm ci --force', 'npm test'], FORCE, npmrc('force=false\n')],
    [['npm ci --force --legacy-peer-deps', 'npm test'], PEERS],
    [['npm ci --force', 'npm ci --legacy-peer-deps', 'npm test'], PEERS],
    [['npm ci --force', 'npm test'], null, npmrc('legacy-peer-deps=true\n')],
    [['npm ci --force', 'npm test'], null, npmrc('force = true\n')],
    [['npm test', 'npm ci --force'], null],
    [['npm ci -- --force', 'npm test'], null],
    [['npm ci', 'npm test'], null],
    [['npm ci --foreground-scripts', 'npm cache clean --force', 'npm test'], null],
  ]) {
    const { out } = fix(repo(ci({ steps: steps.map((s) => `- run: ${s}`) }), files));
    for (const hint of [FORCE, PEERS]) assert.equal(hint.test(out), hint === said, `${steps}\n${out}`);
    if (said === FORCE) assert.match(out, /If that fails with ERESOLVE, add\n`legacy-peer-deps=true` to \.npmrc/);
    assert.doesNotMatch(out, /force=true/);
  }
});

test('CI on one plain Node version and none named in the repo: said, with only the major', () => {
  const HINT = (major) => `Your CI tests on Node ${major}. Nothing in the repository names a version`;
  const setup = (version, key = 'node-version') => `- uses: actions/setup-node@v4\n        with:\n          ${key}: ${version}`;
  const run = (steps, files) => fix(repo(ci({ steps }), files)).out;
  const manifest = (more) => ({ ...PKG, 'package.json': JSON.stringify({ scripts: { test: 'node --test' }, ...more }) });
  for (const version of ['18', "'18'", '"18.x"', 'v18.19.1', '18 # old']) {
    const out = run([setup(version), '- run: npm test']);
    assert.ok(out.includes(HINT(18)) && out.includes('commit a .nvmrc file that contains 18.'), `${version}\n${out}`);
  }
  for (const version of ['${{ matrix.node }}', 'lts/*', 'node', 'latest', '>=18', '18 zebra', '[18, 20]', "'18"]) {
    const out = run([setup(version), '- run: npm test']);
    assert.doesNotMatch(out, /Your CI tests on Node|zebra/, version);
  }
  for (const files of [
    { ...PKG, '.nvmrc': '20\n' }, { ...PKG, '.node-version': '20\n' }, { ...PKG, '.tool-versions': 'nodejs 20.1.0\n' }, { ...PKG, 'mise.toml': '[tools]\nnode = "20"\n' },
    manifest({ engines: { node: '20' } }), manifest({ volta: { node: '20.1.0' } }),
  ]) assert.doesNotMatch(run([setup('18'), '- run: npm test'], files), /Your CI tests on Node/, Object.keys(files).join());
  for (const steps of [
    [setup('.nvmrc', 'node-version-file'), '- run: npm test'],
    ['- run: npm test', setup('18')],
    [setup('18'), setup('20'), '- run: npm test'],
    ['- run: npm test'],
  ]) assert.doesNotMatch(run(steps), /Your CI tests on Node/, steps.join());
  const both = run([setup('18'), '- run: npm run build', '- run: npm test']);
  assert.ok(both.includes(HINT(18)) && both.includes(LINE), both);
});

const PW = '\n  test-command: npx playwright install --with-deps && npm test\n';
const pw = (scripts) => ({ ...PKG, 'package.json': JSON.stringify({ scripts: { test: 'playwright test', ...scripts }, devDependencies: { '@playwright/test': '1' } }) });

test('the test script runs `playwright test` and no CI step installs browsers: the line adds them', () => {
  for (const ciText of [undefined, ci()]) {
    for (const script of ['playwright test', 'CI=1 npx playwright test --project=chromium']) {
      const { out } = fix(repo(ciText, pw({ test: script })));
      assert.ok(out.includes(PW), out);
    }
  }
  const { out } = fix(repo(ci({ steps: BUILD }), pw({ build: 'tsc' })));
  assert.ok(out.includes('\n  test-command: npm run build && npx playwright install --with-deps && npm test\n'), out);
  assert.equal(out.match(/test-command: np/g).length, 1, out);
  const other = fix(repo(ci({ steps: ['- run: npm run test:e2e'] }), pw({ test: 'node --test', 'test:e2e': 'playwright test' }))).out;
  assert.ok(other.includes('\n  test-command: npx playwright install --with-deps && npm run test:e2e\n'), other);
});

test('no Playwright line: the browsers are installed already, or Playwright is only a dependency', () => {
  for (const scripts of [
    { test: 'playwright install && playwright test' },
    { pretest: 'npx playwright install --with-deps chromium' },
    { postinstall: 'playwright install' },
    { test: 'node --test' },
    { test: 'node --test', 'test:e2e': 'playwright test' },
  ]) assert.doesNotMatch(fix(repo(undefined, pw(scripts))).out, /playwright install --with-deps && /, JSON.stringify(scripts));
  const { out } = fix(repo(ci({ steps: ['- run: npx playwright install chromium', '- run: npm test'] }), pw()));
  assert.ok(out.includes('\n  test-command: npx playwright install && npm test\n'), out);
});

test('engines that allow more than one major, and devEngines, do not name a version: the same decision as node/version.mjs', () => {
  const ci18 = ci({ steps: ["- uses: actions/setup-node@v4\n        with:\n          node-version: 18", '- run: npm test'] });
  const weekly = (dir) => {
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const r = spawnSync('node', [resolve('node/version.mjs')], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output } });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(output, 'utf8');
  };
  for (const [more, hint, files] of [
    [{ engines: { node: '>=18' } }, true],
    [{ engines: { node: '18 || 20' } }, true],
    [{ devEngines: { runtime: { name: 'node', version: '20' } } }, true],
    [{ engines: { node: '20' } }, false],
    [{ engines: { node: '^20.1.0' } }, false],
    [{ volta: { node: '20.1.0' } }, false],
    [{ engines: { node: '>=18' } }, false, { '.nvmrc': '20\n' }],
  ]) {
    const dir = repo(ci18, { ...PKG, 'package.json': JSON.stringify({ scripts: { test: 'node --test' }, ...more }), ...files });
    const label = JSON.stringify([more, files]);
    assert.equal(weekly(dir) === 'version=lts/*\n', hint, label);
    assert.equal(fix(dir).out.includes('Your CI tests on Node 18.'), hint, label);
  }
});

test('a workflow that also runs ringosec/scan is read like any other', () => {
  const { out } = fix(repo(ci({ services: true, steps: [...BUILD, '- uses: ringosec/scan@v1'] })));
  assert.ok(out.includes(LINE), out);
  assert.match(out, SERVICES);
});

test('variables written before a command: the command is read, and they are never printed', () => {
  const env = /Your CI sets environment variables for the tests/;
  for (const run of ['TZ=SECRET_TEXT npm test', 'A_NAME=1 B="SECRET_TEXT x" C=\'y z\' npm test', 'E2E=$SECRET_TEXT npm test']) {
    const { out } = fix(repo(ci({ steps: ['- run: npm ci', '- run: npm run build', `- run: ${run}`] })));
    assert.ok(out.includes(LINE), out);
    assert.match(out, env);
    assert.doesNotMatch(out, /SECRET_TEXT|A_NAME|TZ|E2E/);
  }
  // Not a test run, or a variable for something the weekly job does not need.
  assert.equal(fix(repo(ci({ steps: ['- run: A=$(x npm test )'] }))).out, plain().out);
  assert.doesNotMatch(fix(repo(ci({ steps: ['- run: X=1 npm ci', '- run: npm test'] }))).out, env);
});

test('`env:` at the top of the workflow counts for its tests, wherever it stands', () => {
  const env = /Your CI sets environment variables for the tests/;
  const block = 'env:\n  A_NAME: SECRET_TEXT\n';
  for (const text of [ci().replace('jobs:', `${block}jobs:`), ci() + block]) {
    const { out } = fix(repo(text));
    assert.match(out, env);
    assert.doesNotMatch(out, /SECRET_TEXT|A_NAME/);
  }
  assert.doesNotMatch(fix(repo(ci())).out, env);
});

test('working-directory drops only the job that has it, or all of them from the top `defaults`', () => {
  const both = ci({ steps: BUILD });
  const web = (job) => `${both}  web:\n    runs-on: ubuntu-latest\n${job}`;
  const inStep = web('    services:\n      db:\n        image: x\n    steps:\n      - run: npm test\n        working-directory: web\n');
  const inDefaults = web('    services:\n      db:\n        image: x\n    defaults:\n      run:\n        working-directory: web\n    steps:\n      - run: npm test\n');
  const said = web('    steps:\n      - run: |\n          echo working-directory\n');
  for (const text of [inStep, inDefaults, said, both.replace('jobs:', 'defaults:\n  run:\n    shell: bash\njobs:')]) {
    const { out } = fix(repo(text));
    assert.ok(out.includes(LINE), out);
    assert.doesNotMatch(out, SERVICES);
  }
  const top = 'defaults:\n  run:\n    working-directory: web\n';
  for (const text of [
    both.replace('jobs:', `${top}jobs:`),
    both + top,
    `${both}defaults: { run: { working-directory: web } }\n`,
    // An alias can bring the folder in from anywhere, so nothing is said.
    both.replace('    steps:', '    defaults: *web\n    steps:').replace('jobs:', 'x-web: &web\n  run:\n    working-directory: web\njobs:'),
  ]) assert.equal(fix(repo(text)).out, plain().out, text);
});

test('a build written another common way gives the same line', () => {
  const same = [
    '- run: npm run build --if-present', '- run: npm -s run build', '- run: npm run --silent build', '- run: npm run-script build',
    "- run: 'npm run build'", '- run: "npm run build"  # SECRET_TEXT', '- run: >-\n          npm run\n          build',
  ];
  for (const build of same) {
    const { out } = fix(repo(ci({ steps: ['- run: npm ci', build, '- run: npm test'] })));
    assert.ok(out.includes(LINE), `${build}\n${out}`);
    assert.doesNotMatch(out, /SECRET_TEXT|if-present|silent/);
  }
  for (const steps of [['- run: "npm ci && npm run build && npm test"'], ['- run: >', '    npm run build', '    && npm test']]) {
    const { out } = fix(repo(ci({ steps })));
    assert.ok(out.includes(LINE), out);
  }
});

test('a test run written another common way counts as one', () => {
  for (const run of ['npx vitest run', 'npx vitest run --coverage SECRET_TEXT', 'npx jest', 'npx jest --ci', 'xvfb-run -a npm test', 'npm -s test', "'npm test'", '>\n          npm test\n          --silent']) {
    const { out } = fix(repo(ci({ steps: ['- run: npm run build', `- run: ${run}`] })));
    assert.ok(out.includes(LINE), `${run}\n${out}`);
    assert.doesNotMatch(out, /SECRET_TEXT|vitest|jest|xvfb/);
  }
});

test('close to those, but something else: nothing is said', () => {
  const quiet = [
    ['npm run build --workspace=a', 'npm test'], ['npm --prefix SECRET_TEXT run build', 'npm test'], ['npm run build -- --if-present', 'npm test'],
    ['npm run build', 'npx vitest'], ['npm run build', 'npx jest --clearCache'], ['npm run build', 'npx jest-SECRET_TEXT'],
    // One folded command, not two; and a line further in, which YAML keeps apart.
    ['>-\n          npm run build\n          npm test', 'echo done'], ['>-\n          npm run\n            build', 'npm test'],
    ['"npm run build\\n"', 'npm test'],
  ];
  for (const steps of quiet) assert.equal(fix(repo(ci({ steps: steps.map((s) => `- run: ${s}`) }))).out, plain().out, steps.join(' | '));
});

// No test script at the top: the line comes from what CI runs, in our own words.
const members = (scripts = {}, core = { test: 'node --test' }) => ({
  'package.json': JSON.stringify({ workspaces: ['packages/*'], scripts }),
  'packages/core/package.json': JSON.stringify({ name: '@acme/core', scripts: core }),
  'packages/docs/package.json': JSON.stringify({ name: 'docs' }),
});
const LOCK = { 'package-lock.json': PKG['package-lock.json'] };
const example = (command) => ` For example:\n\n  test-command: ${command}\n\n`;

test('without a test script, the one test command CI runs is suggested', () => {
  for (const [run, want, files = members()] of [
    ['npm test --workspaces --if-present', 'npm test --workspaces --if-present'],
    ['npm run test -ws --silent', 'npm test --workspaces'],
    ['npm test -w packages/core', 'npm test -w packages/core'],
    ['npm test --workspace=@acme/core', 'npm test -w packages/core'],
    ['npx vitest run', 'npx vitest run'],
    ['npx jest', 'npx jest', { 'package.json': '{}' }],
    ['npm run build && npx jest', 'npm run build && npx jest', members({ build: 'tsc' })],
  ]) {
    const { out, file } = fix(repo(ci({ steps: ['- run: npm ci', `- run: ${run}`] }), { ...LOCK, ...files }));
    assert.ok(out.includes(example(want)), `${run}\n${out}`);
    assert.ok(!file.includes(want), run);
  }
});

test('a CI test command that cannot be told apart or rebuilt is not suggested', () => {
  for (const [runs, files = members()] of [
    [['npm test -w packages/core', 'npx jest']],
    [['npx jest', 'npm run test:e2e']],
    [['npm test -w packages/SECRET_TEXT']],
    [['npm test -w packages/docs']],
    [['npm test -w packages/core -w packages/docs']],
    [['npx jest --config SECRET_TEXT']],
    [['npm run coverage'], members({ coverage: 'c8 node --test' })],
    [['npm test --workspaces --if-present'], members({}, { test: 'echo none' })],
    [['npm test --workspaces'], { 'package.json': '{}' }],
  ]) {
    const { out } = fix(repo(ci({ steps: runs.map((r) => `- run: ${r}`) }), { ...LOCK, ...files }));
    assert.ok(out.includes('has no test script') && !out.includes('For example:\n') && !out.includes('SECRET_TEXT'), `${runs}\n${out}`);
  }
});

test('no test script at the top, but in a workspace: the command for all workspaces is suggested', () => {
  const lock = { 'package-lock.json': PKG['package-lock.json'] };
  const ws = (tests, scripts = {}) => Object.fromEntries([
    ['package.json', JSON.stringify({ workspaces: ['packages/*'], scripts })],
    ...tests.map((t, i) => [`packages/secret-${i}/package.json`, JSON.stringify({ name: `secret-${i}`, ...(t && { scripts: { test: t } }) })]),
  ]);
  const says = (tests, { ci, scripts } = {}) => fix(repo(ci, { ...lock, ...ws(tests, scripts) }));
  const LINE = '  test-command: npm test --workspaces --if-present\n';
  const build = 'on: pull_request\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run build\n';

  for (const r of [says(['node --test']), says(['vitest run', undefined]), says(['node --test'], { ci: build })]) {
    assert.match(r.out, /has no test script, but its workspaces do/);
    assert.ok(r.out.includes(LINE), r.out);
    assert.doesNotMatch(r.out, /secret-\d|node --test|vitest/);
    assert.doesNotMatch(r.file, /--workspaces/, 'only suggested');
  }
  const none = [
    says([undefined]), // none with tests
    says(['node --test --watch']), // only watch mode
    says(['node --test', 'node --test --watch']), // would never end
    says(['node --test', 'echo "Error: no test specified" && exit 1']), // would fail
    says(['node --test'], { ci: build.replace('npm run build', 'npx turbo run test') }), // CI tests in a way we do not know
    says(['node --test'], { ci: build.replace('npm run build', 'npx vitest run --project a') }),
  ];
  for (const r of none) {
    assert.match(r.out, /This repository has no test script/);
    assert.doesNotMatch(r.out, /--workspaces/);
  }
  assert.match(says(['node --test'], { scripts: { 'test:unit': 'node --test' } }).out, /test-command: npm run test:unit\n/);
});

test('a local composite action before the tests: its steps count as steps of the job', () => {
  const USES = './.github/actions/setup', FILE = '.github/actions/setup/action.yml';
  const action = (steps, using = 'composite') => `name: zebra\ninputs:\n  zebra:\n    default: '1'\nruns:\n  using: ${using}\n  steps:\n${steps.map((s) => `    - run: ${s}\n      shell: bash\n`).join('')}`;
  const BUILD = action(['npm ci', 'npm run build']);
  const run = (files, uses = USES) => fix(repo(ci({ steps: [`- uses: ${uses}`, '- run: npm test'] }), { ...PKG, ...files }));
  const none = plain().file;
  for (const [files, uses] of [
    [{ [FILE]: BUILD }],
    [{ [FILE]: BUILD }, `'${USES}/' # zebra`],
    [{ '.github/actions/setup/action.yaml': action(['npm ci', 'npm run build'], '"composite" # zebra') }],
  ]) {
    const { out, file } = run(files, uses);
    assert.ok(out.includes(LINE), out);
    assert.equal(file, none); // a hint, never written into the file
    assert.doesNotMatch(out + file, /zebra/);
  }
  assert.match(run({ [FILE]: action(['npm ci --legacy-peer-deps']) }).out, /Add `legacy-peer-deps=true` to\n\.npmrc/);
  // The tests themselves can be in the action, after its other steps.
  assert.ok(fix(repo(ci({ steps: [`- uses: ${USES}`] }), { ...PKG, [FILE]: action(['npm run build', 'npm test']) })).out.includes(LINE));
  for (const [files, uses] of [
    [{ [FILE]: action(['npm run build'], 'node24') }],
    [{ [FILE]: BUILD }, 'acme/zebra/.github/actions/setup@v1'],
    [{ [FILE]: BUILD }, './.github/actions/zebra'],
    [{ [FILE]: `runs:\n  using: composite\n  steps:\n    - uses: ./.github/actions/inner\n`, '.github/actions/inner/action.yml': BUILD }], // one level only
  ]) assert.ok(!run(files, uses).out.includes(LINE));

  // Outside the repository, by path or through a link.
  const outside = tmp();
  writeFileSync(join(outside, 'action.yml'), BUILD);
  const dir = repo(ci({ steps: [`- uses: ./../${basename(outside)}`, '- uses: ./linked', '- run: npm test'] }));
  symlinkSync(outside, join(dir, 'linked'));
  assert.ok(!fix(dir).out.includes(LINE));
});

test('a server started before the tests: said, and nothing of theirs is printed', () => {
  const SERVER = /Your CI starts a server before the tests\. The weekly test job does not\./, ALONE = /The line below is not enough on its own\./;
  const scripts = (test) => ({ ...PKG, 'package.json': JSON.stringify({ scripts: { test, build: 'tsc', start: 'node zebra.js' } }) });
  const WAIT = '- run: npx wait-on http://localhost:3000/zebra', TEST = '- run: npm test';
  for (const [steps, said, files] of [
    [['- run: npm start &', WAIT, TEST], true],
    [['- run: |\n          npm start &\n          npx wait-on http://localhost:3000/zebra\n          npm test'], true],
    [['- run: npm start > zebra.log 2>&1 &', TEST], true],
    [['- run: npm run zebra:dev &', TEST], true],
    [['- run: PORT=3000 node ./zebra/server.js &', TEST], true],
    [['- run: npm start & npx wait-on http://localhost:3000/zebra', TEST], true],
    [['- run: npm run build && npm test'], false],
    [['- run: npm start && echo zebra', TEST], false],
    [['- run: npm run build &', TEST], false],
    [['- run: echo "zebra uses wait-on now"', TEST], false],
    [[TEST, '- run: npm start &', WAIT], false],
    [['- run: npm start &', WAIT, TEST], false, scripts('start-server-and-test start http://localhost:3000 zebra')],
    [['- run: npm start &', TEST], true, { ...scripts('playwright test'), 'playwright.config.ts': 'export default {}' }],
    [['- run: npm start &', TEST], false, { ...scripts('playwright test'), 'playwright.config.ts': "export default { webServer: { command: 'zebra' } }" }],
  ]) {
    const { out, file } = fix(repo(ci({ steps }), files));
    assert.equal(SERVER.test(out), said, `${steps}\n${out}`);
    assert.doesNotMatch(out, /zebra|3000/);
    assert.equal(file, plain().file);
  }
  const build = fix(repo(ci({ steps: ['- run: npm run build', '- run: npm start &', TEST] }))).out;
  assert.ok(SERVER.test(build) && ALONE.test(build) && build.includes(LINE), build);
  assert.doesNotMatch(fix(repo(ci({ steps: ['- run: npm start &', TEST] }))).out, ALONE);
  // A server in another job is not there for the tests. Waiting for a container is not a server of the project's own.
  assert.doesNotMatch(fix(repo(`${ci()}  zebra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm start &\n      ${WAIT}\n`)).out, SERVER);
  assert.doesNotMatch(fix(repo(ci({ steps: ['- run: docker compose up -d', WAIT, TEST] }))).out, SERVER);
});

test('a Puppeteer browser that CI installs before the tests goes into the suggested command', () => {
  const line = (step) => fix(repo(ci({ steps: [`- run: ${step}`, '- run: npm test'] }))).out;
  for (const step of ['npx puppeteer browsers install', 'npx puppeteer browsers install chrome', 'npx puppeteer browsers install chrome-headless-shell', 'npx puppeteer browsers install firefox'])
    assert.ok(line(step).includes(`\n  test-command: ${step} && npm test\n`), step);
  for (const step of ['npx puppeteer browsers install zebra', 'npx puppeteer browsers install chrome@117', 'npx puppeteer browsers install chrome --path zebra', 'npx puppeteer browsers list'])
    assert.doesNotMatch(line(step), /test-command: npx|puppeteer|zebra/, step);
  assert.doesNotMatch(fix(repo(`${ci()}  zebra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx puppeteer browsers install chrome\n`)).out, /puppeteer/);
});

test('a tool that CI installs globally before the tests is said once, without its name', () => {
  const GLOBAL = /Your CI installs a tool globally before the tests\./g;
  const said = (...steps) => fix(repo(ci({ steps: [...steps.map((s) => `- run: ${s}`), '- run: npm test'] }))).out;
  for (const step of ['npm install -g zebra typescript', 'npm i -g @zebra/cli@2', 'npm install zebra --global', 'npm -g install zebra', 'sudo npm install -g npm@11 zebra', "npm i -g 'zebra@^2'"]) {
    const out = said(step, 'npm i -g zebra-two');
    assert.equal(out.match(GLOBAL)?.length, 1, step);
    assert.equal(said(step).match(GLOBAL)?.length, 1, step);
    assert.doesNotMatch(out, /zebra/);
  }
  for (const step of ['npm install -g npm@11', 'npm install -g npm', "npm i -g 'npm@^11'", 'npm install -g npm@11; echo done', 'npm install -g npm@11 --registry https://registry.npmjs.org', 'npm install -g .', 'npm install zebra', 'npm ci'])
    assert.doesNotMatch(said(step), GLOBAL, step);
  assert.doesNotMatch(fix(repo(`${ci()}  zebra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm install -g zebra\n`)).out, GLOBAL);
});

test('a git name that CI sets, and Python packages it installs, before the tests are each said once, without their names', () => {
  const said = (...steps) => fix(repo(ci({ steps: [...steps.map((s) => `- run: ${s}`), '- run: npm test'] }))).out;
  const GIT = /Your CI sets a git name or email before the tests\./g;
  const PYTHON = /Your CI installs Python packages before the tests\./g;
  for (const [hint, steps] of [
    [GIT, ['git config --global user.name zebra', 'git config --global user.email "zebra@example.com"', "git config --global --replace-all user.name 'Zebra Bot'", 'git config set --global user.name zebra']],
    [PYTHON, ['pip install -r zebra.txt', 'pip3 install zebra', 'python -m pip install zebra==1.2', 'python3 -m pip install --user zebra', 'sudo pip install zebra', 'pip install --upgrade pip zebra']],
  ]) {
    for (const step of steps) {
      const out = said(step, steps[0]);
      assert.equal(out.match(hint)?.length, 1, step);
      assert.equal(said(step).match(hint)?.length, 1, step);
      assert.doesNotMatch(out, /zebra/i);
    }
    assert.doesNotMatch(fix(repo(`${ci()}  zebra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${steps[0]}\n`)).out, hint);
  }
  for (const step of ['git config --global core.autocrlf false', 'git config --global user.signingkey zebra', 'git config --global user.name', 'git config --global --unset user.name', 'pip install --upgrade pip', 'python -m pip install -U pip==24.0', 'pip install pip --upgrade', 'pip --version', 'python zebra.py', 'npm ci']) {
    assert.doesNotMatch(said(step), GIT, step);
    assert.doesNotMatch(said(step), PYTHON, step);
  }
});

test('a tool only CI installs, and the test script starts with it: said', () => {
  const NEEDS = (tool) => `The test script starts with ${tool}, which your CI installs. The weekly test job does not have it:`;
  const pkg = (test, more = {}) => ({ ...PKG, 'package.json': JSON.stringify({ scripts: { test }, ...more }) });
  const BUN = '- uses: oven-sh/setup-bun@v2', TEST = '- run: npm test';
  for (const [steps, files, tool] of [
    [[BUN, TEST], pkg('bun test'), 'bun'],
    [[BUN, '- run: bun test'], pkg('bun test'), 'bun'],
    [[BUN, '- run: bun run test'], pkg('NODE_ENV=zebra bunx zebra'), 'bun'],
    [['- uses: denoland/setup-deno@v2', '- run: deno task test'], pkg('deno test -A'), 'deno'],
    [['- uses: pnpm/action-setup@v4', TEST], pkg('pnpm run zebra'), 'pnpm'],
    [[BUN, TEST], pkg('node --test')],
    [[BUN, TEST], pkg('bunyan zebra')],
    [[TEST], pkg('bun test')],
    [[TEST, BUN], pkg('bun test')],
    [['- uses: denoland/setup-deno@v2', TEST], pkg('bun test')],
    [['- uses: zebra/setup-bun@v2', TEST], pkg('bun test')],
    [[BUN, TEST], pkg('bun test', { devDependencies: { bun: '^1.0.0' } })], // npm ci installs it
  ]) {
    const { out, file } = fix(repo(ci({ steps }), files));
    if (tool) assert.ok(out.includes(NEEDS(tool)), `${steps}\n${out}`);
    else assert.doesNotMatch(out, /The test script starts with/, `${steps}\n${out}`);
    assert.doesNotMatch(out, /zebra/);
    assert.equal(file, plain().file);
  }
});
