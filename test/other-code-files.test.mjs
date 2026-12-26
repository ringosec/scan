// Vue, Svelte and Astro files are not read: a scan says how many there are and never calls such a repo clean.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const OK = 'export const a = 1;\n';
const VUE = '<script>\nimport { exec } from "node:child_process";\nexport const run = (req) => exec("ping " + req.query.host);\n</script>\n';

function inRepo(files, use) {
  const dir = mkdtempSync(join(tmpdir(), 'other-code-'));
  try {
    for (const [name, body] of Object.entries({ 'package.json': '{}', 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}', ...files })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    for (const args of [['init', '-q'], ['add', '-A', '-f']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const cli = (dir, ...args) => spawnSync('node', [resolve('src/cli.mjs'), 'scan', dir, ...args], { encoding: 'utf8', timeout: 60_000 });
const json = (dir) => JSON.parse(cli(dir, '--json').stdout).code;
function action(dir) {
  const { RINGOSEC_MODE, GITHUB_OUTPUT, ...rest } = process.env;
  const file = join(dir, 'summary.md');
  const log = execFileSync('node', [resolve('src/index.mjs')], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...rest, GITHUB_WORKSPACE: dir, INPUT_PATH: '.', 'INPUT_FAIL-ON': 'none', GITHUB_STEP_SUMMARY: file } });
  return { log, summary: existsSync(file) ? readFileSync(file, 'utf8') : '' };
}
const ONLY = 'only JavaScript and TypeScript files are read';

function says(dir, sentence) {
  const r = cli(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(sentence), r.stdout);
  assert.doesNotMatch(r.stdout, /clean|keep it that way/i);
  const { log, summary } = action(dir);
  assert.ok(log.includes(sentence), log);
  assert.ok(summary.includes(sentence), summary);
}

test('a repo with only .vue files says how many were not checked', () => inRepo({ 'src/A.vue': VUE, 'src/B.vue': VUE }, (dir) => {
  says(dir, `2 .vue files were not checked: ${ONLY}`);
  assert.deepEqual(json(dir).otherFiles, { '.vue': 2 });
}));

test('script files plus one .svelte file: the one is named, and the repo is not clean', () => inRepo({ 'a.js': OK, 'b.ts': OK, 'C.svelte': VUE }, (dir) => {
  says(dir, `1 .svelte file was not checked: ${ONLY}`);
  const code = json(dir);
  assert.equal(code.files, 2);
  assert.deepEqual(code.otherFiles, { '.svelte': 1 });
}));

test('each file type is counted on its own', () => inRepo({ 'a.js': OK, 'A.vue': VUE, 'B.astro': VUE, 'C.astro': VUE }, (dir) => {
  says(dir, `1 .vue file was not checked: ${ONLY}`);
  says(dir, `2 .astro files were not checked: ${ONLY}`);
}));

test('no such file, or only one under node_modules, prints nothing about it', () => {
  for (const files of [{ 'a.js': OK }, { 'a.js': OK, 'node_modules/x/A.vue': VUE }]) {
    inRepo(files, (dir) => {
      const r = cli(dir);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /^clean: /m);
      assert.ok(!r.stdout.includes(ONLY), r.stdout);
      assert.ok(!action(dir).log.includes(ONLY));
      assert.equal(json(dir).otherFiles, undefined);
    });
  }
});
