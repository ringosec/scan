// A rule's message opens with an emoji, a score and compliance names. The score belongs to the kind of bug and nobody
// checked the code against a standard, so only this is kept: what is wrong, the fix, the CWE number and the link.
const RULE_MESSAGE = /^\S+ (CWE-\d+)(?: OWASP:\S+)?(?: CVSS:[\d.]+)? \| (.+) \| \w+(?: \[[^\]\n]*\])?(\n\s*Fix: .+) \| (\S+)$/s;

// For eval() and new Function() the rule guesses a fix from the code, and the guess is often wrong. This is true for all of them.
const EVAL_RULE = 'node-security/detect-eval-with-expression';
const EVAL_ADVICE = 'This call runs a string as code: whoever controls the string controls this program\n   Fix: Remove it. Read data with JSON.parse(), and a property with obj[key]';

// A message in any other shape is returned as it is: no text is lost.
export const plainFinding = (message, rule) => message.replace(RULE_MESSAGE, (_, cwe, wrong, fix, link) =>
  `${rule === EVAL_RULE && cwe === 'CWE-95' ? EVAL_ADVICE : wrong + fix} | ${cwe} | ${link}`);
