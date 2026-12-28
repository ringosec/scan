// A command typed wrong gets a short answer, so the reason does not scroll away above the whole help.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const run = (...args) => spawnSync('node', [resolve('src/cli.mjs'), ...args], { encoding: 'utf8' });
const ALL = 'the commands are scan, new, done, were-we-hit and init';
const HELP = 'ringosec --help shows them all\n';

function answers(args, stderr) {
  const r = run(...args);
  assert.equal(r.stderr, stderr, args.join(' '));
  assert.equal(r.stdout, '');
  assert.equal(r.status, 2);
}

test('an unknown command is answered in two lines', () => {
  answers(['scna'], `ringosec: unknown command "scna": ${ALL}\n${HELP}`);
  answers(['report', '--month', '12'], `ringosec: unknown command "report": ${ALL}\n${HELP}`);
});

test('fix points to the weekly fix', () => {
  answers(['fix'], `ringosec: unknown command "fix": ${ALL}. For the weekly fix run \`ringosec init --fix\`\n${HELP}`);
});

test('control characters in the word are not printed', () => {
  answers(['sc\u001b\nan'], `ringosec: unknown command "sc an": ${ALL}\n${HELP}`);
});

test('a known command written wrong gets its reason and its own usage line', () => {
  answers(['new', '--json'], 'ringosec: expected: new [path] [--base <ref>]\n\nusage: ringosec new [path] [--base <ref>]\n');
  answers(['scan', '--base', 'main'], 'ringosec: --base goes with new: ringosec new [path] [--base <ref>]\n\nusage: ringosec scan [path] [--json] [--sarif <file>]\n');
  answers(['init', 'a', 'b'], 'ringosec: init takes one path\n\nusage: ringosec init [path] [--fix]\n');
  for (const [command, ...args] of [['were-we-hit', '--json'], ['new', '--base']]) {
    const r = run(command, ...args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, new RegExp(`^ringosec: [^]+\\n\\nusage: ringosec ${command} [^\\n]+\\n$`));
  }
});

test('--help is the whole text, whatever the command', () => {
  for (const args of [['--help'], ['scna', '-h']]) assert.match(run(...args).stdout, /^usage: ringosec scan[^]*weekly pull request/);
});
