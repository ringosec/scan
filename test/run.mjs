// R6/R7: the bundled Action on example gives exactly one annotation, twice the same.
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const run = () => {
  const out = join(mkdtempSync(join(tmpdir(), 'scan-')), 'out');
  const stdout = execFileSync('node', ['dist/index.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_EVENT_PATH: '', 'INPUT_PATH': 'example', 'INPUT_FAIL-ON': 'none', GITHUB_OUTPUT: out },
  });
  const sarif = JSON.parse(readFileSync(readFileSync(out, 'utf8').match(/^sarif=(.*)$/m)[1], 'utf8'));
  return { notes: stdout.split('\n').filter((l) => l.startsWith('::warning ')), sarif };
};

// GitHub runners no longer carry Node 20.
assert.match(readFileSync('action.yml', 'utf8'), /^\s*using: node24$/m, 'the Action runs on Node 24');

const a = run(), b = run();
assert.equal(a.notes.length, 1, `want 1 annotation, got:\n${a.notes.join('\n')}`);
assert.match(a.notes[0], /^::warning file=example\/finding\.js,line=1,title=/);
assert.equal(a.sarif.runs[0].results.length, 1);
assert.deepEqual(a, b, 'same commit, same output');

// R4: fail-on=finding exits 1.
assert.throws(() => execFileSync('node', ['dist/index.mjs'], {
  stdio: 'ignore', env: { ...process.env, GITHUB_EVENT_PATH: '', 'INPUT_PATH': 'example', 'INPUT_FAIL-ON': 'finding', GITHUB_OUTPUT: '/dev/null' },
}));

// Team plan: a private repo of an unsubscribed org warns once; a subscribed org or a public repo does not.
const plans = { paid: { active: true, repos: 2 }, unpaid: { active: false, repos: 0 } };
const server = createServer((req, res) => res.end(JSON.stringify(plans[new URL(req.url, 'http://x').searchParams.get('org')])));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const tmp = mkdtempSync(join(tmpdir(), 'scan-'));
const planWarnings = async (owner, priv) => {
  const ev = join(tmp, `${owner}-${priv}.json`);
  writeFileSync(ev, JSON.stringify({ repository: { private: priv } }));
  const { stdout } = await promisify(execFile)('node', ['dist/index.mjs'], { env: { ...process.env, GITHUB_EVENT_PATH: ev, GITHUB_REPOSITORY_OWNER: owner, RINGOSEC_API: `http://127.0.0.1:${server.address().port}`, 'INPUT_PATH': 'example', GITHUB_OUTPUT: join(tmp, 'out') } });
  return stdout.split('\n').filter((l) => l.startsWith('::warning title=ringosec::')).length;
};
try {
  assert.equal(await planWarnings('unpaid', true), 1, 'unsubscribed private repo warns');
  assert.equal(await planWarnings('paid', true), 0, 'subscribed private repo is quiet');
  assert.equal(await planWarnings('unpaid', false), 0, 'public repo is free');
} finally { server.close(); }
console.log('ok: 1 annotation, deterministic, fail-on works, Team plan check');
