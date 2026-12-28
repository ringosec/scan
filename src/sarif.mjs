// SARIF 2.1.0, the format of GitHub's Security tab. The Action writes code findings; the CLI adds advisories.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson } from './advisories.mjs';

const result = (ruleId, level, text, uri, startLine) => ({
  ruleId, level, message: { text },
  locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine } } }],
});

// The CWE tag is written the way CodeQL writes it, so both tools' alerts are found with one filter.
const codeRule = ([id, { description, cwe, url, cvss }]) => ({
  id,
  shortDescription: { text: description },
  help: { text: `${description}. What to do: ${url}` },
  helpUri: url,
  properties: { tags: ['security', `external/cwe/cwe-${cwe.slice(4).padStart(3, '0')}`], ...(cvss && { 'security-severity': cvss.toFixed(1) }) },
});

/** `about` has what each rule in `findings` says about itself, by rule id. */
export const toSarif = (findings, about, extra = { rules: [], results: [] }) => JSON.stringify({
  version: '2.1.0',
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
  runs: [{
    tool: { driver: { name: 'ringosec', informationUri: 'https://ringosec.com', rules: [...Object.entries(about).map(codeRule), ...extra.rules] } },
    results: [...findings.map((f) => result(f.rule, 'warning', f.message, f.file, f.line)), ...extra.results],
  }],
}, null, 2);

// Text from OSV or the scanned repo: no control characters, and "[text](url)" must not become a link.
export const plain = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/[\\[\]]/g, '\\$&');
export const toUri = (path) => encodeURI(path).replace(/[?#]/g, encodeURIComponent);

// GitHub's own bands: 9.0 and up is critical, 7.0 high, 4.0 medium, below that low.
const SCORE = { MALWARE: '10.0', CRITICAL: '9.5', HIGH: '8.0', MODERATE: '5.5', LOW: '2.0' };

// The line of each package version in the lockfile, by "name@version"; the first one when it is installed twice.
function lockLines(dir, file) {
  const text = readFileSync(join(dir, file), 'utf8');
  const lines = text.split(/\r?\n/);
  const at = new Map();
  const add = (id, i) => { if (i >= 0 && !at.has(id)) at.set(id, i + 1); };
  if (file === 'package-lock.json' || file === 'npm-shrinkwrap.json') {
    const lineOf = new Map();
    lines.forEach((l, i) => { const key = /^\s*("(?:[^"\\]|\\.)*"): \{/.exec(l)?.[1]; if (key) lineOf.set(JSON.parse(key), i); });
    for (const [key, { name, version }] of Object.entries(parseJson(text).packages)) add(`${name ?? key.split('node_modules/').at(-1)}@${version}`, lineOf.get(key) ?? -1);
  } else if (file === 'yarn.lock') {
    // Yarn 2+ names the installed package in "resolution"; Yarn 1 has only the key, where an alias reads mm@npm:minimist@1.2.5.
    const berry = lines.includes('__metadata:');
    let key, start, version;
    lines.forEach((l, i) => {
      if (/^[^\s#:]/.test(l)) { key = l.replace(/^(\? )?"?/, ''); start = i; }
      const [, field, value] = /^ {2}(version|resolution):? "?([^"]+)"?$/.exec(l) ?? [];
      if (field === 'version') version = value;
      if (field === (berry ? 'resolution' : 'version')) add(`${/^(@?[^@]+)@/.exec(berry ? value : key.replace(/^@?[^@]+@npm:(?=@?[^@]+@)/, ''))?.[1]}@${version}`, start);
    });
  } else {
    // ponytail: a package installed from a URL has no version in its key, so its advisory is put on line 1.
    const from = lines.lastIndexOf('---') + 1;
    lines.forEach((l, i) => { if (i >= from) add(/^ {2}'?([^' ].*?)'?:/.exec(l)?.[1], i); });
  }
  return at;
}

/** Rules and results for `advisories`, each on its package's line in the first of dir's lockfiles that has it. `prefix` is dir's path in the repository. */
export function advisorySarif(advisories, dir, files, prefix) {
  const locks = files.map((file) => ({ file, lines: lockLines(dir, file) }));
  const lockOf = (key) => locks.find((l) => l.lines.has(key)) ?? locks[0];
  const rules = new Map(advisories.map((a) => [a.id, {
    id: a.id,
    shortDescription: { text: plain(a.summary || a.id) },
    helpUri: `https://osv.dev/vulnerability/${encodeURIComponent(a.id)}`,
    properties: { tags: ['security'], ...(SCORE[a.severity] && { 'security-severity': SCORE[a.severity] }) },
  }]));
  return {
    rules: [...rules.values()],
    results: advisories.map((a) => [a, `${a.package}@${a.version}`]).map(([a, key]) => result(a.id, 'warning',
      plain(`${a.package}@${a.version} (${a.relation}): ${a.summary || a.id}. ${a.fixed ? `Fixed in ${a.fixed}` : 'No fixed version'}.`),
      toUri(prefix + lockOf(key).file), lockOf(key).lines.get(key) ?? 1)),
  };
}
