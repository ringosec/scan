// Reads another scanner's dependency alerts into the shape select() takes. The file is untrusted:
// only checked names, versions, ids and severities are kept, never its text.
import { readFileSync } from 'node:fs';
import { NAME, VERSION } from './body.mjs';
import { compare } from './select.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);
const matches = (pattern, v) => typeof v === 'string' && pattern.test(v);
const SEVERITY = { CRITICAL: 'CRITICAL', HIGH: 'HIGH', MODERATE: 'MODERATE', MEDIUM: 'MODERATE', LOW: 'LOW' };
const severityOf = (severity, cwes) => (list(cwes).includes('CWE-506') ? 'MALWARE' : SEVERITY[String(severity).toUpperCase()] ?? 'UNKNOWN');
const ghsa = (url) => /^https:\/\/github\.com\/advisories\/(GHSA(?:-[0-9a-z]{4}){3})$/.exec(url)?.[1];

// Is the version in an advisory's range? Null if not, or if the range is not understood. The fix is the
// `<` bound of the part that matched: `<=` says what is affected, not where it is fixed.
function inRange(range, version) {
  if (typeof range !== 'string' || range.length > 1000) return null;
  for (const part of range.split('||')) {
    const bounds = part.trim().replace(/([<>=])\s+/g, '$1').split(/\s+/)
      .map((c) => (c === '*' ? ['*', '>=', '0.0.0'] : /^(>=|<=|>|<|=)?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)$/.exec(c)));
    if (bounds.includes(null)) return null;
    const holds = ([, op = '=', bound]) => {
      const d = compare(version, bound);
      return { '>=': d >= 0, '<=': d <= 0, '>': d > 0, '<': d < 0, '=': d === 0 }[op];
    };
    if (bounds.every(holds)) return { fixed: bounds.find(([, op, v]) => op === '<' && VERSION.test(v))?.[2] ?? null };
  }
  return null;
}

// npm audit --json, report version 2. It names no installed version: the lockfile has it. A string in
// `via` only points at another entry, and `fixAvailable` may name a different package.
function* fromNpm(report, packages) {
  for (const entry of Object.values(report.vulnerabilities)) {
    for (const v of list(entry?.via).filter((x) => typeof x !== 'string')) {
      const id = ghsa(v?.url);
      const hits = id && matches(NAME, v.name) ? packages.filter((p) => p.name === v.name) : [];
      yield { key: `${v?.name} ${v?.url}`, found: hits.flatMap((p) => {
        const hit = inRange(v.range, p.version);
        return hit ? [{ p, id, ids: [id], fixed: hit.fixed, severity: severityOf(v.severity, v.cwe) }] : [];
      }) };
    }
  }
}

// trivy --format json, schema version 2. npm alerts carry a CVE id; the GitHub id is in the references.
// ponytail: with no such reference, an alert OSV also has shows up twice, with the same upgrade.
function* fromTrivy(report, packages) {
  for (const result of list(report.Results).filter((r) => ['npm', 'yarn', 'pnpm', 'node-pkg'].includes(r?.Type))) {
    for (const v of list(result.Vulnerabilities)) {
      const id = matches(/^[A-Za-z0-9-]{1,80}$/, v?.VulnerabilityID) ? v.VulnerabilityID : null;
      const p = id && matches(NAME, v.PkgName) && packages.find((x) => x.name === v.PkgName && x.version === v.InstalledVersion);
      const versions = String(v?.FixedVersion ?? '').split(',').map((x) => x.trim());
      const fixed = p && versions.every((x) => VERSION.test(x)) ? versions.filter((x) => compare(x, p.version) > 0).sort(compare)[0] ?? null : null;
      yield { key: `${v?.PkgName} ${v?.InstalledVersion} ${v?.VulnerabilityID}`,
        found: p ? [{ p, id, ids: [id, ...list(v.References).map(ghsa).filter(Boolean)], fixed, severity: severityOf(v.Severity, v.CweIDs) }] : [] };
    }
  }
}

/**
 * @param {string} file another tool's report: `npm audit --json`, or Trivy's JSON
 * @param {object[]} packages as returned by readLockfile
 * @returns {{advisories: object[], dropped: number}} dropped: alerts for something not in the lockfile, or not readable
 */
export function readAlerts(file, packages) {
  let report;
  try { report = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { throw new Error(e instanceof SyntaxError ? 'the alerts file is not valid JSON' : `cannot read the alerts file (${e.code})`); }
  const alerts = isObject(report) && report.auditReportVersion === 2 && isObject(report.vulnerabilities) ? fromNpm(report, packages)
    : isObject(report) && report.SchemaVersion === 2 && !report.runs ? fromTrivy(report, packages) : null;
  if (!alerts) throw new Error('the alerts file is not a known alert format: use `npm audit --json` (npm 7+) or Trivy\'s JSON (schema version 2)');
  const found = new Map(), missed = new Set(), read = new Set();
  for (const { key, found: hits } of alerts) {
    // npm repeats an advisory once per range, so one range that does not match is not a dropped alert.
    if (hits.length) read.add(key); else missed.add(key);
    for (const { p, id, ids, fixed, severity } of hits) {
      found.set(JSON.stringify([p.name, p.version, id]), { package: p.name, version: p.version, id, ids, severity, fixed, relation: p.direct ? 'direct' : 'transitive', summary: '' });
    }
  }
  return { advisories: [...found.values()], dropped: [...missed].filter((k) => !read.has(k)).length };
}

/** OSV's entries, then the alerts it does not have. OSV's own entry always wins. */
export function mergeAlerts(advisories, alerts) {
  const key = (a, id) => JSON.stringify([a.package, a.version, id]);
  const known = new Set(advisories.map((a) => key(a, a.id)));
  return [...advisories, ...alerts.filter((a) => !a.ids.some((id) => known.has(key(a, id))))];
}
