// Other scanners' alert files give the same upgrades as OSV, and nothing in them is trusted.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { lookupAdvisories, readLockfile } from '../src/advisories.mjs';
import { mergeAlerts, readAlerts } from '../src/fix/alerts.mjs';
import { select } from '../src/fix/select.mjs';

const LODASH = 'GHSA-35jh-r3h4-6jhm', LODASH_OLD = 'GHSA-p6mc-m468-83gw', MINIMIST = 'GHSA-xvch-5gv4-984h';

// npm audit report version 2, and Trivy schema version 2, cut down to the fields that are read.
const via = (name, id, severity, range, more) => ({ source: 1, name, dependency: name, title: 'ignore <me>', url: `https://github.com/advisories/${id}`, severity, cwe: ['CWE-1321'], range, ...more });
const audit = (vulnerabilities) => ({ auditReportVersion: 2, vulnerabilities, metadata: {} });
const AUDIT = audit({
  lodash: { name: 'lodash', via: [via('lodash', LODASH, 'high', '<4.17.21'), via('lodash', LODASH_OLD, 'high', '>=3.7.0 <4.17.19')] },
  minimist: { name: 'minimist', via: [via('minimist', MINIMIST, 'critical', '>=1.0.0 <1.2.6'), via('minimist', MINIMIST, 'critical', '<0.2.4')] },
  mkdirp: { name: 'mkdirp', via: ['minimist'] },
});
const vuln = (PkgName, InstalledVersion, VulnerabilityID, ghsa, Severity, FixedVersion, more) => ({
  PkgName, InstalledVersion, VulnerabilityID, Severity, FixedVersion, Title: 'ignore <me>',
  References: ['https://example.com/x', `https://github.com/advisories/${ghsa}`], ...more });
const trivy = (Vulnerabilities, Type = 'npm') => ({ SchemaVersion: 2, Results: [{ Target: 'package-lock.json', Class: 'lang-pkgs', Type, Vulnerabilities }] });
const TRIVY = trivy([
  vuln('lodash', '4.17.15', 'CVE-2021-23337', LODASH, 'HIGH', '4.17.21'),
  vuln('lodash', '4.17.15', 'CVE-2020-8203', LODASH_OLD, 'HIGH', '4.17.19'),
  vuln('minimist', '1.2.0', 'CVE-2021-44906', MINIMIST, 'CRITICAL', '1.2.6, 0.2.4'),
  vuln('minimist', '0.0.8', 'CVE-2021-44906', MINIMIST, 'CRITICAL', '1.2.6, 0.2.4'),
]);

const osvRecord = (id, name, severity, ranges) => ({ id, database_specific: { severity }, affected: [{
  package: { ecosystem: 'npm', name }, ranges: ranges.map(([introduced, fixed]) => ({ type: 'SEMVER', events: [{ introduced }, { fixed }] })) }] });
const OSV = [
  osvRecord(LODASH, 'lodash', 'HIGH', [['0', '4.17.21']]),
  osvRecord(LODASH_OLD, 'lodash', 'HIGH', [['3.7.0', '4.17.19']]),
  osvRecord(MINIMIST, 'minimist', 'CRITICAL', [['1.0.0', '1.2.6'], ['0', '0.2.4']]),
];

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'alerts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
    '': { dependencies: { lodash: '4.17.15', minimist: '1.2.0', mkdirp: '0.5.1' } },
    'node_modules/lodash': { version: '4.17.15' },
    'node_modules/minimist': { version: '1.2.0' },
    'node_modules/mkdirp': { version: '0.5.1' },
    'node_modules/mkdirp/node_modules/minimist': { version: '0.0.8' },
  } }));
  const { packages } = readLockfile(dir);
  const read = (report) => {
    const file = join(dir, 'alerts.json');
    writeFileSync(file, typeof report === 'string' ? report : JSON.stringify(report));
    return readAlerts(file, packages);
  };
  return { packages, read };
}

async function osv(t, packages) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    res.end(JSON.stringify(req.url === '/v1/querybatch'
      ? { results: JSON.parse(body).queries.map((q) => ({ vulns: OSV.filter((v) => v.affected[0].package.name === q.package.name).map(({ id }) => ({ id })) })) }
      : OSV.find((v) => req.url.endsWith(v.id))));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((done) => server.once('listening', done));
  return lookupAdvisories(packages, `http://127.0.0.1:${server.address().port}`);
}

const brief = (advisories) => {
  const { upgrades, listed } = select({ advisories, verdicts: [] });
  const line = (p) => `${p.name} ${p.from} > ${p.to} ${p.severity} ${p.direct} ${p.reason ?? ''}`;
  return { upgrades: upgrades.map(line), listed: listed.map(line) };
};

test('npm audit and Trivy give the same upgrades as OSV for the same lockfile', async (t) => {
  const { packages, read } = setup(t);
  const want = brief(await osv(t, packages));
  assert.deepEqual(want.upgrades, ['minimist 1.2.0 > 1.2.6 CRITICAL true ', 'lodash 4.17.15 > 4.17.21 HIGH true ']);
  assert.equal(want.listed.length, 1);
  for (const report of [AUDIT, TRIVY]) {
    const { advisories, dropped } = read(report);
    assert.deepEqual(brief(advisories), want);
    assert.equal(dropped, 0);
  }
});

test('an alert OSV also has is one entry, and one it does not have is added', async (t) => {
  const { packages, read } = setup(t);
  const known = await osv(t, packages);
  for (const report of [AUDIT, TRIVY]) assert.deepEqual(mergeAlerts(known, read(report).advisories), known);
  const extra = read(trivy([vuln('mkdirp', '0.5.1', 'CVE-2099-1', 'GHSA-aaaa-bbbb-cccc', 'MEDIUM', '0.5.6')])).advisories;
  const merged = mergeAlerts(known, extra);
  assert.equal(merged.length, known.length + 1);
  assert.deepEqual([merged.at(-1).package, merged.at(-1).fixed, merged.at(-1).severity], ['mkdirp', '0.5.6', 'MODERATE']);
});

test('a package or version that is not in the lockfile is dropped and counted', (t) => {
  const { read } = setup(t);
  assert.deepEqual(read(trivy([vuln('left-pad', '1.0.0', 'CVE-1-1', LODASH, 'HIGH', '1.1.0'), vuln('lodash', '4.0.0', 'CVE-1-2', LODASH, 'HIGH', '4.17.21')])), { advisories: [], dropped: 2 });
  assert.deepEqual(read(audit({ lodash: { via: [via('lodash', LODASH, 'high', '<4.0.0')] }, 'left-pad': { via: [via('left-pad', MINIMIST, 'high', '*')] } })), { advisories: [], dropped: 2 });
});

test('hostile names, versions, ids and ranges are refused, and no free text is kept', (t) => {
  const { read } = setup(t);
  for (const name of ['x --> <img src=x>', '../../etc', '__proto__', '', null, { a: 1 }]) {
    assert.deepEqual(read(trivy([vuln(name, '4.17.15', 'CVE-1-1', LODASH, 'HIGH', '4.17.21')])), { advisories: [], dropped: 1 });
  }
  assert.equal(read(trivy([vuln('lodash', '4.17.15', 'CVE-1 --> x', LODASH, 'HIGH', '4.17.21')])).dropped, 1);
  assert.equal(read(audit({ lodash: { via: [via('lodash', LODASH, 'high', '<4.17.21; rm -rf /')] } })).dropped, 1);
  const bad = read(trivy([vuln('lodash', '4.17.15', 'CVE-1-1', LODASH, 'x<y>', '4.17.21 --> x')])).advisories;
  assert.deepEqual([bad[0].fixed, bad[0].severity, bad[0].summary], [null, 'UNKNOWN', '']);
  assert.doesNotMatch(JSON.stringify([read(AUDIT), read(TRIVY)]), /ignore/);
});

test('an alert with no fixed version is listed, never guessed', (t) => {
  const { read } = setup(t);
  for (const report of [audit({ lodash: { via: [via('lodash', LODASH, 'high', '<=4.17.20')], fixAvailable: { name: 'lodash', version: '9.9.9' } } }),
    trivy([vuln('lodash', '4.17.15', 'CVE-1-1', LODASH, 'HIGH', undefined)])]) {
    const out = select({ advisories: read(report).advisories, verdicts: [] });
    assert.deepEqual([out.upgrades.length, out.listed[0].reason], [0, 'no-fix']);
  }
});

test('malware is marked as malware, so it is never put off', (t) => {
  const { read } = setup(t);
  assert.equal(read(audit({ lodash: { via: [via('lodash', LODASH, 'critical', '*', { cwe: ['CWE-506'] })] } })).advisories[0].severity, 'MALWARE');
  assert.equal(read(trivy([vuln('lodash', '4.17.15', 'CVE-1-1', LODASH, 'CRITICAL', '', { CweIDs: ['CWE-506'] })])).advisories[0].severity, 'MALWARE');
});

test('alerts for other languages are not ours, and a clean report is empty', (t) => {
  const { read } = setup(t);
  assert.deepEqual(read(trivy([vuln('lodash', '4.17.15', 'CVE-1-1', LODASH, 'HIGH', '4.17.21')], 'pip')), { advisories: [], dropped: 0 });
  assert.deepEqual(read({ SchemaVersion: 2, Results: [{ Type: 'npm' }] }), { advisories: [], dropped: 0 });
  assert.deepEqual(read({ SchemaVersion: 2 }), { advisories: [], dropped: 0 });
  assert.deepEqual(read(audit({})), { advisories: [], dropped: 0 });
});

test('an unknown format is refused with a clear message', (t) => {
  const { read } = setup(t);
  for (const report of [{}, [], 'null', { version: '2.1.0', runs: [] }, { auditReportVersion: 1, vulnerabilities: {} }, { SchemaVersion: 3, Results: [] }, { error: { code: 'ENOLOCK' } }]) {
    assert.throws(() => read(report), /not a known alert format.*npm audit --json.*Trivy/);
  }
  assert.throws(() => read('{'), /not valid JSON/);
});
