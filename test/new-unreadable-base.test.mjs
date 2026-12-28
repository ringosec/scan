// `ringosec new` on a branch that upgrades a lockfileVersion 1 or repairs a broken lockfile: the base is still compared.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

let server, dir;
const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const commit = (text) => {
  writeFileSync(join(dir, 'package-lock.json'), typeof text === 'string' ? text : JSON.stringify(text));
  git('add', '-A'); git('commit', '-q', '-m', 'x');
  return git('rev-parse', 'HEAD');
};
const run = () => new Promise((done) => {
  const url = `http://127.0.0.1:${server.address().port}`;
  const child = spawn('node', [resolve('src/cli.mjs'), 'new', '--base', 'main'], { cwd: dir, env: { ...process.env, RINGOSEC_OSV_URL: url, RINGOSEC_NPM_URL: url } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (code) => done({ code, stdout, stderr }));
});
const GIT = 'git+ssh://git@github.com/o/fork.git#0123456789012345678901234567890123456789', URL_ = 'https://files.example.com/tool.tgz';
const V1 = { lockfileVersion: 1, requires: true, dependencies: {
  a: { version: '1.0.0', requires: { b: '^2.0.0' }, dependencies: { b: { version: '2.0.0' } } },
  b: { version: '1.0.0' }, 'my-ini': { version: 'npm:ini@1.3.5' }, fork: { version: GIT, from: 'github:o/fork' }, tool: { version: URL_ }, near: { version: 'file:near' },
} };
const V3 = (more = {}) => ({ lockfileVersion: 3, packages: {
  '': { dependencies: { a: '^1.0.0', b: '^1.0.0', 'my-ini': 'npm:ini@^1.3.5', fork: 'github:o/fork', tool: URL_, near: 'file:near' } },
  'node_modules/a': { version: '1.0.0' }, 'node_modules/a/node_modules/b': { version: '2.0.0' }, 'node_modules/b': { version: '1.0.0' },
  'node_modules/my-ini': { name: 'ini', version: '1.3.5' }, 'node_modules/fork': { version: '3.0.0', resolved: GIT },
  'node_modules/tool': { version: '4.0.0', resolved: URL_ }, 'node_modules/near': { resolved: 'near', link: true }, near: { version: '1.0.0' },
  ...more,
} });
const ZEBRA = { 'node_modules/zebra': { version: '1.0.0' } };
const BROKEN = `<<<<<<< HEAD\n${JSON.stringify(V3())}\n=======\n{}\n>>>>>>> other\n`;

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => res.end(JSON.stringify(req.url === '/v1/querybatch'
      ? { results: JSON.parse(body).queries.map(() => ({})) } : { time: { '1.0.0': '2020-01-01T00:00:00.000Z' } })));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ringosec-unreadable-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
});
const done = () => rmSync(dir, { recursive: true, force: true });

test('lockfileVersion 1 to 3 with the same packages lists nothing', async () => {
  commit(V1); git('switch', '-q', '-c', 'up'); commit(V3());
  assert.deepEqual(await run(), { code: 0, stdout: '', stderr: '' }); done();
});

test('lockfileVersion 1 to 3 with one more package lists that one', async () => {
  commit(V1); git('switch', '-q', '-c', 'up'); commit(V3(ZEBRA));
  const { code, stdout, stderr } = await run();
  assert.equal(code, 0, stderr);
  assert.match(stdout, /zebra/); assert.doesNotMatch(stdout, /\b(ini|fork|tool|near)\b/); done();
});

test('a repaired lockfile is compared with the last one on the base that can be read', async () => {
  commit(V3({ 'node_modules/old': { version: '1.0.0' } }));
  const good = commit(V3()); commit(BROKEN); commit(`${BROKEN}\n`);
  git('switch', '-q', '-c', 'fix'); commit(V3());
  const same = await run();
  assert.deepEqual([same.code, same.stdout], [0, '']);
  assert.equal(same.stderr, `The lockfile at "main" is not valid JSON: compared with the one at ${good.slice(0, 7)}, the last that can be read\n`);
  commit(V3(ZEBRA));
  assert.match((await run()).stdout, /zebra/); done();
});

test('a base that was never readable, or a broken lockfile on the branch, still stops the check', async () => {
  commit(BROKEN); git('switch', '-q', '-c', 'fix'); commit(V3());
  const never = await run();
  assert.equal(never.code, 2); assert.match(never.stderr, /could not read the lockfile at "main": package-lock\.json is not valid JSON/);
  commit(BROKEN);
  const here = await run();
  assert.equal(here.code, 2); assert.match(here.stderr, /not valid JSON/);
  commit(V1);
  const old = await run();
  assert.equal(old.code, 2); assert.match(old.stderr, /lockfileVersion 1 is not supported/); done();
});
