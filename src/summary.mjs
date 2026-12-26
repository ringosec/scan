// The scan's job summary: GitHub shows at most 10 warnings per step, this lists every finding.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cell } from './fix/body.mjs';

const LIMIT = 900_000; // bytes; GitHub drops a step summary over 1 MiB

/** Does a workflow in this repo already call the weekly fix? */
export function hasWeeklyFix(root) {
  const dir = join(root, '.github/workflows');
  try {
    return readdirSync(dir, { withFileTypes: true }).some((f) => f.isFile() && /\.ya?ml$/.test(f.name)
      && readFileSync(join(dir, f.name), 'utf8').includes('ringosec/scan/.github/workflows/fix.yml'));
  } catch {
    return false;
  }
}

/** What a green run does not cover. The Action makes no request, so it cannot know if there are advisories. */
export function dependencyNote(offerFix) {
  return 'This is for your code only: your dependencies were not checked for known advisories. Run `ringosec scan` to check them.'
    + (offerFix ? ' `ringosec init --fix` sets up a weekly pull request for dependency upgrades.' : '');
}

// File names and messages come from the scanned repo: they only appear inside code spans.
export function scanSummary(findings, note) {
  if (!findings.length) return `### ringosec: 0 findings\n\n${note}\n`;
  const rules = new Map();
  for (const f of findings) rules.set(f.rule, (rules.get(f.rule) ?? 0) + 1);
  const out = [`### ringosec: ${findings.length} finding${findings.length === 1 ? '' : 's'}`, '', '| Rule | Findings |', '| --- | ---: |'];
  for (const [rule, count] of [...rules].sort((a, b) => b[1] - a[1])) out.push(`| ${cell(rule)} | ${count} |`);
  out.push('', '| Where | Rule | Message |', '| --- | --- | --- |');
  let size = Buffer.byteLength(out.join('\n'));
  let shown = 0;
  for (const f of findings) {
    const row = `| ${cell(`${f.file}:${f.line}`, 5000)} | ${cell(f.rule)} | ${cell(f.message, 500)} |`;
    size += Buffer.byteLength(row) + 1;
    if (size > LIMIT) break;
    out.push(row);
    shown++;
  }
  if (shown < findings.length) out.push('', `${findings.length - shown} more did not fit here; the log and \`ringosec.sarif\` have all of them.`);
  if (note) out.push('', note);
  return `${out.join('\n')}\n`;
}
