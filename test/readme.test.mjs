// The README is one page: it names the weekly fix setup and keeps the warnings; the reference is in docs/.
// Every fix.yml pin matches what `init --fix` writes, and every relative link lands.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BRANCH } from '../src/fix/open.mjs';

const readme = readFileSync('README.md', 'utf8');
const weekly = existsSync('docs/weekly-fix.md') ? readFileSync('docs/weekly-fix.md', 'utf8') : '';

test('`init --fix` comes before the first "## " heading', () => {
  assert.match(readme.split(/^## /m)[0], /ringosec init --fix/);
});

test('every fix.yml commit pinned in the README is the one init writes', () => {
  const ringo = readFileSync('src/init.mjs', 'utf8').match(/^const RINGO = '([0-9a-f]{40})';$/m)?.[1];
  const pins = [...(readme + weekly).matchAll(/fix\.yml@([^\s`)]+)/g)].map((m) => m[1]);
  assert.ok(ringo && pins.length, 'no RINGO in src/init.mjs, or no fix.yml pin in the README or docs/weekly-fix.md');
  for (const pin of pins) assert.equal(pin, ringo);
});

test('the workflow to copy in docs/weekly-fix.md is the one `init --fix` writes, and the docs say it starts as a dry run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-doc-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'package.json'), '{"scripts":{"test":"node --test"}}');
    writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
    execFileSync(process.execPath, [resolve('src/cli.mjs'), 'init', '--fix', dir], { encoding: 'utf8' });
    const section = weekly.split(/^## /m).find((s) => s.startsWith('Weekly fix PR'));
    assert.equal(section.match(/^```yaml\n([\s\S]*?)^```$/m)?.[1], readFileSync(join(dir, '.github/workflows/ringosec-fix.yml'), 'utf8'));
    assert.match(section.replace(/\s+/g, ' '), /starts as a dry run[^.]*\..*`dry-run` to `false`/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the weekly fix section says GitHub can stop it in a quiet public repository', () => {
  const section = weekly.split(/^## /m).find((s) => s.startsWith('Weekly fix PR'));
  assert.match(section, /public repository[^.]*60 days[\s\S]*Actions tab[\s\S]*https:\/\/docs\.github\.com\//);
});

// 5b40b5d lacks these; when the pin moves, the sentences must go.
const NOT_YET = /commit pinned above does not do that yet/;
const pinNotes = (text) => {
  const bullets = text.split(/^- /m).map((b) => b.replace(/\s+/g, ' '));
  if (!text.includes('fix.yml@5b40b5de7db7d4a64437c12a99470bd6e461a5fa')) {
    return bullets.filter((b) => NOT_YET.test(b)).map((b) => `the pin moved, but this still says "not yet": ${b}`);
  }
  return ['An upgrade that brings in a package', 'Every line of `test-command`', 'Your tests run on the Node version']
    .filter((start) => !bullets.some((b) => b.startsWith(start) && NOT_YET.test(b)))
    .map((start) => `no "not yet" on: ${start}`);
};

test('docs/weekly-fix.md says which checks the pinned commit does not do yet, and only while it is pinned', () => {
  assert.deepEqual(pinNotes(weekly), []);
  assert.ok(pinNotes(weekly.replace(/(fix\.yml@)[0-9a-f]{40}/g, `$1${'0'.repeat(40)}`)).length >= 3);
});

test('"Turn it off" names the file `init --fix` writes and the branch the PR comes from', () => {
  const section = weekly.split(/^##+ /m).find((s) => s.startsWith('Turn it off'));
  assert.ok(section, 'no "Turn it off" section in docs/weekly-fix.md');
  const file = readFileSync('src/init.mjs', 'utf8').match(/^const FIX = \{\n  file: '([^']+)',$/m)?.[1];
  assert.ok(file, 'no FIX.file in src/init.mjs');
  assert.ok(section.includes(`\`${file}\``), `the section does not name ${file}`);
  assert.ok(section.includes(`\`${BRANCH}\``), `the section does not name ${BRANCH}`);
});

test('README.md is at most 120 lines', () => {
  const lines = readme.trimEnd().split('\n').length;
  assert.ok(lines <= 120, `README.md has ${lines} lines`);
});

test('the warnings are in README.md itself: a hostile package, and what is sent where', () => {
  const text = readme.replace(/\s+/g, ' ');
  assert.ok(text.includes('a hostile package can fake a pass, and can read and send out your source during that job.'));
  assert.ok(text.includes('Package names and versions go to `api.osv.dev` and the npm registry.'));
});

// Headings as GitHub turns them into anchors; code blocks hold no headings or links.
const prose = (file) => readFileSync(file, 'utf8').replace(/^```[\s\S]*?^```$/gm, '');
const anchors = (file) => [...prose(file).matchAll(/^#{1,6} (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^\w\- ]/g, '').replaceAll(' ', '-'));

test('every relative link and heading link in README.md and docs/ exists', () => {
  const docs = existsSync('docs') ? readdirSync('docs').filter((f) => f.endsWith('.md')).map((f) => join('docs', f)) : [];
  assert.ok(docs.includes(join('docs', 'weekly-fix.md')) && docs.includes(join('docs', 'commands.md')), `docs/ holds: ${docs}`);
  for (const file of ['README.md', ...docs]) {
    for (const [, link] of prose(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(link)) continue;
      const [path, anchor] = link.split('#');
      const target = path ? join(dirname(file), path) : file;
      assert.ok(existsSync(target), `${file}: ${link} has no file`);
      if (anchor) assert.ok(anchors(target).includes(anchor), `${file}: ${link} has no heading`);
    }
  }
});

test('the headings that links already point to are still in README.md', () => {
  const have = anchors('README.md');
  for (const old of ['inputs', 'code-scanning-optional', 'weekly-fix-pr', 'gitlab', 'turn-it-off',
    'new-packages-in-a-pull-request-optional', 'command-line', 'claude-code-plugin', 'price']) assert.ok(have.includes(old), old);
});

test('docs/weekly-fix.md says how to get a newer version, with what `init --fix` really prints', () => {
  const section = weekly.split(/^### /m).find((s) => s.startsWith('Get a newer version')) ?? '';
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-doc-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'package.json'), '{"scripts":{"test":"node --test"}}');
    writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
    const init = () => spawnSync(process.execPath, [resolve('src/cli.mjs'), 'init', '--fix', dir], { encoding: 'utf8' });
    init();
    const file = join(dir, '.github/workflows/ringosec-fix.yml');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/(fix\.yml@)[0-9a-f]{40}/, `$1${'a'.repeat(40)}`));
    const said = init().stdout.replace(/from [0-9a-f]{40}/, 'from <the commit you have>').replace(/to   [0-9a-f]{40}/, 'to   <the new commit>');
    assert.match(said, /from <the commit you have>\n  to   <the new commit>/);
    assert.equal(section.match(/^```text\n([\s\S]*?)^```$/m)?.[1].trim(), said.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const text = section.replace(/\s+/g, ' ');
  assert.match(text, /does not tell you/);
  assert.match(text, /GitLab[^.]*`remote`[^.]*`ref`/);
  assert.match(weekly, /does not do that yet[^.]*\(#get-a-newer-version\)/, 'the first "not yet" links here');
});
