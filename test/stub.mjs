// One localhost server that plays OSV and the public npm registry. No test reaches the live services,
// and the planted package and its MAL record exist only here.
import { createServer } from 'node:http';

export const PLANTED = 'ringosec-test-planted';
export const DAY = 86_400_000;

// A registry entry: { versions: { '1.0.0': { age, hasInstallScript } }, latest, tags }. age is in days.
// A vuln: { id, name, versions: ['1.0.0'] | 'all', fail?: status or 'hang' for its detail request, ...extra fields of the OSV record }.
// fail: { osv | registry | full: status code, or 'hang' }.
export async function startStub({ packages = {}, vulns = [], fail = {} } = {}) {
  const asked = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const osv = req.url.startsWith('/v1/');
    const full = !osv && !req.headers.accept?.includes('application/vnd.npm.install-v1+json');
    const mode = osv ? fail.osv : (fail.registry ?? (full ? fail.full : undefined));
    asked.push({ url: req.url, full, body });
    if (mode === 'hang') return;
    if (mode) return res.writeHead(mode).end('nope');
    const send = (value) => res.end(JSON.stringify(value));
    if (req.url === '/v1/querybatch') {
      return send({ results: JSON.parse(body).queries.map((q) => ({
        vulns: vulns.filter((v) => v.name === q.package.name && (!q.version || v.versions === 'all' || v.versions.includes(q.version))).map(({ id }) => ({ id })),
      })) });
    }
    if (req.url.startsWith('/v1/vulns/')) {
      const found = vulns.find((v) => v.id === decodeURIComponent(req.url.slice('/v1/vulns/'.length)));
      const { name, versions, fail: broken, ...record } = found;
      if (broken === 'hang') return;
      if (broken) return res.writeHead(broken).end('nope');
      return send(record);
    }
    const entry = packages[decodeURIComponent(req.url.slice(1))];
    if (!entry) return res.writeHead(404).end('{"error":"Not found"}');
    const published = Object.entries(entry.versions).map(([v, m]) => [v, new Date(Date.now() - (m.age ?? 100) * DAY).toISOString()]);
    const modified = published.map(([, t]) => t).sort().at(-1);
    const versions = Object.fromEntries(Object.entries(entry.versions).map(([v, { age, ...m }]) => [v, m]));
    const tags = { latest: entry.latest ?? Object.keys(entry.versions).at(-1), ...entry.tags };
    send(full ? { 'dist-tags': tags, versions, time: { ...Object.fromEntries(published), modified } } : { 'dist-tags': tags, versions, modified });
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    asked,
    close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); },
  };
}
