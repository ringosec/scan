// `ringosec new --base <ref>` when a package that was there moves to another version, with one local server standing in for OSV and the npm registry.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const BAD = '4.4.2';
const DAY = 86_400_000;
let server;
const asked = [], made = [];

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => (q.package.name === 'debug' && q.version === BAD ? { vulns: [{ id: 'MAL-0000-0' }] } : {})) }));
      if (req.url === '/v1/vulns/MAL-0000-0') return res.end(JSON.stringify({ id: 'MAL-0000-0', summary: 'planted' }));
      asked.push(req.url);
      res.end(JSON.stringify({ time: { [BAD]: new Date(Date.now() - 3 * DAY - 1000).toISOString() } }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
});
after(() => {
  server.closeAllConnections(); server.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const run = (dir) => new Promise((done) => {
  const url = `http://127.0.0.1:${server.address().port}`;
  execFile('node', [resolve('src/cli.mjs'), 'new', dir, '--base', 'main'], { env: { ...process.env, RINGOSEC_OSV_URL: url, RINGOSEC_NPM_URL: url }, timeout: 60_000 },
    (e, stdout, stderr) => done({ status: e?.code ?? 0, stdout, stderr }));
});

// Each writes a project that installs exactly these [name, version] pairs.
const managers = {
  npm: (list) => ({ 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: Object.fromEntries(list) }, ...Object.fromEntries(list.map(([n, version]) => [`node_modules/${n}`, { version }])) } }) }),
  pnpm: (list) => ({ 'pnpm-lock.yaml': `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
${list.map(([n, v]) => `      ${n}:\n        specifier: ${v}\n        version: ${v}\n`).join('')}
packages:

${list.map(([n, v]) => `  ${n}@${v}:\n    resolution: {integrity: sha512-x}\n\n`).join('')}snapshots:

${list.map(([n, v]) => `  ${n}@${v}: {}\n\n`).join('')}` }),
  yarn: (list) => ({
    'package.json': JSON.stringify({ name: 'x', dependencies: Object.fromEntries(list) }),
    'yarn.lock': `# yarn lockfile v1\n${list.map(([n, v]) => `\n\n${n}@${v}:\n  version "${v}"\n  resolved "https://registry.yarnpkg.com/${n}/-/${n}-${v}.tgz#a"\n`).join('')}`,
  }),
};

function branch(manager, base) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-versions-'));
  made.push(dir);
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  const save = (list) => { for (const [name, body] of Object.entries(managers[manager](list))) writeFileSync(join(dir, name), body); };
  git('init', '-q', '-b', 'main'); save(base); git('add', '.'); git('commit', '-qm', 'base'); git('switch', '-qc', 'topic');
  return { dir, save };
}

for (const manager of Object.keys(managers)) {
  test(`${manager}: a move to a version with no advisory is silent`, async () => {
    const { dir, save } = branch(manager, [['debug', '4.4.0']]);
    save([['debug', '4.4.1']]);
    asked.length = 0;
    assert.deepEqual(await run(dir), { status: 0, stdout: '', stderr: '' });
    assert.deepEqual(asked, []);
  });

  test(`${manager}: a move to a known bad version is reported as a changed version and exits 1`, async () => {
    const { dir, save } = branch(manager, [['debug', '4.4.1']]);
    save([['debug', BAD]]);
    const { status, stdout, stderr } = await run(dir);
    assert.equal(status, 1, stdout + stderr);
    assert.match(stdout, /^1 changed version\n {2}debug@4\.4\.2 {2}direct {2}published 3 days ago\n {4}MALWARE {2}MAL-0000-0 .*planted\n$/);
  });
}

test('a new package and a changed version are listed apart', async () => {
  const { dir, save } = branch('npm', [['debug', '4.4.1']]);
  save([['debug', BAD], ['fine', '1.0.0']]);
  const { status, stdout, stderr } = await run(dir);
  assert.equal(status, 1, stderr);
  assert.match(stdout, /^1 new package\n {2}fine@1\.0\.0 .*\n1 changed version\n {2}debug@4\.4\.2 /);
});

test('a bad version that was at the base is silent', async () => {
  const { dir, save } = branch('npm', [['debug', BAD], ['other', '1.0.0']]);
  save([['debug', BAD], ['other', '1.0.1']]);
  assert.deepEqual(await run(dir), { status: 0, stdout: '', stderr: '' });
});
