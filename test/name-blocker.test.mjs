// A held-back upgrade names the packages that hold it back, read from the lockfile.
// The real npm CLI against a fake registry and OSV on 127.0.0.1. No internet.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix } from '../src/fix/plan.mjs';

const PATH = process.env.PATH;
const tmp = mkdtempSync(join(tmpdir(), 'name-blocker-test-'));
const registry = {
  dep: { '1.0.0': {}, '1.0.1': {} },
  loose: { '1.0.0': { dependencies: { dep: '^1.0.0' } } },
  pinned: { '1.0.0': { dependencies: { dep: '1.0.0' } } },
  outer: { '1.0.0': { dependencies: { pinned: '1.0.0' } } },
  'pin-b': { '1.0.0': { dependencies: { dep: '1.0.0' } } },
  'pin-c': { '1.0.0': { dependencies: { dep: '1.0.0' } } },
  narrow: { '1.0.0': { dependencies: { dep: '>=1.0.0 <1.0.1' } } },
  odd: { '1.0.0': { dependencies: { dep: 'npm:dep@1.0.0' } } },
  plugin: { '1.0.0': { peerDependencies: { dep: '<1.0.1' } } },
  picky: { '1.0.0': {}, '1.0.1': { peerDependencies: { dep: '>=1.0.1' } } },
};
let server, base;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map(() => ({})) });
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    if (!registry[name]) return send({ error: 'Not found' }, 404);
    const all = registry[name];
    send({
      name,
      'dist-tags': { latest: Object.keys(all).at(-1) },
      versions: Object.fromEntries(Object.entries(all).map(([v, extra]) => [v, { name, version: v, ...extra, dist: {
        tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(`${name}@${v}`).digest('base64')}`,
      } }])),
      time: Object.fromEntries(Object.keys(all).map((v) => [v, '2026-01-01T00:00:00.000Z'])),
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  // An `npm` first on PATH that answers one `npm view` with text that is not JSON, when a test asks for it.
  const real = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
  writeFileSync(join(tmp, 'npm'), `#!/bin/sh\nif [ -f '${tmp}/garble' ] && [ "$2" = "$(cat '${tmp}/garble')" ]; then echo oops; exit 0; fi\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${tmp}${delimiter}${PATH}`;
});

after(() => {
  process.env.PATH = PATH;
  server?.closeAllConnections();
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const slow = { timeout: 180_000 };

async function plan(dependencies, { name = 'dep', garble } = {}) {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  const cache = mkdtempSync(join(tmp, 'cache-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies }));
  // Locked while only 1.0.0 was out.
  const fixes = Object.fromEntries(Object.entries(registry).map(([n, all]) => [n, all['1.0.1']]));
  for (const n in registry) delete registry[n]['1.0.1'];
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
    `--registry=${base}`, `--cache=${join(tmp, `lock-cache`)}`], { cwd: repo });
  for (const n in registry) if (fixes[n]) registry[n]['1.0.1'] = fixes[n];
  if (garble) writeFileSync(join(tmp, 'garble'), garble);
  const lookup = async () => [{
    package: name, version: '1.0.0', id: 'GHSA-aaaa-bbbb-cccc', severity: 'HIGH', fixed: '1.0.1', relation: name === 'dep' && !dependencies.dep ? 'transitive' : 'direct', summary: 'bad',
  }];
  try {
    return await planFix({ repo, lookup, registry: base, osv: base, cache, now: new Date('2026-06-01T00:00:00Z') });
  } finally {
    rmSync(join(tmp, 'garble'), { force: true });
  }
}
const reasons = (out) => (out.plan ?? out).listed.map((l) => l.reason);
const PARENT = "a parent's version range blocks the fixed version";
const PEER = 'peer dependency conflict (ERESOLVE)';
const app = '(in your package.json)';

test('a parent that pins the old version is named, with whether it is yours', slow, async () => {
  assert.deepEqual(reasons(await plan({ pinned: '1.0.0' })), [`${PARENT}: pinned 1.0.0 ${app} asks for dep 1.0.0`]);
  assert.deepEqual(reasons(await plan({ outer: '1.0.0' })), [`${PARENT}: pinned 1.0.0 asks for dep 1.0.0`]);
});

test('a range is checked with npm, and a parent that allows the fix is not named', slow, async () => {
  assert.deepEqual(reasons(await plan({ loose: '1.0.0', narrow: '1.0.0' })),
    [`${PARENT}: narrow 1.0.0 ${app} asks for dep >=1.0.0 <1.0.1`]);
});

test('two parents at most, yours first, and the whole text reaches the pull request', slow, async () => {
  const out = await plan({ outer: '1.0.0', 'pin-b': '1.0.0', 'pin-c': '1.0.0' });
  const reason = `${PARENT}: pin-b 1.0.0 ${app} asks for dep 1.0.0; pin-c 1.0.0 ${app} asks for dep 1.0.0; +1 more`;
  assert.deepEqual(reasons(out), [reason]);
  assert.ok(prBody({ upgrades: [], ...out }, {}).body.includes(reason));
});

test('a peer conflict names the package and its range, from either side', slow, async () => {
  assert.deepEqual(reasons(await plan({ dep: '1.0.0', plugin: '1.0.0' })),
    [`${PEER}: plugin 1.0.0 ${app} asks for dep <1.0.1`]);
  assert.deepEqual(reasons(await plan({ picky: '1.0.0', dep: '1.0.0', pinned: '1.0.0', plugin: '1.0.0' }, { name: 'picky' })),
    [`${PEER}: picky 1.0.1 asks for dep >=1.0.1, and 1.0.0 is installed`]);
});

test('what cannot be read safely keeps the plain text', slow, async () => {
  assert.deepEqual(reasons(await plan({ narrow: '1.0.0' }, { garble: 'dep@>=1.0.0 <1.0.1' })), [PARENT]);
  assert.deepEqual(reasons(await plan({ odd: '1.0.0' })), [PARENT]);
});
