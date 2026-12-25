// The Node ranges of "engines" fields: https://github.com/npm/node-semver#ranges, without prereleases.
// A range is hostile text. One that cannot be read is null, and nothing is said about it.
const PART = '(\\d{1,6}|[xX*])';
const COMPARATOR = new RegExp(`^(\\^|~|>=|<=|>|<|=)?v?${PART}(?:\\.${PART}(?:\\.${PART})?)?$`);
const TOP = [Infinity, 0, 0];

const order = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || 0;
// The first version after everything that starts with the first `n` numbers of `v`.
const after = (v, n) => (n ? v.map((x, i) => (i < n - 1 ? x : i === n - 1 ? x + 1 : 0)) : TOP);

// One comparator as [lowest version in it, first version past it].
function bounds(text) {
  const [, op = '=', ...raw] = COMPARATOR.exec(text) ?? [];
  if (!raw.length) return null;
  const wild = raw.findIndex((p) => p === undefined || !/^\d/.test(p));
  const n = wild < 0 ? 3 : wild;
  const v = raw.map((p, i) => (i < n ? Number(p) : 0));
  const first = v.findIndex((x) => x > 0);
  if (op === '>=') return [v, TOP];
  if (op === '>') return [after(v, n), TOP];
  if (op === '<') return [[0, 0, 0], v];
  if (op === '<=') return [[0, 0, 0], after(v, n)];
  if (op === '~') return [v, after(v, Math.min(n, 2))];
  if (op === '^') return [v, after(v, first < 0 ? n : first + 1)];
  return [v, after(v, n)];
}

// The non-empty alternatives of a range, or null.
function parse(range) {
  if (typeof range !== 'string' || range.length > 200) return null;
  const sets = range.split('||').map((set) => {
    const parts = set.trim().replace(/^(\S+)\s+-\s+(\S+)$/, '>=$1 <=$2').replace(/([\^~<>=])\s+/g, '$1').split(/\s+/)
      .map((c) => bounds(c || '*'));
    return parts.includes(null) ? null : parts.reduce(([a, b], [c, d]) => [order(a, c) > 0 ? a : c, order(b, d) < 0 ? b : d]);
  });
  return sets.includes(null) ? null : sets.filter(([low, end]) => order(low, end) < 0);
}

/** The lowest version a range names, as numbers; undefined when it names none or cannot be read. */
export function lowest(range) {
  const low = parse(range)?.map((s) => s[0]).sort(order)[0];
  return low?.some((x) => x > 0) ? low : undefined;
}

/** Does this "engines" field allow the Node version? null when it cannot be read. */
export function allows(engines, version) {
  if (engines !== undefined && (engines === null || typeof engines !== 'object' || Array.isArray(engines))) return null;
  if (engines?.node === undefined) return true;
  return parse(engines.node)?.some(([low, end]) => order(low, version) <= 0 && order(version, end) < 0) ?? null;
}
