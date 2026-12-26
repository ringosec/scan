// A rule's message opens with an emoji, a score and compliance names. The score belongs to the kind of bug and nobody
// checked the code against a standard, so only this is kept: what is wrong, the fix, the CWE number and the link.
const RULE_MESSAGE = /^\S+ (CWE-\d+)(?: OWASP:\S+)?(?: CVSS:[\d.]+)? \| (.+) \| \w+(?: \[[^\]\n]*\])?(\n\s*Fix: .+) \| (\S+)$/s;

// A message in any other shape is returned as it is: no text is lost.
export const plainFinding = (message) => message.replace(RULE_MESSAGE, (_, cwe, wrong, fix, link) => `${wrong}${fix} | ${cwe} | ${link}`);
