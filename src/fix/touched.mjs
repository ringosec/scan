// Did the test run load a package? Reads the files Node writes when NODE_V8_COVERAGE is set.
// The packages under test could have written them too, so nothing in them is trusted or printed.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export const LIMITS = { files: 5000, file: 64e6, total: 1e9 };

const slashes = (path) => path.replaceAll('\\', '/').replace(/^\/(?=[a-z]:\/)/i, '');
const pathOf = (url) => slashes(url.startsWith('file:') ? decodeURIComponent(new URL(url).pathname) : url);

function rootOf(root) {
  try { return `${slashes(realpathSync(root))}/`; } catch { return `${slashes(root)}/`; }
}

// Node lists the scripts it loaded, not JSON or native files. Finding the entry file runs nothing.
// ponytail: looks at the entry file only; a script package used just for a .json file inside it still says `not seen`.
function onlyData(base, name) {
  try { return /\.(json|node)$/.test(createRequire(`${base}package.json`).resolve(name)); } catch { return false; }
}

/**
 * Per package name:
 * - `ran`: a file of it was loaded. Not that the fixed code in it was executed.
 * - `not seen`: `node --test` wrote complete files for this project, and none lists the package.
 * - `unknown`: anything else.
 * ponytail: only `node --test` can say `not seen`. A process that loads project files outside it
 * (Jest, or a command the tests start) makes that `unknown`; measure a runner before adding it.
 * A process that was killed writes nothing, and that cannot be seen here.
 */
export function touched({ root, coverage, names, limits = LIMITS }) {
  const base = rootOf(root);
  const loaded = new Set();
  let complete = true;
  let tested = false;
  let files = [];
  try { files = readdirSync(coverage).filter((f) => /^coverage-.*\.json$/.test(f)); } catch { complete = false; }
  if (files.length > limits.files) complete = false;

  let left = limits.total;
  for (const file of files.slice(0, limits.files)) {
    try {
      const path = join(coverage, file);
      const stat = lstatSync(path);
      left -= stat.size;
      if (!stat.isFile() || stat.size > limits.file || left < 0) { complete = false; continue; }
      let own = false;
      let runner = false;
      for (const { url } of JSON.parse(readFileSync(path, 'utf8')).result) {
        if (url.startsWith('node:')) { runner ||= url.startsWith('node:internal/test_runner/'); continue; }
        const at = pathOf(url);
        if (!at.startsWith(base)) continue; // npm runs too, and has a node_modules of its own
        const inside = `/${at.slice(base.length)}`.split('/node_modules/');
        if (inside.length === 1) { own = true; continue; }
        const [scope, name] = inside.at(-1).split('/');
        loaded.add(scope.startsWith('@') ? `${scope}/${name}` : scope);
      }
      if (own && runner) tested = true;
      else if (own) complete = false;
    } catch { complete = false; }
  }
  return Object.fromEntries(names.map((name) =>
    [name, loaded.has(name) ? 'ran' : complete && tested && !onlyData(base, name) ? 'not seen' : 'unknown']));
}

/** What try.sh's letters say, per package name. They come from the job that ran the packages: anything odd is no answer. */
export function touchedFrom(letters, upgrades) {
  if (!/^[rnu]+$/.test(letters ?? '') || letters.length !== upgrades.length || letters.endsWith('\n')) return undefined;
  return Object.fromEntries(upgrades.map(({ name }, i) => [name, { r: 'ran', n: 'not seen', u: 'unknown' }[letters[i]]]));
}
