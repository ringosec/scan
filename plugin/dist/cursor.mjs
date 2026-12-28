// src/advisories.mjs
import * as fs from "node:fs";
import { join } from "node:path";
var OTHER = ["yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "npm-shrinkwrap.json"];
var ONLY = "only package-lock.json with lockfileVersion 2 or 3 (npm 7+) is read";
var EITHER = "only package-lock.json or npm-shrinkwrap.json with lockfileVersion 2 or 3 (npm 7+), pnpm-lock.yaml with lockfileVersion 9.0 (pnpm 9+) and yarn.lock are read";
var isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
var parseVersion = (v) => {
  const [, core, pre] = /^([^-+]*)(?:-([^+]*))?/.exec(v);
  return [core.split(".").map(Number), pre?.split(".")];
};
function compare(a, b) {
  const [ac, ap] = parseVersion(a), [bc, bp] = parseVersion(b);
  for (let i = 0; i < 3; i++) if ((ac[i] || 0) !== (bc[i] || 0)) return (ac[i] || 0) - (bc[i] || 0);
  if (!ap || !bp) return (ap ? -1 : 0) + (bp ? 1 : 0);
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const x = ap[i], y = bp[i];
    if (x === y) continue;
    if (x === void 0 || y === void 0) return x === void 0 ? -1 : 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return x - y;
    return nx !== ny ? nx ? -1 : 1 : order(x, y);
  }
  return 0;
}
function readLock(dir, file, only) {
  const path = join(dir, file);
  if (!fs.existsSync(path)) {
    const other = OTHER.find((f) => fs.existsSync(join(dir, f)));
    throw new Error(other ? `${other} is not supported; ${only}` : `no package-lock.json in ${dir}; ${only}`);
  }
  let lock;
  try {
    lock = readJson(path);
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
  if (!isObject(lock)) throw new Error(`malformed ${file}: not an object`);
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) throw new Error(`lockfileVersion ${lock.lockfileVersion} is not supported; ${only}`);
  if (!isObject(lock.packages)) throw new Error(`malformed ${file}: "packages" is missing or not an object`);
  return lock.packages;
}
function resolveKey(packages, from, name) {
  const parts = from ? from.split("/") : [];
  for (let i = parts.length; i >= 0; i--) {
    const key = [...parts.slice(0, i), "node_modules", name].join("/");
    if (Object.hasOwn(packages, key)) return key;
  }
}
function bringIn(via, starts, needs, idOf) {
  const from = /* @__PURE__ */ new Map();
  via.as ??= /* @__PURE__ */ new Map();
  for (const [name, node] of starts) {
    from.set(name, [...from.get(name) ?? [], node]);
    const id = idOf(node);
    if (id) via.as.set(id, (via.as.get(id) ?? /* @__PURE__ */ new Set()).add(name));
  }
  for (const [name, nodes] of from) {
    const seen = new Set(nodes);
    for (const node of seen) for (const next of needs(node)) seen.add(next);
    for (const node of seen) {
      const id = idOf(node);
      if (id) via.set(id, (via.get(id) ?? /* @__PURE__ */ new Set()).add(name));
    }
  }
}
var declaredIn = (entry) => ({ ...entry.dependencies, ...entry.devDependencies, ...entry.optionalDependencies, ...entry.peerDependencies });
var urlHost = (url) => {
  try {
    return /^https?:/i.test(url) ? new URL(url).host : "";
  } catch {
    return "";
  }
};
var offRegistry = (other, host) => Boolean(other && host && !other.own.has(host));
function directKeys(packages) {
  const direct = [];
  for (const [from, entry] of Object.entries(packages)) {
    if (from.includes("node_modules/")) continue;
    for (const name of Object.keys(declaredIn(entry))) {
      const key = resolveKey(packages, from, name);
      if (key !== void 0) direct.push([name, key]);
    }
  }
  return direct;
}
var sorted = (found) => [...found.values()].sort((a, b) => order(a.name, b.name) || order(a.version, b.version));
function asks(pkg, peers) {
  const own = Object.entries(peers ? pkg.peerDependencies ?? {} : {}).filter(([name]) => !pkg.peerDependenciesMeta?.[name]?.optional);
  return Object.entries({ ...Object.fromEntries(own), ...pkg.devDependencies, ...pkg.dependencies, ...pkg.optionalDependencies }).filter(([, range]) => typeof range === "string");
}
function freshPnpm(dir) {
  const plain = (s) => (s ?? "").replace(/^'(.*)'$/, (_, inner) => inner.replaceAll("''", "'"));
  const lines = fs.readFileSync(join(dir, "pnpm-lock.yaml"), "utf8").split(/\r?\n/);
  const folders = /* @__PURE__ */ new Map(), forced = /* @__PURE__ */ new Set();
  let section, folder, name, peers = false;
  for (const line of lines.slice(lines.lastIndexOf("---") + 1)) {
    const [, indent, key, value] = /^( *)('(?:[^']|'')+'|[^\s'].*?):(?: +(.*))?$/s.exec(line) ?? [];
    if (indent === "") section = key;
    else if (section === "settings" && key === "autoInstallPeers") peers = value === "true";
    else if (section === "overrides" && key && !/[^ |@]>/.test(plain(key))) forced.add(`${plain(key).replace(/(?!^)@.*$/s, "")}@${plain(value)}`);
    else if (section === "importers" && indent?.length === 2) folders.set(plain(key), folder = /* @__PURE__ */ new Map());
    else if (section === "importers" && indent?.length === 6) name = plain(key);
    else if (section === "importers" && indent?.length === 8 && key === "specifier") folder?.set(name, plain(value));
  }
  return [...folders].flatMap(([at, had]) => {
    let pkg;
    try {
      pkg = readJson(join(dir, at, "package.json"));
    } catch {
      return [];
    }
    return asks(pkg, peers).filter(([name2, range]) => had.get(name2) !== range && !forced.has(`${name2}@${had.get(name2) ?? "-"}`));
  });
}
function unlocked(dir, file) {
  let fresh = [];
  try {
    if (!fs.existsSync(join(dir, file))) fresh = asks(readJson(join(dir, "package.json")), file === "pnpm-lock.yaml");
    else {
      readLockfile(dir, { file, fresh });
      if (file === "pnpm-lock.yaml") fresh = freshPnpm(dir);
    }
  } catch {
    return [];
  }
  return fresh.map(([name, range]) => `${name}@${range}`);
}
function readPnpm(dir, via, other) {
  const bad = (what) => new Error(`malformed pnpm-lock.yaml: ${what}`);
  const unquote = (s) => s.replace(/^'(.*)'$/, (_, inner) => inner.replaceAll("''", "'"));
  const lines = fs.readFileSync(join(dir, "pnpm-lock.yaml"), "utf8").split(/\r?\n/);
  const doc = lines.slice(lines.lastIndexOf("---") + 1);
  const version = unquote(/^lockfileVersion: *(.*?) *$/m.exec(doc.join("\n"))?.[1] ?? "");
  if (!version) throw bad("no lockfileVersion");
  if (version !== "9.0") throw new Error(`pnpm-lock.yaml lockfileVersion ${version} is not supported; ${EITHER}`);
  if (!doc.some((l) => l.startsWith("importers:"))) throw bad('"importers" is missing');
  const direct = /* @__PURE__ */ new Set(), links = /* @__PURE__ */ new Set(), needed = [], entries = /* @__PURE__ */ new Map();
  const starts = [], snapshots = /* @__PURE__ */ new Map();
  let section, group, name, entry, needs;
  for (const line of doc) {
    if (!line.trim()) continue;
    const [, indent, key, value] = /^( *)('(?:[^']|'')+'|[^\s'].*?):(?: +(.*))?$/s.exec(line) ?? [];
    if (!indent) {
      if (key === void 0 && !/^ /.test(line)) throw bad(`unexpected line "${line.slice(0, 60)}"`);
      if (key !== void 0) section = key;
    }
    if (section === "importers") {
      if (indent?.length === 4) group = key;
      else if (indent?.length === 6) name = unquote(key);
      else if (indent?.length === 8 && key === "version" && /^(d|devD|optionalD)ependencies$/.test(group)) {
        const to = unquote(value).replace(/\(.*$/, "");
        if (to.startsWith("link:")) links.add(name);
        else {
          direct.add(to).add(`${name}@${to}`);
          needed.push([to, `${name}@${to}`]);
          starts.push([name, to], [name, `${name}@${to}`]);
        }
      }
    } else if (section === "packages") {
      if (indent?.length === 2) entries.set(unquote(key), entry = []);
      else if (!/^ {3}/.test(line) && indent !== "") throw bad(`unexpected line "${line.trim().slice(0, 60)}"`);
      else entry?.push(line);
    } else if (section === "snapshots") {
      if (indent?.length === 2) snapshots.set(unquote(key).replace(/\(.*$/, ""), needs = []);
      else if (indent?.length === 4) group = key;
      else if (indent?.length === 6 && /^(d|optionalD)ependencies$/.test(group) && value) {
        const to = unquote(value).replace(/\(.*$/, "");
        needs?.push(to, `${unquote(key)}@${to}`);
      }
    }
  }
  const lost = needed.find((keys) => !keys.some((k) => entries.has(k)));
  if (lost) throw bad(`"${lost[1]}" is not under "packages"`);
  if (entries.size && !doc.includes("snapshots:")) throw bad('"snapshots" is missing');
  const skipped = { workspace: links.size, git: 0, file: 0, noVersion: 0 };
  const found = /* @__PURE__ */ new Map(), ids = /* @__PURE__ */ new Map();
  for (const [key, body] of entries) {
    const [, pkg, at] = /^(@?[^@]+)@(.+)$/.exec(key) ?? [];
    if (!pkg) throw bad(`bad entry "${key}"`);
    const text = body.join("\n");
    if (at.startsWith("file:")) {
      skipped.file++;
      continue;
    }
    if (/^(git|github:)|^https:\/\/codeload\.github\.com\//.test(at) || /[{ ](gitHosted: true|type: git)[,}]/.test(text)) {
      skipped.git++;
      other?.found.push({ name: pkg, direct: direct.has(key), at });
      continue;
    }
    const version2 = /^\d/.test(at) ? at : unquote(/^ {4}version: *(.*)$/m.exec(text)?.[1] ?? "");
    if (!version2) {
      skipped.noVersion++;
      continue;
    }
    const id = `${pkg}@${version2}`, host = urlHost(at);
    if (offRegistry(other, host)) {
      other.found.push({ name: pkg, version: version2, host, direct: direct.has(key), at });
      continue;
    }
    found.set(id, { name: pkg, version: version2, direct: direct.has(key) || found.get(id)?.direct === true });
    ids.set(key, id);
  }
  if (via) bringIn(via, starts.filter(([, k]) => entries.has(k)), (k) => (snapshots.get(k) ?? []).filter((n) => entries.has(n)), (k) => ids.get(k));
  return { packages: sorted(found), skipped };
}
function spread(glob) {
  const no = () => new Error(`the workspace pattern "${glob.slice(0, 60)}" is not supported`);
  if (/[!+@?*]\(|\\|\.\.\d|\.\.[a-z]\}|\{[^,}]*\}/i.test(glob)) throw no();
  let done = [glob];
  while (done.some((g) => /\{[^{}]*\}/.test(g))) {
    done = done.flatMap((g) => {
      const [all, inner] = /\{([^{}]*)\}/.exec(g) ?? [];
      return all === void 0 ? g : inner.split(",").map((x) => g.replace(all, () => x));
    });
    if (done.length > 1e3) throw no();
  }
  if (done.some((g) => /[{}]/.test(g))) throw no();
  return done;
}
function matches(name, part) {
  if (name.startsWith(".") && !part.startsWith(".")) return false;
  const want = part.match(/\[[!^]?\]?[^\]]*\]|[^]/g);
  const one = (w2, c) => w2 === "?" || (w2.length === 1 ? w2 === c : new RegExp(`^[${/^\[[!^]/.test(w2) ? "^" : ""}${w2.slice(1, -1).replace(/^[!^]/, "").replace(/[\]^[]/g, "\\$&")}]$`).test(c));
  let n = 0, w = 0, star = -1, from = 0;
  while (n < name.length) {
    if (want[w] === "*") [star, from] = [w++, n];
    else if (w < want.length && one(want[w], name[n])) {
      w++;
      n++;
    } else if (star >= 0) [w, n] = [star + 1, ++from];
    else return false;
  }
  return want.slice(w).every((x) => x === "*");
}
function step(dir, at, part) {
  if (part !== "**" && !/[*?[]/.test(part)) return part === "node_modules" ? [] : [join(at, part)];
  let inside;
  try {
    inside = fs.readdirSync(join(dir, at), { withFileTypes: true });
  } catch {
    return [];
  }
  const open = inside.filter((e) => e.name !== "node_modules");
  if (part === "**") return [at, ...open.filter((e) => e.isDirectory() && !e.name.startsWith(".")).flatMap((e) => step(dir, join(at, e.name), part))];
  return open.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && matches(e.name, part)).map((e) => join(at, e.name));
}
function workspaceFiles(dir, root) {
  const globs = Array.isArray(root.workspaces) ? root.workspaces : root.workspaces?.packages ?? [];
  const find = (list) => list.flatMap((g) => spread(g.replace(/^!?(\.\/)?/, "").replace(/\/+$/, ""))).flatMap((g) => g.split("/").reduce((found, part) => [...new Set(found.flatMap((at) => step(dir, at, part)))], [""])).map((at) => join(at, "package.json")).filter((path) => fs.existsSync(join(dir, path)));
  const not = new Set(find(globs.filter((g) => g.startsWith("!"))));
  return [...new Set(find(globs.filter((g) => !g.startsWith("!"))))].filter((p) => !not.has(p));
}
var parseJson = (text) => JSON.parse(text.replace(/^\uFEFF/, ""));
var readJson = (path) => parseJson(fs.readFileSync(path, "utf8"));
function manifests(dir) {
  const root = readJson(join(dir, "package.json"));
  return [root, ...workspaceFiles(dir, root).map((p) => readJson(join(dir, p)))];
}
function coversWorkspace(dir, folder) {
  if (fs.existsSync(join(dir, "pnpm-lock.yaml"))) {
    const lines = fs.readFileSync(join(dir, "pnpm-lock.yaml"), "utf8").split(/\r?\n/);
    const own = lines.slice(lines.indexOf("importers:") + 1);
    const end = own.findIndex((l) => /^\S/.test(l));
    return own.slice(0, end < 0 ? void 0 : end).some((l) => [`  ${folder}:`, `  '${folder}':`].includes(l.replace(/ \{\}$/, "")));
  }
  return fs.existsSync(join(dir, "yarn.lock")) && workspaceFiles(dir, readJson(join(dir, "package.json"))).includes(join(folder, "package.json"));
}
var GIT = /^(git|github:|ssh:)|^https:\/\/codeload\.github\.com\/|\.git(#|$)/;
function readYarn(dir, via, other, fresh) {
  const bad = (what) => new Error(`malformed yarn.lock: ${what}`);
  const unquote = (s) => {
    try {
      return s.startsWith('"') ? JSON.parse(s) : s;
    } catch {
      throw bad(`unexpected text ${s.slice(0, 60)}`);
    }
  };
  const text = fs.readFileSync(join(dir, "yarn.lock"), "utf8").replace(/\r\n/g, "\n").replace(/^\? (.+)\n:/gm, "$1:");
  const berry = /^__metadata:$/m.test(text);
  if (!berry && !/^# yarn lockfile v1$/m.test(text)) throw bad("not a file that Yarn wrote");
  const entries = [], at = /* @__PURE__ */ new Map();
  let entry, section;
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    if (line === "__metadata:") {
      entry = {};
      continue;
    }
    const [, indent, key, value] = /^( *)("(?:[^"\\]|\\.)*"|[^\s":]+):?(?: +("(?:[^"\\]|\\.)*"|[^\s"].*))?$/.exec(line) ?? [];
    if (!line.startsWith(" ")) {
      const keys = line.endsWith(":") ? line.slice(0, -1).match(/"(?:[^"\\]|\\.)*"|[^\s,"]+/g).map(unquote).flatMap((k) => berry ? k.split(/, */) : k) : [];
      if (!keys.length || !keys.every((k) => /^@?[^@]+@/.test(k))) throw bad(`unexpected line "${line.slice(0, 60)}"`);
      entries.push(entry = { key: keys[0], needs: [] });
      for (const k of keys) at.set(k.replace(/::.*$/, ""), entry);
      section = void 0;
    } else if (!entry || key === void 0) throw bad(`unexpected line "${line.trim().slice(0, 60)}"`);
    else if (indent.length === 2) {
      section = key;
      if (/^(version|resolved|resolution)$/.test(key) && value) entry[key] = unquote(value);
    } else if (indent.length === 4 && /^(optionalD|d)ependencies$/.test(section) && entry.needs) entry.needs.push([unquote(key), unquote(value ?? "")]);
  }
  let mine;
  try {
    mine = manifests(dir);
  } catch (e) {
    throw bad(`package.json next to it cannot be read: ${e.message}`);
  }
  const own = entries.filter((e) => /@workspace:/.test(e.resolution));
  if (berry && !own.some((e) => e.resolution.endsWith("@workspace:."))) throw bad("the project itself is missing");
  const names = new Set(mine.slice(1).map((m) => m.name));
  const wanted = berry ? own.flatMap((e) => e.needs) : mine.flatMap((m) => Object.entries({ ...m.dependencies, ...m.devDependencies, ...m.optionalDependencies }));
  const forced = new Set(Object.keys(mine[0].resolutions ?? {}).map((k) => /(?:^|\/)((?:@[^/@]+\/)?[^/@]+)(?:@[^/]*(?:\/.*)?)?$/.exec(k)?.[1]));
  const find = ([name, range]) => {
    const hit = at.get(`${name}@${range.replace(/::.*$/, "")}`) ?? at.get(`${name}@npm:${range}`);
    if (hit) return [hit];
    if (range.startsWith("link:") || range.startsWith("portal:") || !berry && names.has(name)) return [];
    const others = forced.has(name) || /^(catalog:|file:|\.{1,2}\/)/.test(range) ? [...at].filter(([k]) => k.startsWith(`${name}@`)).map(([, e]) => e) : [];
    if (!others.length) throw bad(`"${name}@${range}" is missing`);
    return others;
  };
  for (const e of entries) if (!own.includes(e)) e.needs.forEach(find);
  let started = wanted;
  if (fresh) {
    const asked = mine.flatMap((m) => asks(m));
    for (const need of asked.filter(([name]) => !names.has(name))) {
      try {
        find(need);
      } catch {
        if (!own.some((e) => e.needs.some(([name, range]) => name === need[0] && [need[1], `npm:${need[1]}`].includes(range)))) fresh.push(need);
      }
    }
    if (!berry) started = asked.filter((need) => !fresh.includes(need));
  }
  const direct = new Set(started.flatMap(find));
  const skipped = { workspace: berry ? own.length - 1 : names.size, git: 0, file: 0, noVersion: 0 };
  const found = /* @__PURE__ */ new Map(), ids = /* @__PURE__ */ new Map();
  for (const e of entries) {
    if (own.includes(e)) continue;
    let [, name, from] = /^(@?[^@]+)@(.*)$/s.exec((berry ? e.resolution : e.key) ?? "") ?? [];
    if (!name || !/^\d/.test(e.version ?? "")) throw bad(`bad entry "${e.key}"`);
    if (berry) {
      while (from.startsWith("patch:")) [, name, from] = /^(@?[^@]+)@(.*)$/s.exec(decodeURIComponent(from.slice(6).split("#")[0])) ?? ["", name, ""];
      if (!/^(npm:\d|https?:|git|ssh:|file:|link:|portal:|exec:)/.test(from)) throw bad(`bad entry "${e.key}"`);
    } else {
      name = /^npm:(@?[^@]+)/.exec(from)?.[1] ?? name;
      from = e.resolved ?? (/^(file|link):/.test(from) ? from : "");
    }
    if (/^(file|link|portal|exec):/.test(from)) {
      skipped.file++;
      continue;
    }
    if (GIT.test(from)) {
      skipped.git++;
      other?.found.push({ name, direct: direct.has(e), at: from });
      continue;
    }
    const host = urlHost(berry ? from : /^@?[^@]+@(https?:.*)$/i.exec(e.key)?.[1]);
    if (offRegistry(other, host)) {
      other.found.push({ name, version: e.version, host, direct: direct.has(e), at: from });
      continue;
    }
    const id = `${name}@${e.version}`;
    found.set(id, { name, version: e.version, direct: direct.has(e) || found.get(id)?.direct === true });
    ids.set(e, id);
  }
  if (via) {
    const one = (need) => {
      const hit = find(need);
      return hit.length === 1 && !own.includes(hit[0]) ? hit : [];
    };
    bringIn(via, wanted.flatMap((need) => one(need).map((e) => [need[0], e])), (e) => e.needs.flatMap(one), (e) => ids.get(e));
  }
  return { packages: sorted(found), skipped };
}
function readLockfile(dir, { pnpm = false, file = "package-lock.json", via, other, fresh } = {}) {
  if (file === "pnpm-lock.yaml") return readPnpm(dir, via, other);
  if (file === "yarn.lock") return readYarn(dir, via, other, fresh);
  const instead = pnpm && file === "package-lock.json" && !fs.existsSync(join(dir, file));
  if (instead && fs.existsSync(join(dir, "pnpm-lock.yaml"))) return readPnpm(dir, via, other);
  if (instead && fs.existsSync(join(dir, "yarn.lock"))) return readYarn(dir, via, other);
  const packages = readLock(dir, file, pnpm ? EITHER : ONLY);
  for (const [key, entry] of Object.entries(packages)) {
    if (!isObject(entry) || ["version", "name", "resolved"].some((f) => entry[f] !== void 0 && typeof entry[f] !== "string")) {
      throw new Error(`malformed ${file}: bad entry "${key}"`);
    }
  }
  const starts = directKeys(packages);
  const direct = new Set(starts.map(([, key]) => key));
  const skipped = { workspace: 0, git: 0, file: 0, noVersion: 0 };
  const found = /* @__PURE__ */ new Map();
  const asked = /* @__PURE__ */ new Map();
  if (other) {
    for (const [from, entry] of Object.entries(packages)) {
      for (const [name, spec] of Object.entries(declaredIn(entry))) if (urlHost(spec)) asked.set(resolveKey(packages, from, name), urlHost(spec));
    }
  }
  for (const [key, entry] of Object.entries(packages)) {
    const at = key.lastIndexOf("node_modules/");
    if (entry.link) skipped.workspace++;
    if (entry.link || at < 0) continue;
    const name = entry.name ?? key.slice(at + "node_modules/".length);
    if (/^(git|github:)/.test(entry.resolved ?? "")) {
      skipped.git++;
      other?.found.push({ name, direct: direct.has(key), at: entry.resolved });
      continue;
    }
    if (entry.resolved?.startsWith("file:")) {
      skipped.file++;
      continue;
    }
    if (!entry.version) {
      skipped.noVersion++;
      continue;
    }
    const host = urlHost(entry.resolved);
    if (asked.get(key) === host && offRegistry(other, host)) {
      other.found.push({ name, version: entry.version, host, direct: direct.has(key), at: entry.resolved });
      continue;
    }
    const id = `${name}@${entry.version}`;
    found.set(id, { name, version: entry.version, direct: direct.has(key) || found.get(id)?.direct === true });
  }
  if (via) {
    const needs = (key) => {
      const { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta } = packages[key];
      const peers = Object.keys(peerDependencies ?? {}).filter((n) => !peerDependenciesMeta?.[n]?.optional);
      return [...Object.keys({ ...dependencies, ...optionalDependencies }), ...peers].map((n) => resolveKey(packages, key, n)).filter((k) => k !== void 0);
    };
    const idOf = (key) => `${packages[key].name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length)}@${packages[key].version}`;
    bringIn(via, starts, needs, idOf);
  }
  return { packages: sorted(found), skipped };
}
function fixedIn(vuln, name, version) {
  for (const a of vuln.affected ?? []) {
    if (a.package?.ecosystem !== "npm" || a.package.name !== name) continue;
    for (const range of a.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;
      let inside = false;
      for (const e of range.events ?? []) {
        if (e.introduced !== void 0) inside = e.introduced === "0" || compare(version, e.introduced) >= 0;
        else if (e.fixed !== void 0 && inside) {
          if (compare(version, e.fixed) < 0) return e.fixed;
          inside = false;
        }
      }
    }
  }
  return null;
}
var isMalware = (record) => !record.withdrawn && ([record.id, ...record.aliases ?? []].some((id) => String(id).startsWith("MAL-")) || (record.database_specific?.cwe_ids ?? []).includes("CWE-506"));
function proxyHint(env = process.env, node = process.versions.node) {
  if (!(env.HTTPS_PROXY || env.https_proxy) || env.NODE_USE_ENV_PROXY || /--use-env-proxy/.test(env.NODE_OPTIONS ?? "")) return "";
  const [major, minor] = node.split(".").map(Number);
  const reads = major >= 24 || major === 22 && minor >= 21;
  return `. HTTPS_PROXY is set, but Node uses it only with NODE_USE_ENV_PROXY=1${reads ? "" : ", from Node 22.21 or 24 on"}`;
}
var WAITS = [1e3, 3e3];
async function call(url, body, ms = 2e4, waits = WAITS) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(ms), ...body && { method: "POST", body: JSON.stringify(body) } }).catch((e) => {
        throw Object.assign(new Error(`cannot reach OSV (${e.cause?.code ?? e.cause?.message ?? e.message})${proxyHint()}`), { again: true });
      });
      if (!res.ok) throw Object.assign(new Error(`OSV answered HTTP ${res.status}`), { again: res.status === 429 || res.status >= 500 });
      return await res.json().catch((e) => {
        throw Object.assign(new Error("OSV sent a response that is not JSON"), { again: e.name === "TimeoutError" });
      });
    } catch (e) {
      if (!e.again || i === waits.length) throw e;
      await new Promise((done) => setTimeout(done, waits[i]));
    }
  }
}
function fixesAll(vulns, name, version) {
  for (let at = version; ; ) {
    const next = vulns.map((v) => fixedIn(v, name, at)).filter(Boolean).sort(compare).at(-1);
    if (!next) return at;
    at = next;
  }
}
var RANK = ["MALWARE", "CRITICAL", "HIGH", "MODERATE", "LOW", "UNKNOWN"];
function pastKnownRange(vuln, name, version) {
  let past = false;
  for (const a of vuln.affected ?? []) {
    if (a.package?.ecosystem !== "npm" || a.package.name !== name) continue;
    if (a.versions?.includes(version)) return false;
    const [, op, limit] = /^(<=?) *(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(a.database_specific?.last_known_affected_version_range ?? "") ?? [];
    const beyond = limit && compare(version, limit) >= (op === "<" ? 0 : 1);
    for (const range of a.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;
      let inside = false;
      for (const e of range.events ?? []) {
        if (e.introduced !== void 0) inside ||= e.introduced === "0" || compare(version, e.introduced) >= 0;
        else if (e.fixed !== void 0) inside &&= compare(version, e.fixed) < 0;
        else if (e.last_affected !== void 0) inside &&= compare(version, e.last_affected) <= 0;
      }
      if (inside && !beyond) return false;
      past ||= inside;
    }
  }
  return past;
}
async function lookupAdvisories(packages, api = process.env.RINGOSEC_OSV_URL || "https://api.osv.dev", { partial = false, detailMs = 4e3, fixes, malware, unread } = {}) {
  const hits = /* @__PURE__ */ new Map();
  let pending = packages.map((p) => ({ p }));
  while (pending.length) {
    const next = [];
    for (let i = 0; i < pending.length; i += 1e3) {
      const batch = pending.slice(i, i + 1e3);
      const { results } = await call(`${api}/v1/querybatch`, {
        queries: batch.map(({ p, page_token }) => ({ package: { name: p.name, ecosystem: "npm" }, version: p.version, page_token }))
      }) ?? {};
      if (!Array.isArray(results) || results.length !== batch.length) throw new Error("OSV sent an unexpected response");
      results.forEach((r, j) => {
        for (const { id } of r.vulns ?? []) hits.set(id, (hits.get(id) ?? /* @__PURE__ */ new Set()).add(batch[j].p));
        if (r.next_page_token) next.push({ p: batch[j].p, page_token: r.next_page_token });
      });
    }
    pending = next;
  }
  const ids = [...hits.keys()];
  const isMal = (id) => id.startsWith("MAL-");
  if (partial) ids.sort((a, b) => isMal(b) - isMal(a));
  const bare = (id) => [...hits.get(id)].map((p) => ({ package: p.name, version: p.version, id, severity: isMal(id) ? "MALWARE" : "UNKNOWN", fixed: null, relation: p.direct ? "direct" : "transitive", summary: "", unchecked: true }));
  if (malware) for (const id of ids.filter(isMal)) malware.set(id, bare(id));
  const out = [];
  const fixable = /* @__PURE__ */ new Map();
  let down;
  const skip = (id, error) => {
    for (const { unchecked, ...hit } of bare(id)) {
      unread.push({ package: hit.package, version: hit.version, id, error });
      if (isMal(id)) out.push(hit);
    }
  };
  for (let i = 0; i < ids.length; i += 8) {
    const group = ids.slice(i, i + 8);
    if (down) {
      for (const id of group) skip(id, down);
      continue;
    }
    const failed2 = [];
    await Promise.all(group.map(async (id) => {
      const details = call(`${api}/v1/vulns/${encodeURIComponent(id)}`, void 0, partial ? detailMs : void 0, partial ? [] : void 0);
      const vuln = await (partial ? details.catch(() => null) : unread ? details.catch((e) => {
        failed2.push(e.message);
        skip(id, e.message);
      }) : details);
      if (vuln === void 0) return;
      if (vuln === null && partial) return void out.push(...bare(id));
      malware?.delete(id);
      if (vuln.withdrawn) return;
      const severity = isMalware(vuln) ? "MALWARE" : String(vuln.database_specific?.severity ?? "UNKNOWN").toUpperCase();
      for (const p of hits.get(id)) {
        if (pastKnownRange(vuln, p.name, p.version)) continue;
        const fixed = fixedIn(vuln, p.name, p.version);
        if (fixed) fixable.set(p, [...fixable.get(p) ?? [], vuln]);
        const hit = { package: p.name, version: p.version, id, severity, fixed, relation: p.direct ? "direct" : "transitive", summary: vuln.summary ?? "" };
        out.push(hit);
        if (severity === "MALWARE") malware?.set(id, [...malware.get(id) ?? [], hit]);
      }
    }));
    if (failed2.length === group.length) down = failed2[0];
  }
  if (fixes) for (const [p, vulns] of fixable) fixes.set(`${p.name}@${p.version}`, fixesAll(vulns, p.name, p.version));
  unread?.sort((a, b) => order(a.package, b.package) || compare(a.version, b.version) || order(a.id, b.id));
  const rank = (s) => RANK.indexOf(s) + 1 || RANK.length;
  return out.sort((a, b) => rank(a.severity) - rank(b.severity) || order(a.package, b.package) || compare(a.version, b.version) || order(a.id, b.id));
}

// src/hook/decide.mjs
import { existsSync as existsSync3, readFileSync as readFileSync3 } from "node:fs";
import { dirname as dirname2, join as join3, relative, sep } from "node:path";

// src/hook/parse.mjs
import { existsSync as existsSync2, readFileSync as readFileSync2 } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join as join2, resolve } from "node:path";
function arithmeticEnd(command, from) {
  for (let i = from + 2, depth = 0; i < command.length; i++) {
    if (command[i] === "(") depth++;
    else if (command[i] === ")" && depth-- === 0) return command[i + 1] === ")" ? i + 1 : -1;
  }
  return -1;
}
function split(command) {
  const out = [];
  const heredocs = [];
  let words = [], word = null, quote = null, redirect = null;
  const endWord = () => {
    if (word === null) return;
    if (redirect === "<<" || redirect === "<<-") heredocs.push({ end: word, to: words });
    else if (redirect === "<<<") words.stdin = word;
    else if (!redirect) words.push(word);
    word = redirect = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
    redirect = null;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && '"\\$`\n'.includes(command[i + 1])) {
        if (command[++i] !== "\n") word += command[i] ?? "";
      } else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= "";
    } else if (c === "\\") {
      const next = command[++i];
      if (next && next !== "\n") word = (word ?? "") + next;
    } else if (c === " " || c === "	" || c === "\r") endWord();
    else if (c === "#" && word === null) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
    } else if (c === "(" && command[i + 1] === "(" && arithmeticEnd(command, i) > 0) {
      i = arithmeticEnd(command, i);
    } else if (c === "<" || c === ">" || c === "&" && command[i + 1] === ">") {
      if (/^\d+$/.test(word ?? "")) word = null;
      endWord();
      const [operator] = /^(<<<|<<-?|&>>?|>>|>&|<&|>\||<>|[<>])/.exec(command.slice(i, i + 3));
      i += operator.length - 1;
      redirect = operator;
    } else if (c === "\n") {
      endCommand();
      for (const { end, to } of heredocs.splice(0)) {
        to.stdin = "";
        while (i < command.length) {
          const next = command.indexOf("\n", i + 1);
          const line = command.slice(i + 1, next < 0 ? command.length : next);
          i = next < 0 ? command.length : next;
          if (line.trim() === end) break;
          to.stdin += `${line}
`;
        }
      }
    } else if (";|&".includes(c)) endCommand();
    else if (c === "(" || c === ")") {
      endCommand();
      out.push(c);
    } else word = (word ?? "") + c;
  }
  endCommand();
  return out;
}
var NPM_VALUE_FLAGS = ["-c", "-L", "-m", "-w", "--filter", ...`_auth access allow-directory allow-file allow-git allow-remote
  allow-scripts also audit-level auth-type before ca cache cache-max cache-min cafile call cert cidr cpu depth diff
  diff-dst-prefix diff-src-prefix diff-unified editor expect-result-count expires fetch-retries fetch-retry-factor
  fetch-retry-maxtimeout fetch-retry-mintimeout fetch-timeout git globalconfig heading https-proxy include
  init-author-email init-author-name init-author-url init-license init-module init-type init-version install-strategy
  key libc local-address location lockfile-version loglevel logs-dir logs-max maxsockets message min-release-age
  min-release-age-exclude name node-gyp node-options noproxy omit only orgs os otp pack-destination
  packages-and-scopes-permission password preid provenance-file proxy registry replace-registry-host save-prefix
  sbom-format sbom-type scope scopes script-shell searchexclude searchlimit searchopts searchstaleness shell tag
  tag-version-prefix token-description umask user-agent userconfig viewer which workspace`.split(/\s+/).map((f) => `--${f}`)];
var PNPM_VALUE_FLAGS = ["-F", ...`allow-build audit-level cache-dir catalog-mode changed-files-ignore-pattern child-concurrency config-dir
  cpu dlx-cache-max-age env-file fetch-min-speed-ki-bps fetch-timeout fetch-warn-timeout-ms fetching-concurrency filter filter-prod
  git-shallow-hosts global-bin-dir global-dir global-path global-pnpmfile global-virtual-store-dir hoist-pattern hoisting-limits http-proxy
  https-proxy init-type libc lockfile-dir lockfile-directory loglevel maxsockets merge-git-branch-lockfiles-branch-pattern
  minimum-release-age minimum-release-age-exclude modules-cache-max-age modules-dir network-concurrency node-download-mirrors
  node-linker node-package-map-type noproxy npm-path npmrc-auth-file only-built-dependencies os pack-destination pack-gzip-level
  package-import-method patches-dir peers-suffix-max-length pm-on-fail pnpmfile pnpr-server public-hoist-pattern publish-branch
  registry reporter resolution-mode runtime-on-fail save-catalog-name save-prefix script-shell state-dir store-dir
  sync-injected-deps-after-scripts depth tag test-pattern trust-policy trust-policy-exclude trust-policy-ignore-after use-node-version user-agent
  virtual-store-dir virtual-store-dir-max-length virtual-store-type workspace-concurrency workspace-packages`.split(/\s+/).map((f) => `--${f}`)];
var VALUE_FLAGS = {
  npm: NPM_VALUE_FLAGS,
  npx: NPM_VALUE_FLAGS,
  pnpm: PNPM_VALUE_FLAGS,
  yarn: [
    "--registry",
    "--mode",
    "--cache-folder",
    "--global-folder",
    "--https-proxy",
    "--link-folder",
    "--modules-folder",
    "--mutex",
    "--network-concurrency",
    "--network-timeout",
    "--otp",
    "--preferred-cache-folder",
    "--proxy",
    "--use-yarnrc"
  ],
  // Not `-c`, `--config` or `--catalog`: bun reads their value only after `=`.
  bun: [
    "--registry",
    "--filter",
    "-F",
    "--backend",
    "--ca",
    "--cache-dir",
    "--cafile",
    "--concurrent-scripts",
    "--cpu",
    "--env-file",
    "--libc",
    "--linker",
    "--minimum-release-age",
    "--minimum-release-age-excludes",
    "--network-concurrency",
    "--omit",
    "--os"
  ],
  bunx: [],
  // From the parser in Deno's own repo. Its other flags read a value only after `=`.
  deno: [
    "--config",
    "-c",
    "--import-map",
    "--cert",
    "--min-dep-age",
    "--lock",
    "--log-level",
    "-L",
    "--name",
    "-n",
    "--root",
    "--arch",
    "--os",
    "--location",
    "--preload",
    "--require",
    "--seed",
    "--conditions",
    "--ext",
    "--inspect-publish-uid",
    "--cpu-prof-dir",
    "--cpu-prof-interval",
    "--cpu-prof-name"
  ]
};
var DIR_FLAGS = { npm: ["--prefix", "-C"], npx: ["--prefix"], pnpm: ["--prefix", "--dir", "-C"], yarn: ["--prefix", "--cwd"], bun: ["--prefix", "--cwd"], bunx: [], deno: [] };
var COLORS = { npm: /^(always|true|false)$/, npx: /^(always|true|false)$/, pnpm: /^(always|auto|never)$/ };
var takesValue = (tool, flag, next) => VALUE_FLAGS[tool].includes(flag) || flag === "--color" && !!COLORS[tool]?.test(next);
var PREFIXES = {
  sudo: [
    "-u",
    "--user",
    "-g",
    "--group",
    "-h",
    "--host",
    "-p",
    "--prompt",
    "-C",
    "--close-from",
    "-D",
    "--chdir",
    "-U",
    "--other-user",
    "-r",
    "--role",
    "-t",
    "--type",
    "-T",
    "--command-timeout",
    "-R",
    "--chroot"
  ],
  env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
  time: ["-f", "--format", "-o", "--output"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  nice: ["-n", "--adjustment"],
  exec: ["-a"],
  stdbuf: ["-i", "--input", "-o", "--output", "-e", "--error"],
  caffeinate: ["-t", "-w"],
  watch: ["-n", "--interval", "-q", "--equexit", "-s", "--shotsdir"],
  ...Object.fromEntries(["command", "nohup", "setsid", "corepack", "if", "elif", "while", "until", "then", "do", "else", "{", "!"].map((w) => [w, []]))
};
var WRAPPERS = {
  nvm: { run: ["exec"], values: [], before: "version" },
  fnm: { run: ["exec"], values: ["--using", "--node-dist-mirror", "--fnm-dir", "--log-level", "--arch", "--version-file-strategy", "--resolve-engines"] },
  volta: { run: ["run"], values: ["--node", "--npm", "--pnpm", "--yarn", "--env"] },
  mise: { run: ["exec", "x"], values: ["-C", "--cd", "-E", "--env", "-j", "--jobs"], before: "tools" },
  asdf: { run: ["exec"], values: [] },
  direnv: { run: ["exec"], values: [], before: "folder" },
  doppler: { run: ["run"], values: [
    "-p",
    "--project",
    "-c",
    "--config",
    "--fallback",
    "--passphrase",
    "--name-transformer",
    "--mount",
    "--mount-format",
    "--mount-template",
    "--mount-max-reads",
    "--only-secrets",
    "--format",
    "--dynamic-ttl",
    "-t",
    "--token",
    "--api-host",
    "--dashboard-host",
    "--timeout",
    "--attempts",
    "--dns-resolver-address",
    "--dns-resolver-proto",
    "--dns-resolver-timeout",
    "--scope",
    "--config-dir"
  ] },
  op: { run: ["run"], values: ["--env-file", "--environment", "--account", "--config", "--encoding", "--format", "--session"] },
  dotenv: { run: ["run"], optional: true, values: ["-e", "--export", "-v", "-c", "-f", "--file", "--quote"] }
};
var MCP_ADD = {
  claude: { values: ["-s", "--scope", "-t", "--transport", "--callback-port", "--client-id"], lists: ["-e", "--env", "-H", "--header"] },
  codex: { values: ["--env", "--url", "--bearer-token-env-var", "--oauth-client-id", "--oauth-client-secret", "--oauth-resource", "-c", "--config"], lists: [] }
};
var SHELLS = ["bash", "sh", "zsh"];
var VARIABLE = /\$[\w{@*]/;
function wrapped(words, from, { run, values, before, optional }) {
  let i = from + 1;
  const flags = () => {
    while (words[i]?.startsWith("-") && words[i] !== "--") i += values.includes(words[i]) && !words[i + 1]?.startsWith("-") ? 2 : 1;
  };
  flags();
  if (run.includes(words[i])) i++;
  else if (!optional) return null;
  if (before === "tools") {
    const end = words.indexOf("--", i);
    return end < 0 ? null : end + 1;
  }
  flags();
  if (words[i] === "--") i++;
  if (before === "folder") i++;
  if (before === "version") {
    const word = words[i] ?? "";
    const name = basename(word);
    if (!Object.hasOwn(VALUE_FLAGS, name) && !Object.hasOwn(PREFIXES, name) && !SHELLS.includes(name) && !["pnpx", "yarnpkg"].includes(name)) i++;
    if (words[i] === "--") i++;
  }
  return i;
}
function mcpServerCommand(words, from, { values, lists }) {
  let i = words.indexOf("mcp", from + 1) + 1;
  if (!i || words[i] !== "add") return null;
  let named = false, flags = true;
  for (i++; i < words.length; i++) {
    const word = words[i];
    if (flags && word === "--") flags = false;
    else if (flags && word.startsWith("-")) {
      if (values.includes(word)) i++;
      else if (lists.includes(word)) while (words[i + 1] !== void 0 && !words[i + 1].startsWith("-")) i++;
    } else if (named) return i;
    else named = true;
  }
  return null;
}
function shellString(args, stdin) {
  let command = false, fed = false;
  const literal = (text) => text !== void 0 && !/[$`]/.test(text) ? text : null;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const last = word === "--" || word === "-";
    if (!last && /^[-+]./.test(word)) {
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(word)) command = true;
      if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(word)) fed = true;
      if (/^[-+][a-zA-Z]*[oO]$/.test(word) || word === "--rcfile" || word === "--init-file") i++;
      continue;
    }
    const text = last ? args[i + 1] : word;
    if (command) return literal(text);
    return fed || text === void 0 ? literal(stdin) : null;
  }
  return command ? null : literal(stdin);
}
var NAME = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~_-][a-z0-9._~-]*$/i;
var isPackageName = (name) => typeof name === "string" && name.length <= 214 && NAME.test(name);
function readSpec(word) {
  if (/[$`]/.test(word)) return null;
  if (/^(\.|\/|~|git@|[a-z+]+:)|:\/\/|\.(tgz|tar|tar\.gz)$/i.test(word) && !word.startsWith("npm:")) return "other";
  const text = word.replace(/^npm:/, "");
  const at = text.indexOf("@", 1);
  const name = at < 0 ? text : text.slice(0, at);
  const spec = at < 0 ? void 0 : text.slice(at + 1);
  if (spec?.startsWith("npm:")) return readSpec(spec);
  if (spec && /^(\.|\/|~\/|git@|[a-z+]+:)/i.test(spec)) return "other";
  if (isPackageName(name)) return spec ? { name, spec } : { name };
  return !name.startsWith("@") && name.includes("/") ? "other" : null;
}
var BUN_OWN = ["react", "next", "elysia", "elysia-buchta", "stric"];
function createSpec(word, tool, dir) {
  const [, scope, scoped, plain, version = ""] = /^(?:(@[^@/]+)(?:\/([^@/]+))?|([^@/.~][^@/:]*))(@[^/:]*)?$/.exec(word) ?? [];
  if (!scope && !plain) return null;
  if (tool === "bun" && (BUN_OWN.includes(word) || /\.[jt]sx$/.test(word) || [dir, homedir()].some((d) => d && existsSync2(join2(d, ".bun-create", word))))) return null;
  const name = scoped ?? plain;
  if (tool === "yarn" && /^create(-|$)/.test(name)) return null;
  const full = !name ? "create" : tool === "pnpm" && name.startsWith("create-") ? name : `create-${name}`;
  return `${scope ? `${scope}/` : ""}${full}${version}`;
}
function readArgs(args, tool, run) {
  const names = [], packages = [], flags = /* @__PURE__ */ new Map();
  let dir, global = false, info = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === "--") {
      if (!run) names.push(...args.slice(i + 1));
      else if (!names.length && args[i + 1]) names.push(args[i + 1]);
      break;
    }
    if (!word.startsWith("-") || word === "-") {
      names.push(word);
      if (run) break;
      continue;
    }
    const eq = word.indexOf("=");
    const flag = eq < 0 ? word : word.slice(0, eq);
    const value = () => eq < 0 ? args[++i] : word.slice(eq + 1);
    flags.set(flag, eq < 0 ? args[i + 1] : word.slice(eq + 1));
    if (flag === "-p" && !(tool === "bun" && !run) || flag === "--package") {
      const v = value();
      if (v !== void 0) packages.push(v);
    } else if (DIR_FLAGS[tool].includes(flag)) dir = value() ?? null;
    else if (takesValue(tool, flag, args[i + 1])) value();
    else if (flag === "-g" || flag === "--global") global = true;
    else if (["-v", "--version", "-h", "--help"].includes(flag)) info = true;
  }
  return { names, packages, flags, dir, global, info };
}
function subcommand(args, tool) {
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith("-")) return i;
    if (takesValue(tool, args[i], args[i + 1]) || DIR_FLAGS[tool].includes(args[i])) i++;
  }
  return -1;
}
var literalDir = (cwd, dir) => cwd === null || !dir || dir === "-" || /^~|[$`*?]/.test(dir) ? null : resolve(cwd, dir);
function isLocalBin(name, cwd) {
  for (let dir = cwd; dir; dir = dirname(dir) === dir ? null : dirname(dir)) {
    if (existsSync2(join2(dir, "node_modules", ".bin", name))) return true;
  }
  return false;
}
var NPM_INSTALL = ["in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "it", "install-test"];
var NPM_CI = ["ci", "ic", "install-clean", "isntall-clean", "clean-install", "install-ci-test", "cit", "clean-install-test", "sit"];
var UPDATE = { npm: ["update", "u", "up", "upgrade", "udpate"], pnpm: ["update", "up", "upgrade"], yarn: ["up", "upgrade"], bun: ["update", "up"] };
function declared(dir, name) {
  for (let at = dir; at; at = dirname(at) === at ? null : dirname(at)) {
    let text;
    try {
      text = readFileSync2(join2(at, "package.json"), "utf8");
    } catch {
      continue;
    }
    try {
      const json = JSON.parse(text.replace(/^\uFEFF/, ""));
      for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
        if (typeof json[field]?.[name] === "string") return json[field][name];
      }
    } catch {
    }
    return null;
  }
  return null;
}
function updateSpec(word, { tool, verb, flags, global, elsewhere, dir }) {
  const found = readSpec(word);
  if (!found || found === "other" || found.spec) return found;
  const { name } = found;
  if (global) return tool === "npm" ? found : { name, guess: true };
  if (tool === "yarn" && verb === "up" && !flags.has("-R") && !flags.has("--recursive") || tool !== "npm" && (flags.has("--latest") || flags.has("-L"))) return found;
  if (tool === "pnpm" && flags.get("--tag")) return { name, spec: flags.get("--tag") };
  const several = elsewhere || ["-r", "--recursive", "-F", "--filter", "--filter-prod", "-w", "--workspace", "--workspaces"].some((f) => flags.has(f));
  const range = several ? null : declared(dir, name);
  if (range === null || range.startsWith("catalog:")) return { name, guess: true };
  const inside = readSpec(`${name}@${range}`);
  return inside?.spec ? { ...inside, ranged: true } : inside;
}
function classify(tool, args) {
  if (tool === "npx" || tool === "bunx") return { kind: "run", args, local: true };
  const at = subcommand(args, tool);
  const sub = args[at];
  const rest = at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 1)];
  if (tool === "deno") {
    if (["add", "install", "i"].includes(sub)) return { kind: "add", args: rest };
    if (sub === "x") return { kind: "run", args: rest, local: true };
    return sub === "run" || sub?.startsWith("npm:") ? { kind: "run", args: sub === "run" ? rest : args } : null;
  }
  if (tool === "yarn") {
    if (at < 0) return { kind: "lock", args: rest };
    if (sub === "workspace" && args.length > at + 2) {
      const inner = classify(tool, [...args.slice(0, at), ...args.slice(at + 2)]);
      return inner && { ...inner, elsewhere: true };
    }
    if (sub === "global" && args[at + 1] === "add") return { kind: "add", args: args.slice(at + 2) };
    if (sub === "global" && args[at + 1] === "upgrade") return { kind: "update", args: args.slice(at + 2), verb: "upgrade", global: true };
    if (sub === "install") return { kind: "lock", args: rest };
  }
  if (UPDATE[tool].includes(sub)) return { kind: "update", args: rest, verb: sub };
  if (sub === "create" || tool === "npm" && (sub === "init" || sub === "innit")) return { kind: "create", args: rest };
  if (sub === "add" || tool === "bun" && sub === "a") return { kind: "add", args: rest };
  if ((sub === "install" || sub === "i" || tool === "npm" && NPM_INSTALL.includes(sub)) && tool !== "yarn") return { kind: "add", args: rest, bare: true };
  if (tool === "npm" && sub === "pkg" && args[at + 1] === "set") return { kind: "set", args: [...args.slice(0, at), ...args.slice(at + 2)] };
  if (tool === "npm" && NPM_CI.includes(sub)) return { kind: "lock", args: rest };
  if (tool === "npm" && (sub === "exec" || sub === "x")) return { kind: "run", args: rest, local: true };
  if ((tool === "pnpm" || tool === "yarn") && sub === "dlx") return { kind: "run", args: rest };
  if (tool === "bun" && sub === "x") return { kind: "run", args: rest, local: true };
  return null;
}
var FRAMEWORK_ADD = { expo: "install", nx: "add", ng: "add", "@angular/cli": "add" };
var MANAGER_ADD = {
  volta: { run: ["install"], values: [] },
  mise: { run: ["use", "u", "install", "i"], values: [
    "-C",
    "--cd",
    "-E",
    "-e",
    "--env",
    "-j",
    "--jobs",
    "-p",
    "--path",
    "--minimum-release-age",
    "--remove",
    "--postinstall",
    "--tool-option",
    "--shared"
  ] }
};
var RUNS_A_BIN = { npx: [], bunx: [], npm: ["exec", "x"], pnpm: ["exec", "dlx", "run"], yarn: ["exec", "dlx", "run"], bun: ["x", "run"] };
function managerAdds(tool, args) {
  if (!Object.hasOwn(MANAGER_ADD, tool)) return [];
  const { run, values } = MANAGER_ADD[tool];
  const [verb, ...names] = args.filter((word, i) => !word.startsWith("-") && !values.includes(args[i - 1]));
  if (!run.includes(verb)) return [];
  return tool === "volta" ? names.filter((name) => !/^(node|npm|pnpm|yarn)(@|$)/.test(name)) : names.filter((name) => name.startsWith("npm:")).map((name) => name.replace(/^([^[]*)\[.*\]/, "$1"));
}
function frameworkAdds(tool, args) {
  let i = 0, program = tool;
  if (Object.hasOwn(RUNS_A_BIN, tool)) {
    const flags = () => {
      for (; args[i]?.startsWith("-"); i++) {
        if (args[i] === "--") {
          i++;
          break;
        }
        if (["-p", "--package"].includes(args[i]) || takesValue(tool, args[i], args[i + 1]) || DIR_FLAGS[tool].includes(args[i])) i++;
      }
    };
    flags();
    if (tool === "yarn" && args[i] === "workspace") {
      i += 2;
      flags();
    }
    if (RUNS_A_BIN[tool].includes(args[i])) {
      i++;
      flags();
    } else if (tool === "npm") return [];
    program = (args[i++] ?? "").replace(/(.)@.*$/, "$1");
  }
  if (!Object.hasOwn(FRAMEWORK_ADD, program) || args[i] !== FRAMEWORK_ADD[program]) return [];
  const names = [];
  for (i++; i < args.length && args[i] !== "--"; i++) {
    if (args[i] === "--registry") i++;
    else if (!args[i].startsWith("-")) names.push(args[i]);
  }
  return program === "expo" ? names : names.slice(0, 1);
}
function denoSpec(word, bare) {
  const [, alias = "", prefix, name, version = ""] = /^([^:]+@)?(npm:)?\/?((?:@[^/@]+\/)?[^/@:]+)(@[^/:]*)?(?:\/.*)?$/.exec(word) ?? [];
  return name && (prefix || bare && !alias && !/^\.|\.[cm]?[jt]sx?$/.test(name)) ? `${name}${version}` : null;
}
function pkgSetSpec(word) {
  const [, dotted, bracketed, value] = /^(?:d|devD|optionalD|peerD)ependencies(?:\.([^.[\]=]+)|\[([^\]]+)\])=(.*)$/.exec(word) ?? [];
  const name = dotted ?? bracketed;
  return name ? `${name}@${value.replace(/^"(.*)"$/, "$1")}` : null;
}
function parse(command, cwd = process.cwd()) {
  const packages = /* @__PURE__ */ new Map(), locks = /* @__PURE__ */ new Map();
  let other = 0, unnamed = false, variable = false;
  const take = (word, found = readSpec(word)) => {
    if (found === "other") other++;
    else if (found) packages.set(`${found.name}@${found.spec ?? ""}`, found);
    else if (VARIABLE.test(word)) variable = true;
  };
  function read(command2, here, inner) {
    let pushed = [];
    const subshells = [];
    for (const words of split(command2)) {
      if (words === "(") {
        subshells.push([here, [...pushed]]);
        continue;
      }
      if (words === ")") {
        if (subshells.length) [here, pushed] = subshells.pop();
        continue;
      }
      let i = 0, lookupOnly = false, prefix = null, duration = false;
      for (; i < words.length; i++) {
        const word = words[i];
        if (/^[A-Za-z_]\w*=/.test(word)) continue;
        if (word === "function") {
          i++;
          prefix = null;
          continue;
        }
        const wrapper = basename(word);
        const at = Object.hasOwn(WRAPPERS, wrapper) ? wrapped(words, i, WRAPPERS[wrapper]) : Object.hasOwn(MCP_ADD, wrapper) ? mcpServerCommand(words, i, MCP_ADD[wrapper]) : null;
        if (at !== null) {
          i = at - 1;
          prefix = null;
          continue;
        }
        if (Object.hasOwn(PREFIXES, word)) {
          prefix = word;
          duration = word === "timeout";
          continue;
        }
        if (prefix && word.startsWith("-")) {
          if (PREFIXES[prefix].includes(word)) i++;
          else if (prefix === "command" && (word === "-v" || word === "-V")) lookupOnly = true;
          continue;
        }
        if (duration) {
          duration = false;
          continue;
        }
        break;
      }
      let [program, ...args] = words.slice(i);
      if (!program || lookupOnly) continue;
      if (program === "cd") {
        here = literalDir(here, args.find((a) => a === "-" || !a.startsWith("-")));
        continue;
      }
      if (program === "pushd" || program === "popd") {
        const rest = args[0] === "--" ? args.slice(1) : args;
        if (program === "pushd" ? !rest.length || /^[+-]/.test(rest[0]) : rest.length) {
          here = null;
          pushed = [];
        } else if (program === "popd") here = pushed.pop() ?? null;
        else {
          pushed.push(here);
          here = literalDir(here, rest[0]);
        }
        continue;
      }
      let tool = basename(program).replace(/\.cmd$/i, "");
      if (prefix === "corepack") tool = tool.replace(/^(npm|npx|pnpm|pnpx|yarn|yarnpkg)@.*$/, "$1");
      if (SHELLS.includes(tool)) {
        const text = inner ? null : shellString(args, words.stdin);
        if (text !== null) read(text, here, true);
        continue;
      }
      if (tool === "yarnpkg") tool = "yarn";
      if (tool === "pnpx") {
        tool = "pnpm";
        args = ["dlx", ...args];
      }
      [...frameworkAdds(tool, args), ...managerAdds(tool, args)].forEach((word) => take(word));
      if (!Object.hasOwn(VALUE_FLAGS, tool)) continue;
      const action = classify(tool, args);
      if (!action) continue;
      let { names, packages: flagged, flags, dir, global, info } = readArgs(action.args, tool, action.kind === "run" || action.kind === "create");
      if (tool === "deno") {
        const bare = action.kind === "add" && !global && !flags.has("-e") && !flags.has("--entrypoint") && !flags.has("--jsr") || !!action.local;
        [names, flagged] = [names, flagged].map((words2) => words2.map((word) => VARIABLE.test(word) && (bare || word.includes("npm:")) ? word : denoSpec(word, bare)).filter(Boolean));
        if (action.kind === "add" && !names.length) continue;
      }
      const where = dir === void 0 ? here : literalDir(here, dir);
      if (action.kind === "create") {
        const spec = names.length ? createSpec(names[0], tool, where) : null;
        if (spec && !VARIABLE.test(spec) && readSpec(spec) !== "other") take(spec);
      } else if (action.kind === "run") {
        if (flagged.length) flagged.forEach((word) => take(word));
        else for (const word of names) {
          if (!(action.local && isPackageName(word) && !word.includes("/") && word.indexOf("@") < 0 && isLocalBin(word, where))) take(word);
        }
      } else if (action.kind === "update") {
        const many = names.filter((word) => word.startsWith("!") || word.includes("*"));
        if ((many.length || !names.length) && !info) unnamed = true;
        const how = { tool, verb: action.verb, flags, global: global || action.global, elsewhere: action.elsewhere, dir: where };
        for (const word of names) if (!many.includes(word)) take(word, updateSpec(word, how));
      } else if (action.kind === "set") {
        for (const spec of names.map(pkgSetSpec)) if (spec) take(spec);
      } else if (action.kind === "add" && names.length) names.forEach((word) => take(word));
      else if ((action.kind === "lock" || action.bare) && !global && !info) {
        const lockTool = tool === "npx" ? "npm" : tool;
        const key = `${lockTool}:${where}`;
        const frozen = ["--frozen-lockfile", "--immutable"].some((f) => flags.has(f) && flags.get(f) !== "false");
        const edited = (lockTool === "npm" ? action.bare : lockTool !== "bun" && !frozen) || locks.get(key)?.edited;
        locks.set(key, { tool: lockTool, dir: where, ...edited && { edited } });
      }
    }
  }
  read(String(command ?? ""), cwd, false);
  return { packages: [...packages.values()], locks: [...locks.values()], other, ...unnamed && { unnamed }, ...variable && { variable } };
}

// src/hook/registry.mjs
var EXACT = /^[=v]*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
var COMPARATOR = /^(>=|<=|~>|[<>=~^]?)v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;
var MAX_RANGE = 256;
var exactVersion = (spec) => typeof spec === "string" ? EXACT.exec(spec)?.[1] ?? null : null;
async function fetchPackage(name, { full = false, signal, url = process.env.RINGOSEC_REGISTRY_URL || "https://registry.npmjs.org" } = {}) {
  const res = await fetch(`${url}/${encodeURIComponent(name).replace(/^%40/, "@")}`, {
    signal,
    headers: { accept: full ? "application/json" : "application/vnd.npm.install-v1+json" }
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`registry answered HTTP ${res.status}`);
  const doc = await res.json();
  if (typeof doc?.versions !== "object" || doc.versions === null) throw new Error("registry sent an unexpected response");
  return doc;
}
var compare2 = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
var numbers = (v) => v.split("+")[0].split(".").map(Number);
var ZERO = [0, 0, 0];
var MAX = [Infinity, 0, 0];
function bounds(text) {
  const match = COMPARATOR.exec(text);
  if (!match) return null;
  const [, operator, ...parts] = match;
  const open = parts.findIndex((p) => p === void 0 || /[xX*]/.test(p));
  if (open >= 0 && !/[~^]/.test(operator) && parts.slice(open).some((p) => /^\d/.test(p ?? ""))) return null;
  const [major, minor, patch] = parts.slice(0, open < 0 ? 3 : open).map(Number);
  if (major === void 0) return /^[<>]$/.test(operator) ? [ZERO, ZERO] : [ZERO, MAX];
  const low = [major, minor ?? 0, patch ?? 0];
  const nextMajor = [major + 1, 0, 0], nextMinor = minor === void 0 ? nextMajor : [major, minor + 1, 0];
  const next = patch === void 0 ? nextMinor : [major, minor, patch + 1];
  switch (operator) {
    case ">=":
      return [low, MAX];
    case ">":
      return [next, MAX];
    case "<":
      return [ZERO, low];
    case "<=":
      return [ZERO, next];
    case "~":
    case "~>":
      return [low, nextMinor];
    case "^":
      return [low, major > 0 ? nextMajor : minor > 0 ? nextMinor : next];
    default:
      return [low, next];
  }
}
function readRange(spec) {
  if (spec.length > MAX_RANGE) return null;
  const alternatives = spec.split("||").map((text) => {
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text.trim());
    const parts = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : text.replace(/([<>=~^])\s+/g, "$1").trim().split(/\s+/);
    return parts.map((part) => bounds(part || "*"));
  });
  return alternatives.flat().includes(null) ? null : alternatives;
}
function resolveVersion(doc, spec) {
  if (exactVersion(spec)) return exactVersion(spec);
  const tags = doc["dist-tags"] ?? {};
  const latest = exactVersion(tags.latest);
  if (!spec) return latest;
  if (Object.hasOwn(tags, spec)) return exactVersion(tags[spec]);
  const range = readRange(spec);
  if (!range) return null;
  const fits = (v) => exactVersion(v) === v && !v.split("+")[0].includes("-") && range.some((all) => all.every(([low, high]) => compare2(numbers(v), low) >= 0 && compare2(numbers(v), high) < 0));
  if (latest && fits(latest)) return latest;
  return Object.keys(doc.versions).filter(fits).sort((a, b) => compare2(numbers(b), numbers(a)))[0] ?? null;
}

// src/hook/decide.mjs
var NEW_RELEASE_MS = 72 * 36e5;
var DEADLINE_MS = 8e3;
var MAX_EDITED = 20;
var lockName = (tool, dir) => tool === "npm" && existsSync3(join3(dir, "npm-shrinkwrap.json")) ? "npm-shrinkwrap.json" : LOCK[tool][0];
function lockHome(tool, dir) {
  for (let at = dir; ; at = dirname2(at)) {
    const file = lockName(tool, at);
    if (existsSync3(join3(at, file))) {
      if (at === dir) return dir;
      const folder = relative(at, dir).split(sep).join("/");
      try {
        if (tool !== "npm") {
          if (coversWorkspace(at, folder)) return at;
        } else {
          const { packages } = parseJson(readFileSync3(join3(at, file), "utf8"));
          if (packages[""].workspaces && packages[folder]) return at;
        }
      } catch {
      }
    }
    if (existsSync3(join3(at, ".git")) || dirname2(at) === at) return dir;
  }
}
function overrideSpecs(overrides, locked) {
  const versions = /* @__PURE__ */ Object.create(null);
  for (const [path, entry] of Object.entries(locked)) {
    const name = entry?.name ?? path.split("node_modules/").at(-1);
    if (entry?.version) (versions[name] ??= {})[entry.version] = {};
  }
  return Object.entries(overrides && typeof overrides === "object" ? overrides : {}).filter(([, range]) => typeof range === "string" && range).map(([key, range]) => readSpec(`${key.replace(/(?!^)@.*$/, "")}@${range}`)).filter((spec) => spec && spec !== "other" && !versions[spec.name]?.[resolveVersion({ versions: versions[spec.name] ?? {} }, spec.spec)]);
}
function editedSpecs({ tool, dir }) {
  const home = lockHome(tool, dir);
  if (tool !== "npm") return [...new Set(unlocked(home, LOCK[tool][0]))].map(readSpec).filter(Boolean);
  let locked = {};
  try {
    locked = parseJson(readFileSync3(join3(home, lockName("npm", home)), "utf8")).packages ?? {};
  } catch {
  }
  const specs = /* @__PURE__ */ new Set();
  let overrides = [];
  for (const folder of /* @__PURE__ */ new Set(["", ...Object.keys(locked).filter((k) => !/(^|\/)node_modules\//.test(k))])) {
    let wanted;
    try {
      wanted = parseJson(readFileSync3(join3(home, folder, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (!folder) overrides = overrideSpecs(wanted?.overrides, locked);
    const fields = (from) => ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((f) => Object.entries(from?.[f] ?? {}).filter(([name]) => f !== "peerDependencies" || !from.peerDependenciesMeta?.[name]?.optional));
    const had = new Set(fields(locked[folder]).map(([name, range]) => `${name}@${range}`));
    for (const [name, range] of fields(wanted)) {
      const spec = `${name}@${range}`;
      if (typeof range === "string" && !had.has(spec) && !locked[`node_modules/${name}`]?.link) specs.add(spec);
    }
  }
  return [...specs].map(readSpec).filter(Boolean).concat(overrides);
}
var within = (signal, promise) => new Promise((done, fail) => {
  const abort = () => fail(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  promise.then(done, fail);
});
var idsOf = (hits) => [...new Set(hits.map((h) => h.id).filter((id) => /^[\w.-]{1,64}$/.test(id)))].sort();
var malwareLine = (label, hits) => {
  const links = idsOf(hits).map((id) => `${id}, https://osv.dev/vulnerability/${id}`).join("; ");
  return `${label} is reported as malicious${links && ` (${links})`}. Do not install it.`;
};
var unloaded = (hits) => idsOf(hits.filter((h) => h.unchecked && h.severity !== "MALWARE"));
var LOCK = {
  npm: ["package-lock.json", " with lockfileVersion 2 or 3"],
  pnpm: ["pnpm-lock.yaml", " with lockfileVersion 9.0"],
  yarn: ["yarn.lock", ""]
};
async function decide(parsed, { lookup, registryUrl, signal = AbortSignal.timeout(DEADLINE_MS), now = Date.now() }) {
  const block = [], warn = [];
  let unreached = false;
  const missed = (e) => {
    unreached ||= e?.name === "TimeoutError" || /^(fetch failed|cannot reach)/.test(e?.message);
  };
  const ask = (packages) => {
    const malware = /* @__PURE__ */ new Map();
    return within(signal, Promise.resolve().then(() => lookup(packages, { partial: true, malware }))).catch((e) => {
      missed(e);
      return malware.size ? [...malware.values()].flat() : null;
    });
  };
  const document = (name, full) => fetchPackage(name, { full, signal, url: registryUrl }).catch((e) => {
    missed(e);
    throw e;
  });
  async function checkPackage({ name, spec, ranged, guess }) {
    if (!isPackageName(name)) return;
    const note = (text2) => warn.push([name, text2]);
    const exact = exactVersion(spec);
    const early = exact && ask([{ name, version: exact }]);
    let doc, failed2 = false;
    try {
      doc = await document(name);
    } catch {
      failed2 = true;
    }
    let version = exact ?? (doc ? resolveVersion(doc, spec) : null);
    if (doc && (guess || ranged && !version)) {
      version = resolveVersion(doc);
      note(`${name}: the version this update would fetch is not known, so the newest release was checked.`);
    }
    const label = version ? `${name}@${version}` : name;
    if (failed2) {
      note(`not checked: ${label} (registry did not answer)`);
      if (!version && signal.aborted) return;
    }
    const unresolved = Boolean(doc) && !version;
    const published = unresolved ? Object.keys(doc.versions).filter((v) => exactVersion(v) === v) : [];
    const found = await (early ?? ask(published.length ? published.map((v) => ({ name, version: v })) : [version ? { name, version } : { name }]));
    if (doc === null) {
      if (!found?.length) note(`${name} is not on the public npm registry.`);
    }
    if (!found) return note(`not checked: ${label} (OSV did not answer)`);
    const missing = unloaded(found);
    if (missing.length) note(`not fully checked: ${label} (OSV details of ${missing.join(", ")} did not load)`);
    const hits = found.filter((h) => !h.unchecked || h.severity === "MALWARE");
    const malware = hits.filter((h) => h.severity === "MALWARE");
    if (unresolved) {
      const bad = new Set(malware.map((h) => h.version));
      if (published.length && published.every((v) => bad.has(v))) return block.push([name, malwareLine(`${name} (every published version)`, malware)]);
      const some = malware.length ? ` It has a malware report for some versions (${idsOf(malware).join(", ")}).` : "";
      return note(`${name}: this version range is not resolved, so no version was checked.${some}`);
    }
    if (malware.length) return block.push([name, malwareLine(label, malware)]);
    if (failed2 && !version) {
      if (hits.length) note(`${name} has reports for some versions (${idsOf(hits).join(", ")}).`);
      return;
    }
    if (hits.length) note(`${label} has known advisories: ${idsOf(hits).join(", ")}.`);
    if (!doc) return;
    if (doc.versions[version]?.hasInstallScript === true) note(`${label} runs an install script.`);
    if (!(now - Date.parse(doc.modified) < NEW_RELEASE_MS)) return;
    try {
      const time = Date.parse((await document(name, true))?.time?.[version]);
      if (now - time < NEW_RELEASE_MS) note(`${label} was published less than 72 hours ago (${new Date(time).toISOString()}).`);
    } catch {
      note(`not checked: the publish date of ${label} (registry did not answer)`);
    }
  }
  async function checkLock({ tool, dir, edited: edited2 }) {
    const skip = (text2) => warn.push(["", `not checked: ${text2}`]);
    if (!(tool in LOCK)) return skip(`the ${tool} lockfile (only npm, pnpm and Yarn lockfiles are read)`);
    if (dir === null) return skip("the lockfile (the folder is not written out in the command)");
    const home = lockHome(tool, dir);
    const file = lockName(tool, home);
    let all;
    try {
      all = readLockfile(home, { file, fresh: edited2 && [] }).packages;
    } catch {
      return skip(`the lockfile (no readable ${file}${LOCK[tool][1]})`);
    }
    const packages = all.filter((p) => isPackageName(p.name) && exactVersion(p.version) === p.version);
    const invalid = all.length - packages.length;
    if (invalid) skip(`${invalid} ${file} ${invalid === 1 ? "entry" : "entries"} without a valid name and version`);
    if (!packages.length) return;
    const hits = await ask(packages);
    if (!hits) return skip(`${file} packages (OSV did not answer)`);
    const missing = unloaded(hits);
    if (missing.length) warn.push(["", `not fully checked: ${file} packages (OSV details of ${missing.join(", ")} did not load)`]);
    const bad = /* @__PURE__ */ new Map();
    for (const h of hits.filter((h2) => h2.severity === "MALWARE")) {
      const label = `${h.package}@${h.version}`;
      bad.set(label, [...bad.get(label) ?? [], h]);
    }
    for (const [label, found] of bad) block.push([label, malwareLine(label, found)]);
  }
  if (parsed.unnamed) warn.push(["", "not checked: an update without package names changes many packages at once"]);
  if (parsed.variable) warn.push(["", "not checked: a package named through a variable"]);
  const edited = parsed.locks.filter((l) => l.edited && l.dir !== null).flatMap(editedSpecs);
  const named = edited.filter((e) => e !== "other");
  if (named.length > MAX_EDITED) warn.push(["", `not checked: ${named.length - MAX_EDITED} more of the new names in package.json`]);
  if (parsed.other || named.length < edited.length) warn.push(["", "not checked: a git, URL, tarball, folder or workspace package (no registry lookup)"]);
  await Promise.all([...parsed.packages, ...named.slice(0, MAX_EDITED)].map(checkPackage).concat(parsed.locks.map(checkLock)));
  if (unreached && proxyHint()) warn.push(["~", proxyHint().slice(2)]);
  const order2 = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const text = (lines2) => [...new Set(lines2.sort((a, b) => order2(a[0], b[0]) || order2(a[1], b[1])).map(([, line]) => `Ringo Security: ${line}`))].join("\n");
  if (block.length) {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: text(block) } };
  }
  if (!warn.length) return null;
  const lines = text(warn);
  return { systemMessage: lines, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: lines } };
}

// src/hook/cursor.mjs
var answer = (permission, text) => process.stdout.write(
  JSON.stringify({ permission, user_message: text, agent_message: text }),
  () => process.exit(0)
);
var failed = () => answer("allow", "Ringo Security: not checked: the hook failed");
async function main() {
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
  const { command, cwd, workspace_roots: roots } = JSON.parse(input);
  if (typeof command !== "string") throw new TypeError("no command");
  const parsed = parse(command, cwd || roots?.[0]);
  if (!parsed.packages.length && !parsed.locks.length && !parsed.other && !parsed.unnamed && !parsed.variable) process.exit(0);
  const out = await decide(parsed, { lookup: (packages, options) => lookupAdvisories(packages, void 0, options) });
  if (!out) process.exit(0);
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  if (reason) answer("deny", reason);
  else answer("allow", out.systemMessage);
}
process.stdout.on("error", () => process.exit(0));
process.on("uncaughtException", failed);
main().catch(failed);
