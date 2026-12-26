// `ringosec init` when ~/.ssh/config names the host of the origin. A fake ssh answers. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const folder = () => { made.push(mkdtempSync(join(tmpdir(), 'ssh-alias-'))); return made.at(-1); };
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

// `ssh` is the body of the fake one, or null for a machine without ssh. `asked` is the arguments it got, one call per line.
function init(origin, ssh, args = ['--fix']) {
  const dir = folder(), bin = folder(), log = join(folder(), 'asked');
  writeFileSync(join(dir, 'package.json'), '{"name":"x","scripts":{"test":"node --test"}}\n');
  writeFileSync(join(dir, 'package-lock.json'), '{"name":"x","lockfileVersion":3,"packages":{"":{"name":"x"}}}\n');
  for (const a of [['init', '-q'], ['add', '-A'], ['remote', 'add', '--', 'origin', origin]]) execFileSync('git', a, { cwd: dir });
  const command = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  command('git', `exec '${realGit}' "$@"`); // so that PATH can leave out the folder of the real ssh
  if (ssh !== null) command('ssh', `echo "$*" >> '${log}'\n${ssh}`);
  const r = spawnSync(process.execPath, [resolve('src/cli.mjs'), 'init', ...args, dir], { encoding: 'utf8', env: { ...process.env, PATH: ssh === null ? bin : `${bin}:/bin` } });
  const wrote = (f) => existsSync(join(dir, '.github/workflows', f));
  return { status: r.status, out: r.stdout + r.stderr, fix: wrote('ringosec-fix.yml'), scan: wrote('ringosec.yml'),
    asked: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
}
const answers = (host) => `echo "user git"; echo "hostname ${host}"; echo "port 22"`;
const refused = (r) => {
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /The weekly fix runs on github\.com only for now, and this repository's origin is elsewhere\./);
  assert.equal(r.fix, false);
};

for (const [origin, alias, host] of [
  ['git@github.com-work:acme/app.git', 'github.com-work', 'github.com'],
  ['work:acme/app.git', 'work', 'ssh.github.com'],
  ['ssh://git@work:22/acme/app.git', 'work', 'github.com'],
]) {
  test(`${origin} is on GitHub when ssh says ${host}`, () => {
    const r = init(origin, answers(host));
    assert.equal(r.status, 0, r.out);
    assert.equal(r.fix, true);
    assert.deepEqual(r.asked, [`-G -- ${alias}`]);
  });
}

test('the scan workflow is written for an alias too', () => {
  const r = init('git@github.com-work:acme/app.git', answers('github.com'), []);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.scan, true);
});

test('another host is still refused', () => {
  refused(init('git@github.acme.io:acme/app.git', answers('github.acme.io')));
  refused(init('git@work:acme/app.git', answers('notgithub.com')));
});

test('without ssh, or when it fails, the answer is as before', () => {
  refused(init('git@github.com-work:acme/app.git', null));
  refused(init('git@github.com-work:acme/app.git', `${answers('github.com')}; exit 255`));
});

test('ssh is not asked about a host that starts with a dash, an https origin or github.com itself', () => {
  for (const origin of ['git@-oProxyCommand=x:acme/app.git', 'ssh://-oProxyCommand=x/acme/app.git', 'https://git.acme.io/acme/app.git']) {
    const r = init(origin, answers('github.com'));
    refused(r);
    assert.deepEqual(r.asked, [], origin);
  }
  const r = init('git@github.com:acme/app.git', answers('elsewhere'));
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.asked, []);
});
