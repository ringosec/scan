// A private repo behaves as a public one, in both entry points of the built Action (so `npm run bundle`
// first), and nothing is asked of ringosec.com. A preloaded fetch stub logs every address.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'ringosec-free-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const stub = join(tmp, 'stub.mjs');
writeFileSync(stub, `
  import { appendFileSync } from 'node:fs';
  globalThis.fetch = async (input) => {
    const url = String(input);
    appendFileSync(process.env.FETCH_LOG, url + '\\n');
    if (url.startsWith('https://ringosec.com/')) return Response.json({ active: false });
    if (url.startsWith('https://api.github.com/repos/acme/app/pulls?')) return Response.json([]);
    throw new Error('blocked ' + url);
  };`);

function action(isPrivate, env) {
  const run = mkdtempSync(join(tmp, 'run-'));
  const file = (name, text = '') => {
    writeFileSync(join(run, name), text);
    return join(run, name);
  };
  const log = file('fetch'), summary = file('summary');
  const stdout = execFileSync(process.execPath, ['--import', pathToFileURL(stub).href, resolve('dist/index.mjs')], {
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      FETCH_LOG: log,
      GITHUB_EVENT_PATH: file('event.json', JSON.stringify({ repository: { private: isPrivate } })),
      GITHUB_OUTPUT: file('output'),
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_REPOSITORY_OWNER: 'acme',
      ...env,
    },
  });
  return {
    stdout: stdout.replace(/\d+ ms$/m, 'N ms'),
    summary: readFileSync(summary, 'utf8'),
    fetched: readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

const same = (env) => {
  const open = action(false, env), closed = action(true, env);
  assert.deepEqual(closed.fetched.filter((url) => url.includes('ringosec.com')), []);
  assert.deepEqual(closed, open);
};

test('scan: a private repo is scanned like a public one', () => {
  same({ GITHUB_WORKSPACE: resolve('.'), INPUT_PATH: 'example' });
});

test('fix plan: a private repo is planned like a public one', () => {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  const root = { name: 'app', version: '1.0.0' };
  writeFileSync(join(repo, 'package.json'), JSON.stringify(root));
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ ...root, lockfileVersion: 3, packages: { '': root } }));
  same({ GITHUB_WORKSPACE: repo, RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: join(tmp, 'plan.json'), GITHUB_TOKEN: 'x' });
});
