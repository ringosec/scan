// The public npm registry: package documents and the version an install spec would pick.
// Callers pass only validated package names. Everything in the answer is untrusted.
const EXACT = /^[=v]*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const RANGE = /^([~^]?)v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;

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

// Exact, tag, ^, ~ and x ranges. null for everything else: those are not resolved.
export function resolveVersion(doc, spec) {
  if (exactVersion(spec)) return exactVersion(spec);
  const tags = doc['dist-tags'] ?? {};
  const latest = exactVersion(tags.latest);
  if (!spec) return latest;
  if (Object.hasOwn(tags, spec)) return exactVersion(tags[spec]);
  const range = RANGE.exec(spec);
  if (!range) return null;
  const [, operator, ...parts] = range;
  const [major, minor, patch] = parts.map((p) => (p === undefined || /[xX*]/.test(p) ? undefined : Number(p)));
  let low = [0, 0, 0], high = [Infinity, 0, 0];
  if (major !== undefined) {
    low = [major, minor ?? 0, patch ?? 0];
    if (minor === undefined || (operator === '^' && major > 0)) high = [major + 1, 0, 0];
    else if (operator !== '^' || minor > 0 || patch === undefined) high = [major, minor + 1, 0];
    else high = [0, 0, patch + 1];
  }
  const fits = (v) => exactVersion(v) === v && !v.split('+')[0].includes('-') && compare(numbers(v), low) >= 0 && compare(numbers(v), high) < 0;
  if (latest && fits(latest)) return latest;
  return Object.keys(doc.versions).filter(fits).sort((a, b) => compare(numbers(b), numbers(a)))[0] ?? null;
}
