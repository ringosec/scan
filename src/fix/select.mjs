// Picks what goes into the weekly fix PR and what is only listed. Pure: no network, no files.
const SEVERITY = ['MALWARE', 'CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'UNKNOWN'];
const VERDICT = ['reachable', 'unsure', 'unreachable'];
export const NO_VERDICT = { verdict: 'unsure', why: 'no reachability verdict' };

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const rank = (list, v) => (list.indexOf(v) + 1 || list.length);
const parse = (v) => {
  const [, core, pre] = /^([^-+]*)(?:-([^+]*))?/.exec(v);
  return [core.split('.').map(Number), pre?.split('.')];
};

// Semver precedence: build metadata ignored, a prerelease sorts before its release.
export function compare(a, b) {
  const [ac, ap] = parse(a), [bc, bp] = parse(b);
  for (let i = 0; i < 3; i++) if ((ac[i] || 0) !== (bc[i] || 0)) return (ac[i] || 0) - (bc[i] || 0);
  if (!ap || !bp) return (ap ? -1 : 0) + (bp ? 1 : 0);
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const x = ap[i], y = bp[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return x - y;
    return nx !== ny ? (nx ? -1 : 1) : order(x, y);
  }
  return 0;
}

export const isMajor = (from, to) => {
  const [a] = parse(from), [b] = parse(to);
  return a[0] !== b[0] || (a[0] === 0 && a[1] !== b[1]);
};

// The `name@target` pairs of closed, unmerged PRs. Ours is the last marker of a body.
export const blocked = (bodies) => new Set(bodies.flatMap((body) =>
  [...body.matchAll(/<!-- ringosec ([^\n]*?) -->/g)].at(-1)?.[1].split(' ') ?? []));

// What a package's upgrade says about it, from the advisories it fixes, most important first.
export const headline = (taken) => ({
  verdict: taken[0].verdict, why: taken[0].why, severity: SEVERITY[Math.min(...taken.map((a) => rank(SEVERITY, a.severity) - 1))],
});

/**
 * @param {object} input
 * @param {object[]} input.advisories as returned by lookupAdvisories
 * @param {object[]} input.verdicts the reachability filter's verdicts, joined on pkg, version, rule
 * @param {string[]} [input.closed] bodies (or bare markers) of earlier closed, unmerged PRs
 * @param {Map<string, string>} [input.stuck] `name@target` that did not resolve, to its reason: takes no slot
 * @returns {{upgrades: object[], listed: object[], warnings: object[]}}
 */
export function select({ advisories, verdicts, closed = [], cap = 5, stuck = new Map() }) {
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
    const [[major, minor]] = parse(a.version);
    const group = key(a.package, major, major === 0 ? minor : null);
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
    const fixable = (a) => a.fixed && !isMajor(a.version, a.fixed);
    const partly = all.some(fixable) && !all.some((a) => !fixable(a) && a.severity === 'MALWARE');
    const taken = partly ? all.filter(fixable) : all;
    const open = partly ? all.filter((a) => !fixable(a)) : [];
    const from = [...new Set(taken.map((a) => a.version))].sort(compare);
    const to = taken.some((a) => !a.fixed) ? null : taken.map((a) => a.fixed).sort(compare).at(-1);
    const { verdict, why, severity } = headline(taken);
    return { name, from, to, verdict, severity, direct, why, advisories: taken, ...(open.length && { open }) };
  }).sort((a, b) => rank(VERDICT, a.verdict) - rank(VERDICT, b.verdict) || rank(SEVERITY, a.severity) - rank(SEVERITY, b.severity)
    || Number(b.direct) - Number(a.direct) || order(a.name, b.name) || compare(a.from[0], b.from[0]));

  const skip = blocked(closed);
  const out = { upgrades: [], listed: [], warnings: [] };
  for (const p of packages) {
    const list = (reason) => out.listed.push({ ...p, reason });
    if (!p.to) {
      if (p.advisories.some((a) => !a.fixed && a.severity === 'MALWARE')) out.warnings.push({ ...p, reason: 'malware-no-fix' });
      else list('no-fix');
    } else if (p.from.some((v) => isMajor(v, p.to))) list('major');
    else if (skip.has(`${p.name}@${p.to}`)) list('closed');
    else if (stuck.has(`${p.name}@${p.to}`)) list(stuck.get(`${p.name}@${p.to}`));
    // If npm refuses the major we picked, plan.mjs selects again with it in `stuck`, and the other one gets the place.
    else if (out.upgrades.some((u) => u.name === p.name)) list('other-major');
    else if (out.upgrades.length >= cap) list('cap');
    else out.upgrades.push(p);
  }
  return out;
}
