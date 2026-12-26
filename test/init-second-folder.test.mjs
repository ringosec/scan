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
    const now = readFileSync(file, 'utf8');
    assert.ok(now.startsWith(before), 'what was there stays as it was');
    return { status, stdout, more: now.slice(before.length) };
  };
  return { again, edit };
}
// The folder got a job of its own, after the others.
const added = ({ status, stdout, more }, path) => {
  assert.equal(status, 0, stdout);
  assert.match(more, /^ {2}fix-[a-z0-9-]+:\n/);
  assert.equal(more.match(/^ {4}uses: /gm)?.length, 1, more);
  assert.equal(more.match(/^ {6}path: '(.*)'$/m)?.[1], path, more);
  assert.ok(stdout.includes('Added a job') && stdout.includes(more), stdout);
};
// Whether the folder is covered cannot be read, so say so and write nothing.
const unsure = ({ status, stdout, more }, asked) => {
  assert.equal(status, 2, stdout);
  assert.equal(more, '');
  assert.ok(stdout.includes('nothing was written') && stdout.includes(`no job for ${asked}`), stdout);
  assert.doesNotMatch(stdout, /up to date|already set up/);
};
const fine = ({ status, stdout, more }) => {
  assert.equal(status, 0, stdout);
  assert.equal(more, '');
  assert.match(stdout, /up to date|already set up/);
};

test('set up for web, then asked for api and the top: a job for each', () => {
  const { again } = setUp('web', 'api', '.');
  added(again('api'), 'api');
  added(again('.'), undefined);
  for (const folder of ['web', 'api', '.']) fine(again(folder));
});

test('set up for the top, then asked for api', () => {
  const { again } = setUp('.', 'api');
  added(again('api'), 'api');
  fine(again('api'));
  fine(again('.'));
});

test('web, ./web and web/ are one folder, however it is quoted', () => {
  for (const value of ['./web', 'web/', '"web"', "'./web/' # ours"]) {
    const { again, edit } = setUp('web', 'api');
    edit("path: 'web'", `path: ${value}`);
    fine(again('web'));
    added(again('api'), 'api');
  }
});

test('a path that cannot be read for sure does not count as covered', () => {
  for (const value of ['${{ vars.DIR }}', "'${{ vars.DIR }}'", '>-\n        web', '*dir', '"we\\x62"', '010', 'null']) {
    const { again, edit } = setUp('web');
    edit("path: 'web'", `path: ${value}`);
    unsure(again('web'), '"web"');
  }
  const { again, edit } = setUp('web');
  edit("    with:\n      path: 'web'\n      dry-run: true\n", '    with: { path: web, dry-run: true }\n');
  unsure(again('web'), '"web"');
});

test('a job of your own counts', () => {
  const { again, edit } = setUp('web', 'api', 'docs');
  edit('jobs:\n', "jobs:\n  api:\n    with:\n      path: api\n    uses: ringosec/scan/.github/workflows/fix.yml@v1\n");
  assert.equal(again('api').more, '');
  added(again('docs'), 'docs');
  const quoted = setUp('web');
  quoted.edit("path: 'web'", '"path": web');
  unsure(quoted.again('web'), '"web"');
});

test("your own test-command alone is still up to date", () => {
  const { again, edit } = setUp('web');
  edit('dry-run: true\n', 'dry-run: false\n      test-command: npm run check\n');
  fine(again('web'));
});
