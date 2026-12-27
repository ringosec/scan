// The PreToolUse hook: hook JSON on stdin, at most one JSON answer on stdout, always exit 0.
import { lookupAdvisories } from '../advisories.mjs';
import { decide } from './decide.mjs';
import { parse } from './parse.mjs';

// Exit once the answer is written: a request still in flight can outlive the deadline.
const answer = (out) => (out ? process.stdout.write(JSON.stringify(out), () => process.exit(0)) : process.exit(0));

// The error is never printed: it may hold untrusted input.
function failed() {
  const text = 'Ringo Security: not checked: the hook failed';
  answer({ systemMessage: text, hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } });
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { tool_input: { command }, cwd } = JSON.parse(input);
  if (typeof command !== 'string') throw new TypeError('no command');
  const parsed = parse(command, cwd);
  if (!parsed.packages.length && !parsed.locks.length && !parsed.other && !parsed.unnamed && !parsed.variable) return answer(null);
  // The options must pass through: without `partial`, one failed detail request hides a malware hit.
  answer(await decide(parsed, { lookup: (packages, options) => lookupAdvisories(packages, undefined, options) }));
}

process.stdout.on('error', () => process.exit(0));
process.on('uncaughtException', failed);
main().catch(failed);
