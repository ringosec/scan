// The public npm registry: package documents and the version an install spec would pick.
// Callers pass only validated package names. Everything in the answer is untrusted.
const EXACT = /^[=v]*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const COMPARATOR = /^(>=|<=|~>|[<>=~^]?)v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;
const MAX_RANGE = 256;

export const exactVersion = (spec) => (typeof spec === 'string' ? (EXACT.exec(spec)?.[1] ?? null) : null);

// The short document, or the full one (with publish times). null means 404; anything else failing throws.
export async function fetchPackage(name, { full = false, signal, url = process.env.RINGOSEC_REGISTRY_URL || 'https://registry.npmjs.org' } = {}) {
  const res = await fetch(`${url}/${encodeURIComponent(name).replace(/^%40/, '@')}`, {
    signal,
    headers: { accept: full ? 'application/json' : 'application/vnd.npm.install-v1+json' },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`registry answered HTTP ${res.status}`);
  const doc = await res.json();
  if (typeof doc?.versions !== 'object' || doc.versions === null) throw new Error('registry sent an unexpected response');
  return doc;
}

const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const numbers = (v) => v.split('+')[0].split('.').map(Number);

const ZERO = [0, 0, 0], MAX = [Infinity, 0, 0];

// One comparator as [lowest that fits, first that no longer fits]. null when it cannot be read.
function bounds(text) {
  const match = COMPARATOR.exec(text);
  if (!match) return null;
  const [, operator, ...parts] = match;
  const open = parts.findIndex((p) => p === undefined || /[xX*]/.test(p));
  // npm reads no number after a wildcard, like 1.x.3, unless it follows ^ or ~.
  if (open >= 0 && !/[~^]/.test(operator) && parts.slice(open).some((p) => /^\d/.test(p ?? ''))) return null;
  const [major, minor, patch] = parts.slice(0, open < 0 ? 3 : open).map(Number);
  if (major === undefined) return /^[<>]$/.test(operator) ? [ZERO, ZERO] : [ZERO, MAX];
  const low = [major, minor ?? 0, patch ?? 0];
  const nextMajor = [major + 1, 0, 0], nextMinor = minor === undefined ? nextMajor : [major, minor + 1, 0];
  const next = patch === undefined ? nextMinor : [major, minor, patch + 1];
  switch (operator) {
    case '>=': return [low, MAX];
    case '>': return [next, MAX];
    case '<': return [ZERO, low];
    case '<=': return [ZERO, next];
    case '~': case '~>': return [low, nextMinor];
    case '^': return [low, major > 0 ? nextMajor : minor > 0 ? nextMinor : next];
    default: return [low, next];
  }
}

// A range as alternatives (||), each a list of bounds that all have to fit. null when any part cannot be read.
function readRange(spec) {
  if (spec.length > MAX_RANGE) return null;
  const alternatives = spec.split('||').map((text) => {
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text.trim());
    const parts = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : text.replace(/([<>=~^])\s+/g, '$1').trim().split(/\s+/);
    return parts.map((part) => bounds(part || '*'));
  });
  return alternatives.flat().includes(null) ? null : alternatives;
}

// The version npm picks for an exact version, a tag or a range. null when the range cannot be read or nothing fits.
export function resolveVersion(doc, spec) {
  if (exactVersion(spec)) return exactVersion(spec);
  const tags = doc['dist-tags'] ?? {};
  const latest = exactVersion(tags.latest);
  if (!spec) return latest;
  if (Object.hasOwn(tags, spec)) return exactVersion(tags[spec]);
  const range = readRange(spec);
  if (!range) return null;
  const fits = (v) => exactVersion(v) === v && !v.split('+')[0].includes('-')
    && range.some((all) => all.every(([low, high]) => compare(numbers(v), low) >= 0 && compare(numbers(v), high) < 0));
  if (latest && fits(latest)) return latest;
  return Object.keys(doc.versions).filter(fits).sort((a, b) => compare(numbers(b), numbers(a)))[0] ?? null;
}
