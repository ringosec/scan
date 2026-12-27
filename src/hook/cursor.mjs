// Cursor's beforeShellExecution hook: its JSON on stdin, at most one JSON answer on stdout, always exit 0.
// No output means no opinion. Cursor blocks on malformed JSON, so nothing else may be printed.
import { lookupAdvisories } from '../advisories.mjs';
import { decide } from './decide.mjs';
import { parse } from './parse.mjs';

// Exit once the answer is written: a request still in flight can outlive the deadline.
const answer = (permission, text) => process.stdout.write(
  JSON.stringify({ permission, user_message: text, agent_message: text }), () => process.exit(0));

// The error is never printed: it may hold untrusted input.
const failed = () => answer('allow', 'Ringo Security: not checked: the hook failed');

async function main() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { command, cwd, workspace_roots: roots } = JSON.parse(input);
  if (typeof command !== 'string') throw new TypeError('no command');
  const parsed = parse(command, cwd || roots?.[0]);
  if (!parsed.packages.length && !parsed.locks.length && !parsed.other && !parsed.unnamed && !parsed.variable) process.exit(0);
  // The options must pass through: without `partial`, one failed detail request hides a malware hit.
  const out = await decide(parsed, { lookup: (packages, options) => lookupAdvisories(packages, undefined, options) });
  if (!out) process.exit(0);
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  if (reason) answer('deny', reason);
  else answer('allow', out.systemMessage);
}

process.stdout.on('error', () => process.exit(0));
process.on('uncaughtException', failed);
main().catch(failed);
