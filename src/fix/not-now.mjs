// The repo's own list of packages to leave out of the fix PR until a date: .github/ringosec-not-now.json.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';

const FILE = '.github/ringosec-not-now.json';
const DAY = 86_400_000;
const MAX_DAYS = 180;

// The line each item of a JSON list starts on. JSON.parse has already accepted the text.
function itemLines(text) {
  const lines = [];
  let depth = 0, next = false;
  for (const { 0: token, index } of text.matchAll(/"(?:\\.|[^"\\])*"|[^\s"]/g)) {
    if (next && depth === 1 && token !== ']') lines.push(text.slice(0, index).split('\n').length);
    next = depth === 1 && token === ',';
    if ('[{'.includes(token)) next = ++depth === 1;
    else if (']}'.includes(token)) depth--;
  }
  return lines;
}

// Node names no position for an unexpected token: then it is the first line at which the text fails that way.
function badLine(text, { message }) {
  const at = /at position (\d+)/.exec(message)?.[1];
  if (at) return text.slice(0, Number(at)).split('\n').length;
  const lines = text.split('\n');
  return 1 + lines.findIndex((_, i) => {
    try {
      JSON.parse(lines.slice(0, i + 1).join('\n'));
    } catch (error) {
      return error.message.startsWith('Unexpected token');
    }
    return false;
  });
}

/**
 * The packages that wait today, by name. Throws on anything it cannot read as meant: a skip must not be
 * lost, or last, in silence.
 * @returns {Map<string, {reason: string, until: string}>}
 */
export function readNotNow(repo, now = new Date()) {
  const path = join(repo, FILE);
  if (!existsSync(path)) return new Map();
  if (!realpathSync(path).startsWith(realpathSync(repo) + sep)) throw new Error(`${FILE} is outside the repo`);
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  const fail = (line, why) => { throw new Error(`${FILE}${line ? ` line ${line}` : ''}: ${why}`); };
  let list;
  try {
    list = JSON.parse(text);
  } catch (error) {
    fail(badLine(text, error), 'not valid JSON');
  }
  if (!Array.isArray(list)) fail(1, 'not a list of {package, reason, until}');

  const lines = itemLines(text), seen = new Set(), active = new Map();
  const today = now.toISOString().slice(0, 10);
  const filled = (v) => typeof v === 'string' && v.trim() !== '';
  list.forEach((item, i) => {
    const { package: name, reason, until } = item ?? {};
    if (!filled(name)) fail(lines[i], '"package" is missing');
    if (seen.has(name)) fail(lines[i], 'this package is listed twice');
    if (!filled(reason)) fail(lines[i], '"reason" is missing');
    const date = /^\d{4}-\d\d-\d\d$/.test(until) ? new Date(until) : new Date(NaN);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== until) fail(lines[i], '"until" must be a date like 2027-01-31');
    if (date - new Date(today) > MAX_DAYS * DAY) fail(lines[i], `"until" is more than ${MAX_DAYS} days away`);
    seen.add(name);
    if (today < until) active.set(name, { reason, until });
  });
  return active;
}
