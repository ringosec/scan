// What failed before: the weekly fix saves each run's results in the repository (results-<plan artifact>).
// An upgrade that failed on the same code is not worth the same hour of tests again. This can only leave
// upgrades out, and anything missing, broken or not allowed means: hold nothing back.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NAME, VERSION } from './body.mjs';
import { askGitHub } from './open.mjs';

const MAX_BYTES = 1_000_000;
const RUNS = 13; // a quarter of weekly runs; the files expire after 90 days
// 'npm ci failed' is no verdict: no test ran, and the registry may have been down.
const FAILED = 'tests failed';

const isVersion = (v) => typeof v === 'string' && VERSION.test(v);
const row = (u) => typeof u?.name === 'string' && NAME.test(u.name) && isVersion(u.to)
  && Array.isArray(u.from) && u.from.length > 0 && u.from.every(isVersion);
export const rowKey = ({ name, from, to }) => JSON.stringify([name, [...from].sort(), to]);

function readJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** The list the `past` job hands to the plan, checked again: only names and versions get through. */
export function readFailed(text) {
  const rows = readJson(text || '[]');
  return Array.isArray(rows) ? rows.filter(row).map(({ name, from, to }) => ({ name, from, to })) : [];
}

function unzip(bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-past-'));
  try {
    const file = join(dir, 'results.zip');
    writeFileSync(file, bytes);
    return execFileSync('unzip', ['-p', file, 'results.json'], { encoding: 'utf8', maxBuffer: MAX_BYTES, timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The upgrades whose newest saved verdict is a failure on the code of `sha`. */
export async function pastFailures({ api, repo, token, name, branch, sha, testCommand, fetch = globalThis.fetch }) {
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'ringosec' };
  const get = async (path) => {
    const { response, text } = await askGitHub(fetch, `${api}/repos/${repo}${path}`, { method: 'GET', headers });
    return response.ok ? readJson(text) : undefined;
  };
  const sameCode = async (from) => {
    if (from === sha) return true;
    const diff = await get(`/compare/${from}...${sha}`);
    if (diff?.status === 'identical') return true;
    // GitHub names 300 files at most: a longer list may hide code.
    return diff?.status === 'ahead' && Array.isArray(diff.files) && diff.files.length < 300
      && diff.files.every((f) => [f.filename, f.previous_filename ?? f.filename].every((p) => /\.md$/i.test(p)));
  };
  const download = async (id) => {
    const signal = AbortSignal.timeout(30_000);
    const sent = await fetch(`${api}/repos/${repo}/actions/artifacts/${id}/zip`, { headers, redirect: 'manual', signal });
    const to = sent.headers.get('location');
    if (!to) return undefined;
    // The file is on another host: it gets no token.
    const url = new URL(to, api);
    if (url.protocol !== 'https:' && url.origin !== new URL(api).origin) return undefined;
    const got = await fetch(url, { redirect: 'error', signal });
    const bytes = Buffer.from(await got.arrayBuffer());
    return got.ok && bytes.length <= MAX_BYTES ? readJson(unzip(bytes)) : undefined;
  };

  const list = (await get(`/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`))?.artifacts;
  if (!Array.isArray(list)) return [];
  const ours = list.filter((a) => {
    const run = a?.workflow_run;
    return a?.name === name && !a.expired && a.size_in_bytes <= MAX_BYTES && run?.head_branch === branch
      && run.head_repository_id === run.repository_id && /^[0-9a-f]{40}$/.test(run.head_sha);
  }).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, RUNS);

  const verdicts = new Map(); // the newest one wins
  for (const { id, workflow_run: run } of ours) {
    if (!await sameCode(run.head_sha)) break; // older runs saw older code still
    const saved = await download(id).catch(() => undefined);
    if (saved?.schemaVersion !== 1 || saved.testCommand !== testCommand || !Array.isArray(saved.upgrades)) continue;
    for (const u of saved.upgrades) {
      if (!row(u) || (u.result !== 'passed' && u.result !== FAILED) || verdicts.has(rowKey(u))) continue;
      verdicts.set(rowKey(u), u);
    }
  }
  return [...verdicts.values()].filter((u) => u.result === FAILED).map(({ name: n, from, to }) => ({ name: n, from, to }));
}
