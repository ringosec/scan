// `ringosec init --fix` when the workflow file is there already, but for another folder. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const FIX = '.github/workflows/ringosec-fix.yml';
const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

// A repo with a project in each folder ('.' is the top), set up for the first one.
function setUp(first, ...others) {
  const dir = mkdtempSync(join(tmpdir(), 'second-'));
  made.push(dir);
  for (const folder of [first, ...others]) {
    mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, folder, 'package.json'), '{"name":"x","scripts":{"test":"node --test"}}\n');
    writeFileSync(join(dir, folder, 'package-lock.json'), '{"name":"x","lockfileVersion":3,"packages":{"":{"name":"x"}}}\n');
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  const init = (folder) => spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix', join(dir, folder)], { encoding: 'utf8' });
  const r = init(first);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const file = join(dir, FIX);
  const edit = (from, to) => {
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes(from), from);
    writeFileSync(file, text.replace(from, () => to));
  };
  const again = (folder) => {
    const before = readFileSync(file, 'utf8');
    const { status, stdout } = init(folder);
    assert.equal(readFileSync(file, 'utf8'), before, 'the file is never written');
    return { status, stdout };
  };
  return { again, edit };
}
const notCovered = ({ status, stdout }, has, asked) => {
  assert.equal(status, 2, stdout);
  assert.ok(stdout.includes(`covers ${has}`) && stdout.includes(`not cover ${asked}`), stdout);
  assert.doesNotMatch(stdout, /up to date|already set up|^@@/m);
};
const fine = ({ status, stdout }) => {
  assert.equal(status, 0, stdout);
  assert.match(stdout, /up to date|already set up/);
};

test('set up for web, then asked for api: names both, exit 2', () => {
  const { again } = setUp('web', 'api', '.');
  notCovered(again('api'), '"web"', '"api"');
  notCovered(again('.'), '"web"', 'the top folder');
  fine(again('web'));
});

test('set up for the top, then asked for api', () => {
  const { again } = setUp('.', 'api');
  notCovered(again('api'), 'the top folder', '"api"');
  fine(again('.'));
});

test('web, ./web and web/ are one folder, however it is quoted', () => {
  for (const value of ['./web', 'web/', '"web"', "'./web/' # ours"]) {
    const { again, edit } = setUp('web', 'api');
    edit("path: 'web'", `path: ${value}`);
    fine(again('web'));
    notCovered(again('api'), '"web"', '"api"');
  }
});

test('a path that cannot be read for sure does not count as covered', () => {
  for (const value of ['${{ vars.DIR }}', "'${{ vars.DIR }}'", '>-\n        web', '*dir', '"we\\x62"']) {
    const { again, edit } = setUp('web');
    edit("path: 'web'", `path: ${value}`);
    notCovered(again('web'), 'a folder', '"web"');
  }
  const { again, edit } = setUp('web');
  edit("    with:\n      path: 'web'\n      dry-run: true\n", '    with: { path: web, dry-run: true }\n');
  notCovered(again('web'), 'a folder', '"web"');
});

test('a second job of your own counts, and so does any indent', () => {
  const { again, edit } = setUp('web', 'api', 'docs');
  edit('jobs:\n', "jobs:\n  api:\n    with:\n      path: api\n    uses: ringosec/scan/.github/workflows/fix.yml@v1\n");
  assert.doesNotMatch(again('api').stdout, /not cover/);
  notCovered(again('docs'), '"api" and "web"', '"docs"');
});

test("your own test-command alone is still up to date", () => {
  const { again, edit } = setUp('web');
  edit('dry-run: true\n', 'dry-run: false\n      test-command: npm run check\n');
  fine(again('web'));
});
