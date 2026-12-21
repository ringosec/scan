// Team plan lookup, for private repos only. Sends the owner name and nothing else.
// Never throws: a lookup that fails is 'unknown', and the caller goes on.
export async function entitlement({ isPrivate, org, api = 'https://ringosec.com', fetch = globalThis.fetch }) {
  if (!isPrivate || !org) return 'skipped';
  const plan = await fetch(`${api}/api/entitlement?org=${encodeURIComponent(org)}`, { signal: AbortSignal.timeout(5000) })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!plan) return 'unknown';
  return plan.active ? 'active' : 'inactive';
}
