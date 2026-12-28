// A rule's message opens with an emoji, a score and compliance names. The score belongs to the kind of bug and nobody
// checked the code against a standard, so only this is kept: what is wrong, the fix, the CWE number and the link.
const RULE_MESSAGE = /^\S+ (CWE-\d+)(?: OWASP:\S+)?(?: CVSS:[\d.]+)? \| (.+) \| \w+(?: \[[^\]\n]*\])?(\n\s*Fix: .+) \| (\S+)$/s;

// The rule's own text is replaced where it is wrong for what the scan reports.
const ADVICE = {
  // The rule guesses a fix from the code, and the guess is often wrong. This is true for every eval() and new Function().
  'node-security/detect-eval-with-expression CWE-95': 'This call runs a string as code: whoever controls the string controls this program\n   Fix: Remove it. Read data with JSON.parse(), and a property with obj[key]',
  // The rule calls itself a guess by name. With the options the scan uses, it reports only an address it traced to the request.
  'node-security/no-ssrf CWE-918': 'The address of this HTTP call comes from the request: a caller can make this server open other addresses, also internal ones\n   Fix: Compare the host with a fixed list before the call, and do not follow a redirect without the same check',
};

// A message in any other shape is returned as it is: no text is lost.
export const plainFinding = (message, rule) => message.replace(RULE_MESSAGE, (_, cwe, wrong, fix, link) =>
  `${ADVICE[`${rule} ${cwe}`] ?? wrong + fix} | ${cwe} | ${link}`);
