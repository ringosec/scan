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

const NOT_CHECKED = 'This is for your code only: your dependencies were not checked for known advisories.';

/**
 * What a green run does not cover. The Action makes no request, so it cannot know if there are advisories.
 * `folder` is the scanned folder as an argument, empty for the top; `code` formats a command that may hold it.
 */
export function dependencyNote(offerFix, folder, code) {
  const command = (c) => code(folder ? `${c} ${folder}` : c);
  return `${NOT_CHECKED} Run ${command('ringosec scan')} to check them.`
    + (offerFix ? ` ${command('ringosec init --fix')} sets up a weekly pull request for dependency upgrades.` : '');
}

/**
 * The same, with no lockfile at the top that `ringosec scan` reads. `unread` names the top's other lockfiles,
 * `folders` the subfolders with one, `fixes` the commands for those the weekly fix can read.
 * `name` and `code` format text that holds a name from the scanned repo.
 */
export function folderNote({ unread, folders, fixes }, name, code) {
  const list = (all) => `${all.slice(0, 10).map((o) => name(o.folder)).join(', ')}${all.length > 10 ? ` and ${all.length - 10} more folders` : ''}`;
  const readable = folders.filter((o) => o.readable), other = folders.filter((o) => !o.readable);
  return [
    NOT_CHECKED,
    unread.length && `\`ringosec scan\` cannot read ${unread.join(' or ')}.`,
    folders.length && `Lockfiles are in ${list(folders)}.`,
    readable.length && `Run \`ringosec scan <folder>\` on ${other.length ? list(readable) : 'each'} to check them.`,
    other.length && `\`ringosec scan\` cannot read the lockfile in ${list(other)}.`,
    fixes.length && `${fixes.slice(0, 10).map(code).join(', ')} ${fixes.length === 1 ? 'sets' : 'set'} up a weekly pull request for dependency upgrades.`,
  ].filter(Boolean).join(' ');
}

// What the scan left out, in the words the command line, the log and the summary share.
export function skippedText(skipped, folders) {
  if (!skipped) return `${skipped} build output, copied code or fixture files skipped`;
  const more = folders.length > 10 ? ` and ${folders.length - 10} more folders` : '';
  return `${skipped} build output, copied code or fixture file${skipped === 1 ? '' : 's'} skipped, in ${folders.slice(0, 10).join(', ')}${more}`;
}
export function heldBack(files, suppressed, other = {}, submodules = []) {
  const more = submodules.length > 10 ? ` and ${submodules.length - 10} more` : '';
  return [
    suppressed && `${suppressed} finding${suppressed === 1 ? '' : 's'} turned off by inline comments, not listed`,
    !files && 'no JS or TS file was checked',
    ...Object.entries(other).map(([type, n]) => `${n} ${type} file${n === 1 ? ' was' : 's were'} not checked: only JavaScript and TypeScript files are read`),
    submodules.length && `${submodules.length} submodule${submodules.length === 1 ? ' was' : 's were'} not checked: ${submodules.slice(0, 10).join(', ')}${more}`,
  ].filter(Boolean);
}

// Files the scan could not read through: a few by name, then a count.
export function uncheckedNote(names, why) {
  const more = names.length > 10 ? ` and ${names.length - 10} more` : '';
  return names.length && `${names.length} file(s) ${why} and were not checked: ${names.slice(0, 10).map((n) => cell(n)).join(', ')}${more}`;
}

// File names and messages come from the scanned repo: they only appear inside code spans.
export function scanSummary(findings, note, notes = []) {
  if (!findings.length) return `${['### ringosec: 0 findings', ...notes, note].filter(Boolean).join('\n\n')}\n`;
  const rules = new Map();
  for (const f of findings) rules.set(f.rule, (rules.get(f.rule) ?? 0) + 1);
  const out = [`### ringosec: ${findings.length} finding${findings.length === 1 ? '' : 's'}`, ''];
  for (const note of notes) out.push(note, '');
  out.push('| Rule | Findings |', '| --- | ---: |');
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
