// Checks the claims in a saved weekly fix PR body against package-lock.json before and after, and OSV.
// Prints one line per claim: "true", "false" or "not checked". Exit 1 when any is false. No GitHub calls.
//   node scripts/check-pr.mjs <body.md> <package-lock.before.json> <package-lock.after.json>
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { lookupAdvisories, readLockfile } from '../src/advisories.mjs';
import { blocked, compare } from '../src/fix/select.mjs';

const [bodyFile, ...lockFiles] = process.argv.slice(2);
if (lockFiles.length !== 2) {
  console.error('usage: node scripts/check-pr.mjs <body.md> <package-lock.before.json> <package-lock.after.json>');
  process.exit(2);
}

let failed = false;
const say = (verdict, claim) => {
  failed ||= verdict === false;
  console.log(`${verdict === null ? 'not checked' : verdict} ${claim}`);
};

// name -> its installed versions
const installed = (file) => {
  const out = new Map();
  for (const { name, version } of readLockfile(dirname(resolve(file)), { file: basename(file) }).packages) {
    out.set(name, (out.get(name) ?? new Set()).add(version));
  }
  return (name) => out.get(name) ?? new Set();
};
const [was, is] = lockFiles.map(installed);
const show = (set) => [...set].join(', ') || 'not installed';

// The body without its fenced blocks: a test log may hold anything, and none of it is a claim.
const lines = [];
let fence = 0;
for (const line of readFileSync(bodyFile, 'utf8').split(/\r?\n/)) {
  const mark = /^`{3,}/.exec(line)?.[0].length ?? 0;
  if (fence) { if (mark >= fence && mark === line.length) fence = 0; } else if (mark) fence = mark;
  else lines.push(line);
}

const spans = (text) => [...text.matchAll(/(`+) ?(.*?) ?\1/g)].map((m) => m[2]);
const linked = (text) => [...text.replace(/(`+).*?\1/g, '')
  .matchAll(/\[([A-Za-z0-9-]+)\]\(https:\/\/osv\.dev\/vulnerability\/\1\)/g)].map((m) => m[1]);
const hidden = (text) => /\+\d+ more/.test(text.replace(/(`+).*?\1/g, ''));

const table = new Map(); // name -> { from, to }
const advisories = []; // { id, name, old: [versions], to?, fixed? }
const leftOut = []; // { name, from, now?: [versions] }, `now` when the body says it changed anyway
const open = []; // { id, name }, named as still open after the upgrade
const older = new Map(); // name -> versions the body says are still installed
let section = '', heading;
for (const line of lines) {
  if (line.startsWith('## ')) { section = line.slice(3); heading = undefined; continue; }
  if (line.startsWith('### ')) { heading = spans(line)[0]; continue; }
  if (section === 'Upgrades' && heading === undefined && line.startsWith('| `')) {
    const [, pkg = '', versions = '', , links = ''] = line.split('|');
    const [name] = spans(pkg);
    const [from, to] = versions.split('→').map(spans);
    if (!name || !from?.length || !to?.length) { say(false, `unreadable table row: ${line}`); continue; }
    table.set(name, { from, to: to[0] });
    if (hidden(versions)) say(null, `${name}: the old versions the table does not show`);
    for (const id of linked(links)) advisories.push({ id, name, old: from, to: to[0] });
  } else if (section === 'Upgrades' && heading !== undefined) {
    if (line.startsWith('Older copies still installed')) older.set(heading, spans(line));
    if (line.startsWith('Still open after this upgrade: ')) {
      for (const id of linked(line)) open.push({ id, name: heading });
      if (hidden(line)) say(null, `${heading}: the open advisories the body does not show`);
    }
    const [id] = line.startsWith('- [') ? linked(line) : [];
    // "- [id](url), SEVERITY, `old` fixed in `new`: `summary`"
    const found = id && /, `+ ?([^`]+?) ?`+ fixed in `+ ?([^`]+?) ?`+: /.exec(line);
    if (found) advisories.push({ id, name: heading, old: [found[1]], to: table.get(heading)?.to, fixed: found[2] });
  } else if (section === 'Not in this PR' || section === 'Also fixed by these upgrades') {
    if (/^- and \d+ more packages$/.test(line)) { say(null, `${line.slice(2)} left out: not named in the body`); continue; }
    const item = /^- (?:\*\*Warning:\*\* )?(`+) ?([^`]+?) ?\1([^:]*):/.exec(line);
    if (!item) continue;
    const [, , name, versions] = item;
    const [before, after = ''] = versions.split(/→| is no longer installed, only /);
    const from = spans(before);
    const moved = / The upgrades above also (?:changed it: now installed (.*)|removed it)\.$/.exec(line);
    if (moved && hidden(moved[1] ?? '')) say(null, `${name}: the installed versions the body does not show`);
    if (section !== 'Not in this PR') {
      const now = spans(after);
      if (hidden(versions)) say(null, `${name}: the installed versions the body does not show`);
      leftOut.push({ name, from, now });
      for (const id of linked(line)) advisories.push({ id, name, old: from, gone: now });
      continue;
    }
    leftOut.push({ name, from, now: moved && spans(moved[1] ?? '') });
    for (const id of linked(line)) advisories.push({ id, name, old: from });
  }
}

if (!table.size) say(false, 'the body has no upgrade table that can be read');

for (const [name, { from, to }] of table) {
  const kept = older.get(name) ?? [];
  const ok = from.every((v) => was(name).has(v) && (!is(name).has(v) || kept.includes(v))) && is(name).has(to);
  say(ok, `${name}: ${from.join(', ')} → ${to} in the lockfiles (before: ${show(was(name))}; after: ${show(is(name))})`);
}
for (const [name, versions] of older) {
  say(versions.every((v) => is(name).has(v)), `${name}: older copies ${versions.join(', ')} are still installed`);
}
for (const { name, from, now } of leftOut) {
  if (now) {
    say(now.length ? now.every((v) => is(name).has(v)) : !is(name).size,
      `${name} ${from.join(', ')}: left out, but changed to ${now.join(', ') || 'not installed'} (after: ${show(is(name))})`);
    continue;
  }
  // A package with another major upgraded here keeps the versions it was listed with.
  const same = from.every((v) => was(name).has(v) && is(name).has(v))
    && (table.has(name) || show([...was(name)].sort()) === show([...is(name)].sort()));
  say(same, `${name} ${from.join(', ')}: left out and unchanged (before: ${show(was(name))}; after: ${show(is(name))})`);
}

// The marker holds the version the plan asked for: past every advisory. npm may install a newer one, which is what the table shows.
const marked = [...blocked([lines.join('\n')])];
const pair = (m) => [m.slice(0, m.lastIndexOf('@')), m.slice(m.lastIndexOf('@') + 1)];
const agrees = marked.length === table.size && marked.map(pair).every(([name, v]) => table.has(name)
  && compare(v, table.get(name).to) <= 0 && table.get(name).from.every((old) => compare(old, v) < 0)
  && advisories.every((a) => a.name !== name || !a.to || !a.fixed || compare(a.fixed, v) <= 0));
say(agrees, `the hidden marker names the same upgrades as the table (marker: ${marked.join(' ') || 'none'})`);

// Only names and versions go to OSV, and one call answers for every pair.
const pairs = new Map(advisories.flatMap(({ name, old, to, gone = [] }) => [...old, ...(to ? [to] : []), ...gone]
  .map((version) => [`${name}@${version}`, { name, version }])));
const known = await lookupAdvisories([...pairs.values()]);
const hit = (id, name, version) => known.find((a) => a.id === id && a.package === name && a.version === version);
const said = new Set();
for (const { id, name, old, to, fixed, gone = [] } of advisories) {
  const covered = old.map((v) => hit(id, name, v)).find(Boolean);
  const claims = [[Boolean(covered), `${id} is in OSV and covers ${name} ${old.join(' or ')}`]];
  if (to) claims.push([!hit(id, name, to), `${id} does not cover ${name} ${to}`]);
  for (const v of gone) claims.push([!hit(id, name, v), `${id} does not cover ${name} ${v}`]);
  // OSV lists one "fixed" per affected range; a version it does not cover has none to compare.
  if (fixed && covered) claims.push([covered.fixed === fixed, `${id}: ${name} ${covered.version} is fixed in ${fixed}`]);
  for (const [ok, claim] of claims) if (!said.has(claim)) { said.add(claim); say(ok, claim); }
}

for (const { id, name } of open) {
  const to = table.get(name)?.to;
  say(Boolean(hit(id, name, to)), `${id} still covers ${name} ${to}`);
}

say(null, "the test run: it ran on the repository's CI");
say(null, 'verdicts, reasons, severities, summaries and file:line references');
process.exitCode = failed ? 1 : 0;
