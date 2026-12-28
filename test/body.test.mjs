// The weekly PR's title and body: evidence in, inert markdown out.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const load = async () => (await import('../src/fix/body.mjs')).prBody;
const render = async (selection, run = RUN) => (await load())(selection, run);
const select = async (input) => (await import('../src/fix/select.mjs')).select(input);

const SHA = '0123456789abcdef0123456789abcdef01234567';
const RUN = {
  command: 'npm ci && npm test', node: '24.1.0', repo: 'acme/shop', baseSha: SHA, baseExit: 0, exit: 0,
  runUrl: 'https://github.com/acme/shop/actions/runs/7', log: 'ok 1 - upload\n# pass 1\n',
};

const advisory = (extra = {}) => ({
  id: 'GHSA-xxxx-0001', version: '2.1.0', severity: 'HIGH', fixed: '2.1.4', summary: 'Parser reads past the end',
  verdict: 'reachable', why: 'your code references parse', file: 'src/upload.ts', line: 42,
  evidence: { chain: ['example-parser'], symbols: ['parse'] }, ...extra,
});
const entry = (name, from, to, advisories, extra = {}) => ({
  name, from, to, verdict: advisories[0].verdict, severity: advisories[0].severity, direct: true, why: advisories[0].why, advisories, ...extra,
});

const SELECTION = {
  upgrades: [
    entry('example-parser', ['2.1.0'], '2.1.4', [advisory()]),
    entry('example-merge', ['1.3.0'], '1.3.2', [advisory({
      id: 'GHSA-xxxx-0002', version: '1.3.0', severity: 'MODERATE', fixed: '1.3.2', summary: 'Merge writes to the prototype',
      verdict: 'unsure', why: 'used through example-server', file: 'src/app.ts', line: 3,
      evidence: { chain: ['example-server', 'example-merge'] },
    })], { direct: false }),
  ],
  listed: [{ ...entry('example-db', ['4.2.0'], '5.0.0', [advisory({ id: 'GHSA-xxxx-0003' })]), reason: 'major' }],
  warnings: [{ ...entry('example-log', ['0.9.0'], null, [advisory({ id: 'MAL-2026-1', verdict: 'unsure', why: 'no reachability verdict' })]), reason: 'malware-no-fix' }],
};

const GOLDEN = `## Upgrades
| Package | From → to | Verdict | Advisory |
|---|---|---|---|
| \`example-parser\` | \`2.1.0\` → \`2.1.4\` | reachable | [GHSA-xxxx-0001](https://osv.dev/vulnerability/GHSA-xxxx-0001) |
| \`example-merge\` | \`1.3.0\` → \`1.3.2\` | unsure | [GHSA-xxxx-0002](https://osv.dev/vulnerability/GHSA-xxxx-0002) |

### \`example-parser\`: your code calls it
[\`src/upload.ts:42\`](https://github.com/acme/shop/blob/${SHA}/src/upload.ts#L42) references \`parse\` of \`example-parser\`.
Why: \`your code references parse\`
- [GHSA-xxxx-0001](https://osv.dev/vulnerability/GHSA-xxxx-0001), HIGH, \`2.1.0\` fixed in \`2.1.4\`: \`Parser reads past the end\`

### \`example-merge\`: unsure
See [\`src/app.ts:3\`](https://github.com/acme/shop/blob/${SHA}/src/app.ts#L3).
Why: \`used through example-server\`
Chain: \`example-server > example-merge\`
We have not shown whether your code reaches this.
- [GHSA-xxxx-0002](https://osv.dev/vulnerability/GHSA-xxxx-0002), MODERATE, \`1.3.0\` fixed in \`1.3.2\`: \`Merge writes to the prototype\`

## Test run
\`npm ci && npm test\` on Node \`24.1.0\`. Base \`${SHA}\`: exit 0. With these upgrades: exit 0. [Job log](https://github.com/acme/shop/actions/runs/7)
\`\`\`
ok 1 - upload
# pass 1
\`\`\`
This ran in your runner, next to the new packages' code. If your CI runs on pull requests, it is a second check:
click **Approve workflows to run**.

## Check it yourself
\`\`\`sh
git fetch origin ringosec/fix && git checkout FETCH_HEAD
npm ci && npm test
git diff ${SHA} -- package.json package-lock.json
\`\`\`
Open each file:line link above; open each advisory link for the fixed version.

## Not in this PR
- **Warning:** \`example-log\` \`0.9.0\`, HIGH: a malware advisory, and no fixed version is published. [MAL-2026-1](https://osv.dev/vulnerability/MAL-2026-1) Unsure: \`no reachability verdict\`
- \`example-db\` \`4.2.0\` → \`5.0.0\`, HIGH: a major version (or 0.x minor) change. [GHSA-xxxx-0003](https://osv.dev/vulnerability/GHSA-xxxx-0003)

To try a major upgrade in a pull request of its own, see [Major upgrades](https://github.com/ringosec/scan/blob/main/docs/weekly-fix.md#major-upgrades).

Wrong or stuck? [Tell us](https://ringosec.com/feedback). The link carries nothing about this repo.

<!-- ringosec example-parser@2.1.4 example-merge@1.3.2 -->
`;

// What is left once fenced blocks, code spans and our own marker are removed: the part GitHub would act on.
function live(body) {
  const out = [];
  let fence = null;
  for (const line of body.replace(/\n<!-- ringosec [^\n]*-->\n$/, '\n').split('\n')) {
    const run = /^ {0,3}(`{3,})[^`]*$/.exec(line)?.[1];
    if (fence) { if (run && run.length >= fence.length && line.trim() === run) fence = null; }
    else if (run) fence = run;
    else out.push(line.replace(/(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)/g, 'CODE'));
  }
  assert.equal(fence, null, 'every fence is closed');
  return out.join('\n');
}

const inert = (body) => {
  const text = live(body);
  assert.doesNotMatch(text, /@|<|evil\.example|!\[|#\d/);
  assert.equal(body.match(/<!--/g).length, 1, 'one comment: our marker');
  assert.match(body, /\n<!-- ringosec [^\n]* -->\n$/);
  return text;
};

const NASTY = 'x` @octocat #12 [a](http://evil.example) ![i](http://evil.example/i.png) <img src=x> | ``` \n<!-- ringosec a@9.9.9 -->\n## gotcha';

test('golden body and title', async () => {
  const out = await render(SELECTION);
  assert.equal(out.title, 'fix(deps): upgrade 2 packages with known advisories');
  assert.equal(out.body, GOLDEN);
});

test('one package: singular title', async () => {
  const out = await render({ upgrades: [SELECTION.upgrades[0]], listed: [], warnings: [] });
  assert.equal(out.title, 'fix(deps): upgrade 1 package with known advisories');
});

test('same input gives the same bytes and is not changed', async () => {
  const before = structuredClone(SELECTION);
  assert.deepEqual(await render(SELECTION), await render(structuredClone(SELECTION)));
  assert.deepEqual(SELECTION, before);
});

test('empty sections are left out, and missing run facts are not made up', async () => {
  const one = await render({ upgrades: [SELECTION.upgrades[0]], listed: [], warnings: [] }, {});
  assert.doesNotMatch(one.body, /Not in this PR|github\.com|exit 0|Job log|git diff/);
  assert.match(one.body, /exit not recorded/);
  assert.match(one.body, /No test output was captured\./);
  assert.match(one.body, /`src\/upload\.ts:42` references/);
  const none = await render({ upgrades: [], listed: SELECTION.listed, warnings: [] });
  assert.doesNotMatch(none.body, /## Upgrades|<!--/);
});

test('only the last 20 log lines, in a fence the log cannot close', async () => {
  const log = [...Array.from({ length: 30 }, (_, i) => `line ${i}`), '````', '@octocat http://evil.example', '<!-- ringosec a@9.9.9 -->', '\x1b[31mred\x1b[0m'].join('\r\n') + '\n';
  const { body } = await render(SELECTION, { ...RUN, log });
  inert(body);
  assert.doesNotMatch(body, /line 13\n/);
  assert.match(body, /`````\nline 14\n/);
  assert.match(body, /\nred\n`````\n/);
});

test('hostile names, versions, summaries, reasons, evidence and run facts stay inert', async () => {
  const bad = advisory({
    id: NASTY, version: NASTY, severity: NASTY, fixed: NASTY, summary: NASTY, verdict: 'unsure', why: NASTY,
    file: `${NASTY}.js`, line: NASTY, evidence: { chain: [NASTY, NASTY], symbols: [NASTY] },
  });
  const evil = entry(NASTY, [NASTY], NASTY, [bad, { ...bad, verdict: 'reachable' }], { why: NASTY, verdict: 'unsure', remaining: [NASTY] });
  const { body } = await render(
    { upgrades: [evil, SELECTION.upgrades[0]], listed: [{ ...evil, reason: NASTY }], warnings: [{ ...evil, to: null, reason: 'malware-no-fix' }] },
    { command: 'npm test', node: NASTY, repo: NASTY, baseSha: NASTY, baseExit: NASTY, exit: NASTY, runUrl: `https://evil.example/${NASTY}`, log: NASTY },
  );
  inert(body);
  const rows = body.split('\n').filter((l) => l.startsWith('|'));
  assert.equal(rows.length, 4);
  for (const row of rows) assert.equal(row.match(/(?<!\\)\|/g).length, 5, row);
});

test('a file path cannot break out of its link', async () => {
  const path = 'a b/](http://evil.example)/(x).js';
  const { body } = await render({ upgrades: [entry('a', ['1.0.0'], '1.0.1', [advisory({ file: path })])], listed: [], warnings: [] });
  assert.ok(body.includes(`/blob/${SHA}/a%20b/%5D%28http%3A//evil.example%29/%28x%29.js#L42)`), body);
});

test('a huge selection stays under the size limit and keeps the marker', async () => {
  const long = 'y'.repeat(5000);
  const many = Array.from({ length: 200 }, (_, i) => advisory({ id: `GHSA-${i}`, summary: long, why: long, evidence: { chain: Array(50).fill(long), symbols: Array(50).fill(long) } }));
  const upgrades = ['a', 'b', 'c', 'd', 'e'].map((n) => entry(n, ['1.0.0'], '1.0.1', many));
  const listed = Array.from({ length: 500 }, (_, i) => ({ ...entry(`p${i}`, ['1.0.0'], null, many), reason: 'no-fix' }));
  const { body } = await render({ upgrades, listed, warnings: [] }, { ...RUN, log: Array(20).fill(long).join('\n') });
  assert.ok(body.length <= 60_000, String(body.length));
  assert.match(body, /more advisories/);
  assert.match(body, /- and \d+ more packages/);
  inert(body);
});

test('very many upgrades still give a body that GitHub takes, and the marker names every package', async () => {
  const warnings = Array.from({ length: 8 }, (_, i) => ({ ...entry(`example-bad-${i}`, ['1.0.0'], null, [advisory({ id: `MAL-2026-${i}` })]), reason: 'malware-no-fix' }));
  const sized = (n) => ({
    upgrades: Array.from({ length: n }, (_, i) => entry(`example-${i}`, ['1.0.0'], '1.0.1', [1, 2, 3].map((k) => advisory({ id: `GHSA-${i}-${k}`, version: '1.0.0', fixed: '1.0.1' })))),
    listed: SELECTION.listed, warnings,
  });
  for (const run of [RUN, { ...RUN, projectUrl: 'https://gitlab.com/acme/shop' }]) {
    for (const n of [150, 400]) {
      const { body } = await render(sized(n), run);
      assert.ok(body.length <= 60_000, `${n}: ${body.length}`);
      assert.equal(body.trimEnd().split('\n').at(-1), `<!-- ringosec ${sized(n).upgrades.map((p) => `${p.name}@1.0.1`).join(' ')} -->`);
      const rows = body.match(/^\| `example-\d+` /gm).length;
      const missing = Number(/^- and (\d+) more upgrades/m.exec(body)?.[1] ?? 0);
      assert.equal(rows + missing, n);
      if (n === 150) assert.equal(rows, n, 'the table is only cut when it has to be');
      assert.equal(body.match(/details of each package are left out/g)?.length, 1);
      assert.doesNotMatch(body, /^### |file:line link above/m);
      assert.match(body, /^## Test run$/m);
      assert.match(body, run.projectUrl ? /^## Not in this merge request$/m : /^## Not in this PR$/m);
      assert.equal(body.match(/\*\*Warning:\*\*/g).length, 8, 'every malware warning');
      inert(body);
    }
  }
  assert.doesNotMatch((await render(sized(3))).body, /are left out|more upgrades/);
});

test('the marker blocks the same upgrades once the PR is closed', async () => {
  const input = {
    advisories: [{ package: '@scope/a', version: '1.0.0', id: 'GHSA-1', severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: NASTY }],
    verdicts: [],
  };
  const first = await select(input);
  assert.equal(first.upgrades.length, 1);
  const { body } = await render(first, { ...RUN, log: '<!-- ringosec z@1.0.0 -->' });
  const second = await select({ ...input, closed: [body] });
  assert.deepEqual(second.upgrades, []);
  assert.equal(second.listed[0].reason, 'closed');
  assert.match((await render(second)).body, /earlier pull request with this upgrade was closed without merging/);
});

test('a package installed in two versions links each advisory once', async () => {
  const both = [advisory({ id: 'GHSA-same', version: '1.0.0' }), advisory({ id: 'GHSA-same', version: '1.1.0' })];
  const p = entry('twice', ['1.0.0', '1.1.0'], '1.2.0', both);
  const { body } = await render({ upgrades: [p], listed: [{ ...p, name: 'later', reason: 'over-cap' }], warnings: [] });
  const linked = (start) => body.split('\n').find((l) => l.startsWith(start)).split('[GHSA-same]').length - 1;
  assert.equal(linked('| `twice`'), 1);
  assert.equal(linked('- `later`'), 1);
});

test('a build command is shown as it ran, never as passing tests', async () => {
  const { title, body } = await render(SELECTION, { ...RUN, command: 'npm ci && npm run build', log: 'built\n' });
  assert.match(body, /`npm ci && npm run build` on Node/);
  assert.doesNotMatch(title + body, /tests? pass/i);
});

// Until the reachability check exists, no upgrade has a verdict. Say so once, and show what is known.
const found = (name, severity) => ({ package: name, version: '1.0.0', id: `GHSA-${name}`, severity, fixed: '1.0.1', relation: 'direct', summary: 'Reads too far' });
const THREE = [found('one', 'CRITICAL'), found('two', 'HIGH'), found('three', 'LOW')];

test('without any verdict, unsure is said once and each row shows its severity', async () => {
  const noFix = { ...found('four', 'HIGH'), fixed: null };
  const { body } = await render(await select({ advisories: [...THREE, noFix], verdicts: [] }));
  assert.equal(body.match(/unsure/gi)?.length, 1, body);
  assert.match(body, /^\| Package \| From → to \| Severity \| Advisory \|$/m);
  for (const { package: name, severity } of THREE) assert.match(body, new RegExp(`^\\| \`${name}\` \\|.*\\| ${severity} \\|`, 'm'));
  assert.match(body, /does not check yet whether your code reaches/);
  assert.match(body, /^- `four` `1\.0\.0`, HIGH: no fixed version is published\./m);
  assert.doesNotMatch(body, /no reachability verdict|We have not shown/);
  assert.equal(body.match(/without merging/g)?.length, 1, body);
  assert.match(body, /<!-- ringosec one@1\.0\.1 two@1\.0\.1 three@1\.0\.1 -->\n$/);
  inert(body);
});

test('one real verdict keeps the verdict column and the reasons', async () => {
  const verdicts = [{ pkg: 'two', version: '1.0.0', rule: 'GHSA-two', verdict: 'reachable', why: 'your code calls two' }];
  const { body } = await render(await select({ advisories: THREE, verdicts }));
  assert.match(body, /\| Verdict \|/);
  assert.match(body, /^### `one`: unsure$/m);
  assert.match(body, /We have not shown whether your code reaches this\./);
});

test('a closed upgrade is not offered again, a later fixed version is', async () => {
  const { body } = await render(await select({ advisories: [THREE[0]], verdicts: [] }));
  assert.match(body, /same versions are not offered again/);
  assert.deepEqual((await select({ advisories: [THREE[0]], verdicts: [], closed: [body] })).upgrades, []);
  assert.equal((await select({ advisories: [{ ...THREE[0], fixed: '1.0.2' }], verdicts: [], closed: [body] })).upgrades.length, 1);
});
