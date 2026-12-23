// src/advisories.mjs
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
var OTHER = ["yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "npm-shrinkwrap.json"];
var ONLY = "only package-lock.json with lockfileVersion 2 or 3 (npm 7+) is read";
var isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function readLock(dir, file) {
  const path = join(dir, file);
  if (!existsSync(path)) {
    const other = OTHER.find((f) => existsSync(join(dir, f)));
    throw new Error(other ? `${other} is not supported; ${ONLY}` : `no package-lock.json in ${dir}; ${ONLY}`);
  }
  let lock;
  try {
    lock = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`package-lock.json is not valid JSON: ${e.message}`);
  }
  if (!isObject(lock)) throw new Error("malformed package-lock.json: not an object");
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) throw new Error(`lockfileVersion ${lock.lockfileVersion} is not supported; ${ONLY}`);
  if (!isObject(lock.packages)) throw new Error('malformed package-lock.json: "packages" is missing or not an object');
  return lock.packages;
}
function directKeys(packages) {
  const direct = /* @__PURE__ */ new Set();
  for (const [from, entry] of Object.entries(packages)) {
    if (from.includes("node_modules/")) continue;
    const declared = { ...entry.dependencies, ...entry.devDependencies, ...entry.optionalDependencies, ...entry.peerDependencies };
    for (const name of Object.keys(declared)) {
      const parts = from ? from.split("/") : [];
      for (let i = parts.length; i >= 0; i--) {
        const key = [...parts.slice(0, i), "node_modules", name].join("/");
        if (Object.hasOwn(packages, key)) {
          direct.add(key);
          break;
        }
      }
    }
  }
  return direct;
}
function readLockfile(dir, file = "package-lock.json") {
  const packages = readLock(dir, file);
  for (const [key, entry] of Object.entries(packages)) {
    if (!isObject(entry) || ["version", "name", "resolved"].some((f) => entry[f] !== void 0 && typeof entry[f] !== "string")) {
      throw new Error(`malformed package-lock.json: bad entry "${key}"`);
    }
  }
  const direct = directKeys(packages);
  const skipped = { workspace: 0, git: 0, file: 0, noVersion: 0 };
  const found = /* @__PURE__ */ new Map();
  for (const [key, entry] of Object.entries(packages)) {
    const at = key.lastIndexOf("node_modules/");
    if (entry.link) skipped.workspace++;
    if (entry.link || at < 0) continue;
    if (/^(git|github:)/.test(entry.resolved ?? "")) {
      skipped.git++;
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
    const name = entry.name ?? key.slice(at + "node_modules/".length);
    const id = `${name}@${entry.version}`;
    found.set(id, { name, version: entry.version, direct: direct.has(key) || found.get(id)?.direct === true });
  }
  return { packages: [...found.values()].sort((a, b) => order(a.name, b.name) || order(a.version, b.version)), skipped };
}
function compareVersions(a, b) {
  const split2 = (v) => {
    const [, core, pre] = /^([^-+]*)(?:-([^+]*))?/.exec(v);
    return [core.split(".").map(Number), pre?.split(".")];
  };
  const [ac, ap] = split2(a), [bc, bp] = split2(b);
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
function fixedIn(vuln, name, version) {
  for (const a of vuln.affected ?? []) {
    if (a.package?.ecosystem !== "npm" || a.package.name !== name) continue;
    for (const range of a.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;
      let inside = false;
      for (const e of range.events ?? []) {
        if (e.introduced !== void 0) inside = e.introduced === "0" || compareVersions(version, e.introduced) >= 0;
        else if (e.fixed !== void 0 && inside) {
          if (compareVersions(version, e.fixed) < 0) return e.fixed;
          inside = false;
        }
      }
    }
  }
  return null;
}
var isMalware = (record) => !record.withdrawn && ([record.id, ...record.aliases ?? []].some((id) => String(id).startsWith("MAL-")) || (record.database_specific?.cwe_ids ?? []).includes("CWE-506"));
var WAITS = [1e3, 3e3];
async function call(url, body, ms = 2e4, waits = WAITS) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(ms), ...body && { method: "POST", body: JSON.stringify(body) } }).catch((e) => {
        throw Object.assign(new Error(`cannot reach OSV (${e.cause?.code ?? e.cause?.message ?? e.message})`), { again: e.name === "TimeoutError" });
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
var RANK = ["MALWARE", "CRITICAL", "HIGH", "MODERATE", "LOW", "UNKNOWN"];
async function lookupAdvisories(packages, api = process.env.RINGOSEC_OSV_URL || "https://api.osv.dev", { partial = false, detailMs = 4e3 } = {}) {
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
  const out = [];
  for (let i = 0; i < ids.length; i += 8) {
    await Promise.all(ids.slice(i, i + 8).map(async (id) => {
      const details = call(`${api}/v1/vulns/${encodeURIComponent(id)}`, void 0, partial ? detailMs : void 0, partial ? [] : void 0);
      const vuln = await (partial ? details.catch(() => null) : details);
      if (vuln === null && partial) {
        for (const p of hits.get(id)) {
          out.push({ package: p.name, version: p.version, id, severity: id.startsWith("MAL-") ? "MALWARE" : "UNKNOWN", fixed: null, relation: p.direct ? "direct" : "transitive", summary: "", unchecked: true });
        }
        return;
      }
      if (vuln.withdrawn) return;
      const severity = isMalware(vuln) ? "MALWARE" : String(vuln.database_specific?.severity ?? "UNKNOWN").toUpperCase();
      for (const p of hits.get(id)) {
        out.push({ package: p.name, version: p.version, id, severity, fixed: fixedIn(vuln, p.name, p.version), relation: p.direct ? "direct" : "transitive", summary: vuln.summary ?? "" });
      }
    }));
  }
  const rank = (s) => RANK.indexOf(s) + 1 || RANK.length;
  return out.sort((a, b) => rank(a.severity) - rank(b.severity) || order(a.package, b.package) || compareVersions(a.version, b.version) || order(a.id, b.id));
}

// src/hook/decide.mjs
import { existsSync as existsSync3 } from "node:fs";
import { join as join3 } from "node:path";

// src/hook/parse.mjs
import { existsSync as existsSync2 } from "node:fs";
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
  let words = [], word = null, quote = null, redirect = false, heredoc = false;
  const endWord = () => {
    if (word === null) return;
    if (heredoc) heredocs.push(word);
    else if (!redirect) words.push(word);
    word = null;
    redirect = heredoc = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
    redirect = heredoc = false;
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
      redirect = true;
      heredoc = operator === "<<" || operator === "<<-";
    } else if (c === "\n") {
      endCommand();
      for (const end of heredocs.splice(0)) {
        while (i < command.length) {
          const next = command.indexOf("\n", i + 1);
          const line = command.slice(i + 1, next < 0 ? command.length : next);
          i = next < 0 ? command.length : next;
          if (line.trim() === end) break;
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
var VALUE_FLAGS = {
  npm: NPM_VALUE_FLAGS,
  npx: NPM_VALUE_FLAGS,
  pnpm: ["--registry", "--filter", "-F", "--tag", "--reporter"],
  yarn: ["--registry"],
  bun: ["--registry", "--filter"],
  bunx: []
};
var DIR_FLAGS = { npm: ["--prefix", "-C"], npx: ["--prefix"], pnpm: ["--prefix", "--dir", "-C"], yarn: ["--prefix", "--cwd"], bun: ["--prefix", "--cwd"], bunx: [] };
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
  ...Object.fromEntries(["command", "nohup", "corepack", "if", "elif", "while", "until", "then", "do", "else", "{", "!"].map((w) => [w, []]))
};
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
function readArgs(args, tool, run) {
  const names = [], packages = [];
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
    if (flag === "-p" || flag === "--package") {
      const v = value();
      if (v !== void 0) packages.push(v);
    } else if (DIR_FLAGS[tool].includes(flag)) dir = value() ?? null;
    else if (VALUE_FLAGS[tool].includes(flag)) value();
    else if (flag === "-g" || flag === "--global") global = true;
    else if (["-v", "--version", "-h", "--help"].includes(flag)) info = true;
  }
  return { names, packages, dir, global, info };
}
function subcommand(args, tool) {
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith("-")) return i;
    if (VALUE_FLAGS[tool].includes(args[i]) || DIR_FLAGS[tool].includes(args[i])) i++;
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
var NPM_INSTALL = ["in", "ins", "inst", "isntall", "it", "install-test"];
var NPM_CI = ["ci", "cit", "ic", "install-clean", "clean-install"];
function classify(tool, args) {
  if (tool === "npx" || tool === "bunx") return { kind: "run", args, local: true };
  const at = subcommand(args, tool);
  const sub = args[at];
  const rest = at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 1)];
  if (tool === "yarn") {
    if (at < 0) return { kind: "lock", args: rest };
    if (sub === "global" && args[at + 1] === "add") return { kind: "add", args: args.slice(at + 2) };
    if (sub === "install") return { kind: "lock", args: rest };
  }
  if (sub === "add" || tool === "bun" && sub === "a") return { kind: "add", args: rest };
  if ((sub === "install" || sub === "i" || tool === "npm" && NPM_INSTALL.includes(sub)) && tool !== "yarn") return { kind: "add", args: rest, bare: true };
  if (tool === "npm" && NPM_CI.includes(sub)) return { kind: "lock", args: rest };
  if (tool === "npm" && (sub === "exec" || sub === "x")) return { kind: "run", args: rest, local: true };
  if ((tool === "pnpm" || tool === "yarn") && sub === "dlx") return { kind: "run", args: rest };
  if (tool === "bun" && sub === "x") return { kind: "run", args: rest, local: true };
  return null;
}
function parse(command, cwd = process.cwd()) {
  const packages = /* @__PURE__ */ new Map(), locks = /* @__PURE__ */ new Map();
  let other = 0, here = cwd;
  const stack = [];
  const take = (word) => {
    const found = readSpec(word);
    if (found === "other") other++;
    else if (found) packages.set(`${found.name}@${found.spec ?? ""}`, found);
  };
  for (const words of split(String(command ?? ""))) {
    if (words === "(") {
      stack.push(here);
      continue;
    }
    if (words === ")") {
      here = stack.length ? stack.pop() : here;
      continue;
    }
    let i = 0, lookupOnly = false, prefix = null, duration = false;
    for (; i < words.length; i++) {
      const word = words[i];
      if (/^[A-Za-z_]\w*=/.test(word)) continue;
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
    const [program, ...args] = words.slice(i);
    if (!program || lookupOnly) continue;
    if (program === "cd") {
      here = literalDir(here, args.find((a) => a === "-" || !a.startsWith("-")));
      continue;
    }
    const tool = basename(program);
    if (!Object.hasOwn(VALUE_FLAGS, tool)) continue;
    const action = classify(tool, args);
    if (!action) continue;
    const { names, packages: flagged, dir, global, info } = readArgs(action.args, tool, action.kind === "run");
    const where = dir === void 0 ? here : literalDir(here, dir);
    if (action.kind === "run") {
      if (flagged.length) flagged.forEach(take);
      else for (const word of names) {
        if (!(action.local && isPackageName(word) && !word.includes("/") && word.indexOf("@") < 0 && isLocalBin(word, where))) take(word);
      }
    } else if (action.kind === "add" && names.length) names.forEach(take);
    else if ((action.kind === "lock" || action.bare) && !global && !info) {
      const lockTool = tool === "npx" ? "npm" : tool;
      locks.set(`${lockTool}:${where}`, { tool: lockTool, dir: where });
    }
  }
  return { packages: [...packages.values()], locks: [...locks.values()], other };
}

// src/hook/registry.mjs
var EXACT = /^[=v]*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
var RANGE = /^([~^]?)v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;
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
var compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
var numbers = (v) => v.split("+")[0].split(".").map(Number);
function resolveVersion(doc, spec) {
  if (exactVersion(spec)) return exactVersion(spec);
  const tags = doc["dist-tags"] ?? {};
  const latest = exactVersion(tags.latest);
  if (!spec) return latest;
  if (Object.hasOwn(tags, spec)) return exactVersion(tags[spec]);
  const range = RANGE.exec(spec);
  if (!range) return null;
  const [, operator, ...parts] = range;
  const [major, minor, patch] = parts.map((p) => p === void 0 || /[xX*]/.test(p) ? void 0 : Number(p));
  let low = [0, 0, 0], high = [Infinity, 0, 0];
  if (major !== void 0) {
    low = [major, minor ?? 0, patch ?? 0];
    if (minor === void 0 || operator === "^" && major > 0) high = [major + 1, 0, 0];
    else if (operator !== "^" || minor > 0 || patch === void 0) high = [major, minor + 1, 0];
    else high = [0, 0, patch + 1];
  }
  const fits = (v) => exactVersion(v) === v && !v.split("+")[0].includes("-") && compare(numbers(v), low) >= 0 && compare(numbers(v), high) < 0;
  if (latest && fits(latest)) return latest;
  return Object.keys(doc.versions).filter(fits).sort((a, b) => compare(numbers(b), numbers(a)))[0] ?? null;
}

// src/hook/decide.mjs
var NEW_RELEASE_MS = 72 * 36e5;
var DEADLINE_MS = 8e3;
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
async function decide(parsed, { lookup, registryUrl, signal = AbortSignal.timeout(DEADLINE_MS), now = Date.now() }) {
  const block = [], warn = [];
  const ask = (packages) => within(signal, Promise.resolve().then(() => lookup(packages, { partial: true }))).catch(() => null);
  const document = (name, full) => fetchPackage(name, { full, signal, url: registryUrl });
  async function checkPackage({ name, spec }) {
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
    const version = exact ?? (doc ? resolveVersion(doc, spec) : null);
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
  async function checkLock({ tool, dir }) {
    const skip = (text2) => warn.push(["", `not checked: ${text2}`]);
    if (tool !== "npm") return skip(`the ${tool} lockfile (only npm lockfiles are read)`);
    if (dir === null) return skip("the lockfile (the folder is not written out in the command)");
    const file = existsSync3(join3(dir, "npm-shrinkwrap.json")) ? "npm-shrinkwrap.json" : "package-lock.json";
    let all;
    try {
      all = readLockfile(dir, file).packages;
    } catch {
      return skip(`the lockfile (no readable ${file} with lockfileVersion 2 or 3)`);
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
  if (parsed.other) warn.push(["", "not checked: a git, URL, tarball, folder or workspace package (no registry lookup)"]);
  await Promise.all([...parsed.packages.map(checkPackage), ...parsed.locks.map(checkLock)]);
  const order2 = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const text = (lines2) => [...new Set(lines2.sort((a, b) => order2(a[0], b[0]) || order2(a[1], b[1])).map(([, line]) => `Ringo Security: ${line}`))].join("\n");
  if (block.length) {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: text(block) } };
  }
  if (!warn.length) return null;
  const lines = text(warn);
  return { systemMessage: lines, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: lines } };
}

// src/hook/main.mjs
var answer = (out) => out ? process.stdout.write(JSON.stringify(out), () => process.exit(0)) : process.exit(0);
function failed() {
  const text = "Ringo Security: not checked: the hook failed";
  answer({ systemMessage: text, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } });
}
async function main() {
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
  const { tool_input: { command }, cwd } = JSON.parse(input);
  if (typeof command !== "string") throw new TypeError("no command");
  const parsed = parse(command, cwd);
  if (!parsed.packages.length && !parsed.locks.length && !parsed.other) return answer(null);
  answer(await decide(parsed, { lookup: (packages, options) => lookupAdvisories(packages, void 0, options) }));
}
process.stdout.on("error", () => process.exit(0));
process.on("uncaughtException", failed);
main().catch(failed);
