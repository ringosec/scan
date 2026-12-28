// Picks what goes into the weekly fix PR and what is only listed. Pure: no network, no files.
import { compare, parseVersion } from '../advisories.mjs';

// Same line as ^target: the same major, the same minor for 0.x, or the same release for 0.0.x.
export const line = (v) => v.split(/[.+-]/).slice(0, v.startsWith('0.0.') ? 3 : v.startsWith('0.') ? 2 : 1).join('.');

export { compare };

const SEVERITY = ['MALWARE', 'CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'UNKNOWN'];
const VERDICT = ['reachable', 'unsure', 'unreachable'];
export const NO_VERDICT = { verdict: 'unsure', why: 'no reachability verdict' };

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const rank = (list, v) => (list.indexOf(v) + 1 || list.length);
export const severityRank = (v) => rank(SEVERITY, v);

export const isMajor = (from, to) => {
  const [a] = parseVersion(from), [b] = parseVersion(to);
  return a[0] !== b[0] || (a[0] === 0 && (a[1] !== b[1] || (a[1] === 0 && a[2] !== b[2])));
};

// The `name@target` pairs of closed, unmerged PRs. Ours is the last marker of a body.
export const blocked = (bodies) => new Set(bodies.flatMap((body) =>
  [...body.matchAll(/<!-- ringosec ([^\n]*?) -->/g)].at(-1)?.[1].split(' ') ?? []));

// What a package's upgrade says about it, from the advisories it fixes, most important first.
export const headline = (taken) => ({
  verdict: taken[0].verdict, why: taken[0].why, severity: SEVERITY[Math.min(...taken.map((a) => rank(SEVERITY, a.severity) - 1))],
});

// The severities the daily urgent run acts on.
export const isUrgent = (p) => ['MALWARE', 'CRITICAL'].includes(p.severity);

/**
 * @param {object} input
 * @param {object[]} input.advisories as returned by lookupAdvisories
 * @param {object[]} input.verdicts the reachability filter's verdicts, joined on pkg, version, rule
 * @param {string[]} [input.closed] bodies (or bare markers) of earlier closed, unmerged PRs
 * @param {Map<string, string>} [input.stuck] `name@target` that did not resolve, to its reason: takes no slot
 * @param {boolean} [input.major] pick one major upgrade of a direct dependency instead; the rest is the weekly PR's
 * @param {boolean} [input.urgent] take only malware and critical advisories, and the packages in `keep`
 * @param {string[]} [input.keep] names in our open PR: they stay, on top of the cap
 * @param {Map<string, {reason: string, until: string}>} [input.notNow] packages the repo put off: listed first, never malware
 * @returns {{upgrades: object[], listed: object[], warnings: object[]}}
 */
export function select({ advisories, verdicts, closed = [], cap = Infinity, stuck = new Map(), major = false, urgent = false, keep = [], notNow = new Map() }) {
  const key = (name, version, id) => JSON.stringify([name, version, id]);
  const judged = new Map();
  const weakestFirst = (a, b) => rank(VERDICT, b.verdict) - rank(VERDICT, a.verdict) || order(JSON.stringify(b), JSON.stringify(a));
  for (const v of verdicts.toSorted(weakestFirst)) judged.set(key(v.pkg, v.version, v.rule), v);

  // One entry per major (0.x: per minor): copies on different majors need different targets.
  const byLine = new Map();
  for (const a of advisories) {
    const { verdict, why, file = null, line = null, evidence = null } = judged.get(key(a.package, a.version, a.id)) ?? NO_VERDICT;
    if (verdict === 'unreachable') continue;
    const severity = a.id.startsWith('MAL-') ? 'MALWARE' : a.severity;
    const taken = { id: a.id, version: a.version, severity, fixed: a.fixed, summary: a.summary, verdict, why, file, line, evidence };
    const [[first, minor]] = parseVersion(a.version);
    const group = key(a.package, first, first === 0 ? minor : null);
    const entry = byLine.get(group) ?? { name: a.package, direct: false, advisories: [] };
    entry.direct ||= a.relation === 'direct';
    entry.advisories.push(taken);
    byLine.set(group, entry);
  }

  const packages = [...byLine.values()].map(({ name, direct, advisories: all }) => {
    all.sort((a, b) => rank(VERDICT, a.verdict) - rank(VERDICT, b.verdict) || rank(SEVERITY, a.severity) - rank(SEVERITY, b.severity)
      || order(a.id, b.id) || compare(a.version, b.version));
    // One advisory with no fix, or only a major one, does not hold back the others: it is named as still open.
    // Malware does: the package is never upgraded to a version that still has it.
    const fixable = (a) => a.fixed && (major || !isMajor(a.version, a.fixed));
    const partly = all.some(fixable) && !all.some((a) => !fixable(a) && a.severity === 'MALWARE');
    const taken = partly ? all.filter(fixable) : all;
    const open = partly ? all.filter((a) => !fixable(a)) : [];
    const from = [...new Set(taken.map((a) => a.version))].sort(compare);
    // Malware with no fix has no target. Otherwise the target fixes every advisory that has a fix.
    const to = taken.some((a) => !a.fixed && a.severity === 'MALWARE') ? null
      : taken.flatMap((a) => a.fixed ?? []).sort(compare).at(-1) ?? null;
    const { verdict, why, severity } = headline(taken);
    return { name, from, to, verdict, severity, direct, why, advisories: taken, ...(open.length && { open }) };
  }).sort((a, b) => rank(VERDICT, a.verdict) - rank(VERDICT, b.verdict) || rank(SEVERITY, a.severity) - rank(SEVERITY, b.severity)
    || Number(b.direct) - Number(a.direct) || order(a.name, b.name) || compare(a.from[0], b.from[0]));

  const skip = blocked(closed);
  const crosses = (p) => p.from.some((v) => isMajor(v, p.to));
  const out = { upgrades: [], listed: [], warnings: [] }, later = [];
  for (const p of packages) {
    const list = (reason) => out.listed.push({ ...p, reason });
    if (!p.to) {
      if (p.advisories.some((a) => !a.fixed && a.severity === 'MALWARE')) out.warnings.push({ ...p, reason: 'malware-no-fix' });
      else list('no-fix');
    // An urgent run keeps what the open PR has: losing it would block the update. The weekly run drops it.
    } else if (notNow.has(p.name) && p.severity !== 'MALWARE' && !keep.includes(p.name)) {
      later.push({ ...p, reason: 'not-now', notNow: notNow.get(p.name) });
    } else if (urgent && !isUrgent(p) && !keep.includes(p.name)) list('not-urgent');
    else if (p.severity === 'MALWARE' && crosses(p)) out.warnings.push({ ...p, reason: 'malware-major' });
    else if (crosses(p) && !(major && p.direct)) list('major');
    else if (major && !crosses(p)) list('weekly');
    else if (skip.has(`${p.name}@${p.to}`)) list('closed');
    else if (stuck.has(`${p.name}@${p.to}`)) list(stuck.get(`${p.name}@${p.to}`));
    // If npm refuses the major we picked, plan.mjs selects again with it in `stuck`, and the other one gets the place.
    else if (out.upgrades.some((u) => u.name === p.name)) list('other-major');
    else if (out.upgrades.length >= cap + keep.length) out.listed.push({ ...p, reason: 'cap', cap: cap + keep.length });
    else out.upgrades.push(p);
  }
  // First, because a long list is cut off at its end.
  out.listed.unshift(...later);
  return out;
}
