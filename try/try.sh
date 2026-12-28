#!/usr/bin/env bash
# Runs the tests on the base commit, then on the planned file sets, and reports the first green one.
# The repo and its packages are untrusted, and every attempt runs in a fresh copy of the checkout.
# This does not stop a hostile package from faking a pass; `open` only ever commits the hashed plan.
#
# cwd: the checkout. Env: PLAN_FILE PLAN_SHA256 TARGET_PATH TEST_COMMAND GITHUB_OUTPUT
# GITHUB_STEP_SUMMARY RUNNER_TEMP RINGOSEC_TRY_SECONDS RINGOSEC_GITLAB RESULTS_FILE (the last two optional)
set -euo pipefail

# Stop before the job limit (60 minutes in fix.yml, setup steps included), so we can still say why.
SECONDS=0
limit=${RINGOSEC_TRY_SECONDS:-3180}

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ringosec-try.XXXXXX")
trap 'rm -rf "$work"' EXIT
src=$PWD

# Checks the hash and the paths, writes set n to $work/sets/n (0 is the group, n is leaveOneOut[n-1]),
# and prints the numbers of the sets that change something.
sets=$(node -e '
const fs = require("fs"), path = require("path");
const [file, sha, target, out] = process.argv.slice(1);
const die = (why) => { console.error(`ringosec: ${why}`); process.exit(1); };
const text = fs.readFileSync(file);
if (require("crypto").createHash("sha256").update(text).digest("hex") !== sha) die("the plan does not match its sha256");
if (path.relative(".", target).split(path.sep)[0] === ".." || path.isAbsolute(target)) die("the path input is outside the repo");
const { group, leaveOneOut } = JSON.parse(text);
// A workspace member has the lockfile above it. The plan covers that whole lockfile, so the tests run in its folder.
const lock = Object.keys(group).find((name) => path.basename(name) === "package-lock.json");
const under = lock ? path.relative(path.dirname(lock), target) : "";
fs.writeFileSync(path.join(path.dirname(out), "test-dir"), under && under.split(path.sep)[0] !== ".." ? path.dirname(lock) : target);
[group, ...leaveOneOut.map((s) => s.files)].forEach((files, n) => {
  const entries = Object.entries(files);
  for (const [name, content] of entries) {
    const parts = name.split("/");
    if (!["package.json", "package-lock.json"].includes(parts.at(-1)) || parts.some((p) => ["", ".", "..", ".git", "node_modules"].includes(p))) die("unsafe path in the plan");
    fs.mkdirSync(path.join(out, `${n}`, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(out, `${n}`, name), content);
  }
  if (entries.length) console.log(`${n}`); // as text: Node colours a number when FORCE_COLOR is set
});
' "$PLAN_FILE" "$PLAN_SHA256" "$TARGET_PATH" "$work/sets")
test_dir=$(cat "$work/test-dir") # where npm ci and the tests run: TARGET_PATH, or the lockfile folder above it

# One line per set with its upgrades, for the summary. Read before any package runs. The names are
# untrusted: what is not a plain name or version character becomes `?`, so no line is markup or a command.
labels=$(node -e '
const { upgrades = [], leaveOneOut } = JSON.parse(require("fs").readFileSync(process.argv[1]));
const label = (list) => list.map((u) => "`" + `${u.name}@${u.to}`.replace(/[^\w@/.~+-]/g, "?").slice(0, 100) + "`").join(", ") || "no upgrade named";
console.log(label(upgrades));
for (const { includes = [] } of leaveOneOut) console.log(label(upgrades.filter((u) => includes.includes(u.name))));
' "$PLAN_FILE")

# The same lines with the packages of each set that have a patch for another version (see withPatches in src/fix/plan.mjs),
# and before them what to do about all of them. Read before any package runs.
patches=$(node -e '
const { upgrades = [], leaveOneOut } = JSON.parse(require("fs").readFileSync(process.argv[2]));
import(require("url").pathToFileURL(process.argv[1])).then(({ patchNote, plainNames }) => {
  const names = (list) => [...new Set(list.flatMap((u) => u.patched ?? []))];
  console.log(patchNote(names(upgrades)));
  console.log(plainNames(names(upgrades)));
  for (const { includes = [] } of leaveOneOut) console.log(plainNames(names(upgrades.filter((u) => includes.includes(u.name)))));
});
' "$(dirname "$0")/../src/fix/body.mjs" "$PLAN_FILE") || patches=
patch_note=$(head -n 1 <<<"$patches")

# The order to try the sets in, as three lines of numbers. `row`: sets that each hold the one before and more. `but`: for each
# set of the row, and then for the full set, the one with every upgrade but the one added there (0: none). `rest`: the others,
# largest first. A plan with few upgrades has no row. Read before any package runs.
order=$(node -e '
const { upgrades = [], leaveOneOut } = JSON.parse(require("fs").readFileSync(process.argv[1]));
const usable = process.argv[2].split("\n").map(Number).filter(Boolean);
const names = (n) => leaveOneOut[n - 1].includes ?? [];
const steps = usable.filter((n) => !leaveOneOut[n - 1].without && names(n).length > 1 && names(n).length < upgrades.length - 1);
const without = usable.filter((n) => leaveOneOut[n - 1].without);
const single = usable.filter((n) => !without.includes(n) && !steps.includes(n));
const count = (name) => steps.filter((n) => names(n).includes(name)).length;
const sorted = upgrades.map((u) => u.name).sort((a, b) => count(b) - count(a));
const row = !steps.length ? [] : sorted.slice(0, -1).flatMap((_, i) =>
  usable.find((n) => names(n).length === i + 1 && sorted.slice(0, i + 1).every((name) => names(n).includes(name))) ?? []);
const sizes = [0, ...row.map((n) => names(n).length), sorted.length];
const but = row.length ? sizes.slice(1).map((size, i) =>
  (size - sizes[i] === 1 && without.find((n) => leaveOneOut[n - 1].without === sorted[size - 1])) || 0) : [];
const rest = row.length ? single.filter((n) => !row.includes(n)) : [...without, ...usable.filter((n) => !without.includes(n))];
for (const list of [row, but, rest]) console.log(list.join(" "));
' "$PLAN_FILE" "$sets")
{ read -r row; read -r but; read -r rest; } <<<"$order" || : # empty last lines are gone from $order

# For RESULTS_FILE: the upgrades and which of them each set holds. Read before any package runs.
planned=$(node -e '
const { upgrades = [], leaveOneOut } = JSON.parse(require("fs").readFileSync(process.argv[1]));
console.log(JSON.stringify({
  upgrades: upgrades.map(({ name, from, to }) => ({ name, from, to })),
  sets: [upgrades.map((u) => u.name), ...leaveOneOut.map((s) => s.includes ?? [])],
}));
' "$PLAN_FILE")

# A test job has neither submodules nor LFS files. Read before any package runs.
missing=$(node -e '
import(require("url").pathToFileURL(process.argv[1])).then((m) => process.stdout.write(m.notCheckedOut(".")));
' "$(dirname "$0")/../src/checkout.mjs") || missing=

version=$(node --version)
echo "ringosec: Node $version"
codes=
tries= # what each failed set of upgrades ended with, as a list for the summary
lint_only=false # true if `npm test` only runs linters or type checks
snapshots=false # true if `npm test` rewrites its snapshots
touched=none # one letter per planned upgrade, see look()
record= # where Node writes the files the tests loaded, set only by look()
flaky=none # which tests failed once and then passed: none, base, upgrades or both
longest=0 # seconds the longest attempt took
failed= # the sets that failed, for the pull request text
no_install= # the sets where npm ci failed, for the pull request text
log=$work/log
: >"$log"

# What was tried and how it ended, as JSON, for later runs. It stays in the workflow run. A package could change
# it, so whoever reads it treats it as untrusted. A set that ran out of time did not fail, and blames no upgrade.
save_results() { # result index reason
  mkdir -p "$(dirname "$RESULTS_FILE")"
  rm -rf "$RESULTS_FILE"
  node -e '
const [file, planned, codes, noInstall, installed, late, result, index, reason] = process.argv.slice(1);
const { upgrades, sets } = JSON.parse(planned);
const { base, ...exits } = JSON.parse(codes); // number keys lose their order
const ended = (exit, install, last) => (exit === 0 ? "passed" : late && last ? "out of time" : install ? "tests failed" : "npm ci failed");
const ran = [...codes.matchAll(/"(\d+)":/g)].map((m) => m[1]), out = noInstall.split(",");
const tried = ran.map((n) => ({ upgrades: sets[n], ended: ended(exits[n], !out.includes(n), n === ran.at(-1)), exit: exits[n] }));
const failed = (t) => ["tests failed", "npm ci failed"].includes(t?.ended);
const green = result === "green" ? sets[index] : [];
const blame = ({ name }) => {
  if (green.includes(name)) return "passed";
  const alone = tried.find((t) => t.upgrades.length === 1 && t.upgrades[0] === name);
  if (failed(alone)) return alone.ended;
  // The green set failed with this one added.
  const added = green.length && tried.find((t) => failed(t) && t.upgrades.length === green.length + 1
    && t.upgrades.includes(name) && green.every((other) => t.upgrades.includes(other)));
  return added ? added.ended : "unknown";
};
require("fs").writeFileSync(file, JSON.stringify({
  schemaVersion: 1,
  date: new Date().toISOString(),
  commit: process.env.GITHUB_SHA,
  path: process.env.TARGET_PATH,
  node: process.version,
  testCommand: process.env.TEST_COMMAND,
  result,
  reason,
  base: base === undefined ? "not run" : ended(base, installed, !ran.length),
  tried,
  upgrades: upgrades.map((u) => ({ ...u, result: blame(u) })),
}, null, 2) + "\n");
' "$RESULTS_FILE" "$planned" "{${codes%,}}" "$no_install" "$([ ! -e "$work/installed" ] || echo 1)" "${late:-}" "$1" "$2" "$3"
}

finish() { # result index reason base-exit exit
  if [ -n "${RESULTS_FILE:-}" ]; then save_results "$1" "$2" "$3" || echo 'ringosec: the results of this run could not be saved'; fi
  local end
  end="ringosec_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  {
    printf 'result=%s\nindex=%s\nreason=%s\nbase-exit=%s\nexit=%s\nexit-codes={%s}\nno-install=%s\nfailed=%s\nflaky=%s\ntouched=%s\nlint-only=%s\nsnapshots=%s\nnode=%s\n' \
      "$1" "$2" "$3" "$4" "$5" "${codes%,}" "${no_install:-none}" "${failed:-none}" "$flaky" "$touched" "$lint_only" "$snapshots" "$version"
    printf 'log<<%s\n' "$end"
    tail -n 20 "$log" | cut -c 1-500
    printf '\n%s\n' "$end"
  } >>"$GITHUB_OUTPUT"
  echo "ringosec: $3" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
  local again=', the tests failed once and passed when run again.'
  case $flaky in
    base) again="On the base commit$again" ;;
    upgrades) again="With these upgrades$again" ;;
    both) again="On the base commit and with these upgrades$again" ;;
    *) again= ;;
  esac
  if [ -n "$again" ]; then printf '\n%s\n' "$again" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"; fi
  if [ "$1" != green ] && [ -n "$tries" ]; then printf '\nTried:\n\n%s' "$tries" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"; fi
  # What failed, closed by default. The output is untrusted: lastLines keeps it plain text in a fence. $rc is empty or 0 if nothing failed.
  if [ "$1" != green ] && [ "${rc:-0}" != 0 ]; then
    tail -n 20 "$log" | cut -c 1-500 | node -e '
import(require("url").pathToFileURL(process.argv[1])).then((m) => {
  const text = m.lastLines(require("fs").readFileSync(0, "utf8"));
  if (text) process.stdout.write(`\n<details><summary>Last lines of the output</summary>\n\n${text}\n\n</details>\n`);
});
' "$(dirname "$0")/../src/fix/body.mjs" >>"${GITHUB_STEP_SUMMARY:-/dev/null}" || true
  fi
  # On the run page too: the run stays green, so nobody opens the summary. Only our own words, no output.
  if [ "$1" != green ] && [ -n "${sets:-}" ]; then echo "::warning title=ringosec::$3"; fi
  exit 0
}

# The default command needs a script that proves something: the rules are in src/fix/test-script.mjs. A custom command is
# taken as it is. The hint names only fixed script names, never text from package.json, which is untrusted.
if [ "$TEST_COMMAND" = 'npm test' ]; then
  hint=$(node -e '
const [module, file, dir, target] = process.argv.slice(1);
import(require("url").pathToFileURL(module)).then(({ lintOnly, rewritesSnapshots, testScript }) => {
  const { scripts } = JSON.parse(require("fs").readFileSync(file, "utf8").replace(/^\uFEFF/, "")); // a byte order mark, as in parseJson
  const { why, other } = testScript(scripts);
  if (!why) return console.log(lintOnly(scripts) ? "lint" : rewritesSnapshots(scripts) ? "snapshots" : "");
  const says = { watch: "the test script runs in watch mode and never ends", changed: "the test script tests changed files only, so it can pass without running any test", passes: "the test script always passes, also when a test fails", hidden: "the test script can pass when a test fails", none: "package.json has no test script" };
  // A member may have set only its own test script.
  const member = dir !== target && why !== "watch" ? ". The plan covers the whole lockfile, so the tests run in its folder: set test-command to a command that tests from there" : "";
  console.log("no PR: " + says[why] + (other ? `. To check upgrades with your ${other} script, set test-command: npm run ${other}` : member));
});
' "$(dirname "$0")/../src/fix/test-script.mjs" "$test_dir/package.json" "$test_dir" "$TARGET_PATH") || hint='no PR: package.json has no test script'
  if [ "$hint" = lint ]; then lint_only=true hint=; fi
  if [ "$hint" = snapshots ]; then snapshots=true hint=; fi
  [ -z "$hint" ] || finish none '' "$hint" '' ''
  # Read now, before any package runs. Used only if the tests fail on the base commit; "if", because the cause is unknown.
  build_first=$(node -e '
const { scripts } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, ""));
const build = scripts.build && !/\bbuild\b/.test(`${scripts.pretest} ${scripts.test}`);
// The same two rules as src/init.mjs.
const browsers = /(?<![\w./-])playwright\s+test(?![\w:-])/.test(scripts.test) && !/(?<![\w./-])playwright\s+install(?![\w-])/.test(`${scripts.postinstall} ${scripts.prepare} ${scripts.pretest} ${scripts.test}`);
const need = [build && "a build", browsers && "Playwright browsers"].filter(Boolean).join(" and ");
const command = [build && "npm run build", browsers && "npx playwright install --with-deps", "npm test"].filter(Boolean).join(" && ");
if (need) console.log(`. If the tests need ${need} first, set test-command: ${command}.`);
' "$test_dir/package.json") || build_first=
fi

out_of_time() { # what-happened base-exit exit
  finish none '' "no PR: out of time after $((SECONDS / 60)) min, $1. A shorter test-command helps" "$2" "$3"
}

# attempt <name> [set]: fresh copy and HOME, the set's files on top, npm ci (once more if it fails, a download can drop), tests. Sets $rc,
# and $late if the time ran out before it ended.
attempt() {
  local copy=$work/repo home=$work/home start=$SECONDS stop pid
  rm -rf "$copy" "$home" "$work/installed"
  mkdir "$home"
  cp -a "$src" "$copy"
  if [ -n "${2-}" ]; then cp -R "$work/sets/$2/." "$copy/"; fi
  stop="stop_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  echo "ringosec: attempt $1"
  echo "::stop-commands::$stop"
  set -m # its own process group, so nothing it starts outlives the attempt
  (
    cd "$copy/$test_dir"
    command=$TEST_COMMAND
    export HOME=$home GITHUB_WORKSPACE=$copy
    unset GITHUB_OUTPUT GITHUB_ENV GITHUB_PATH GITHUB_STATE GITHUB_STEP_SUMMARY GITHUB_TOKEN GH_TOKEN \
      ACTIONS_RUNTIME_TOKEN ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL \
      PLAN_FILE PLAN_SHA256 TARGET_PATH TEST_COMMAND RESULTS_FILE
    { npm ci || npm ci; } && : >"$work/installed" && ${record:+env "NODE_V8_COVERAGE=$record"} bash -eo pipefail -c "$command"
  ) </dev/null >"$log" 2>&1 &
  pid=$!
  set +m
  # No watchdog process: the script itself watches the clock, so nothing is left behind.
  late=
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$SECONDS" -ge "$limit" ]; then late=1; kill -KILL -- "-$pid" 2>/dev/null || true; break; fi
    sleep 1
  done
  rc=0
  wait "$pid" || rc=$?
  kill -KILL -- "-$pid" 2>/dev/null || true
  cat "$log"
  printf '\n::%s::\n' "$stop"
  codes+="\"$1\":$rc,"
  [ $((SECONDS - start)) -le "$longest" ] || longest=$((SECONDS - start))
}

# once_more <word> <attempt arguments>: one flaky test must not cost the week's PR. Failed tests (not a failed
# npm ci) get one second run, if the time left covers the longest attempt so far. The first result stands unless the second run passes.
once_more() {
  local word=$1 first=$rc before=$codes
  shift
  [ "$rc" != 0 ] && [ -e "$work/installed" ] && [ $((limit - SECONDS)) -gt "$longest" ] || return 0
  codes=${codes%"\"$1\":$rc,"}
  echo 'ringosec: the tests failed, running them once more'
  attempt "$@"
  if [ "$rc" != 0 ]; then
    rc=$first codes=$before
    : >"$work/installed"
    return 0
  fi
  if [ "$flaky" = none ]; then flaky=$word; else flaky=both; fi
}

# npm 12 skips an install script that allowScripts does not cover and still exits 0. Only npm's own line counts, and no name from it is repeated.
blocked() { grep -Eq '^npm warn install-scripts [0-9]+ packages? had install scripts blocked because' "$log"; }

# A runner can find no test and still exit 0. True only if one says so and no line shows a test that ran; in doubt, tests ran.
# The log is untrusted, so only fixed patterns count and nothing from it is repeated.
no_tests() {
  sed $'s/\x1b\\[[0-9;]*m//g' "$log" >"$work/plain"
  grep -Eq '(^|[[:space:]])(ℹ|#) tests 0$|(^|[[:space:]])No (tests|test files) found, exiting with code 0' "$work/plain" &&
    ! grep -Eq '(^|[^0-9.])[1-9][0-9]* ([Tt]ests?|[Ss]pecs?|pass|passed|passing)([^a-z]|$)|([Tt]ests?|[Ss]pecs?|pass|passed|passing):? +[1-9]|(^|[[:space:]])(ok [1-9]|✓|✔|√|PASS )' "$work/plain"
}

attempt base
[ -n "$late" ] || once_more base base
base=$rc
unapproved=
if blocked; then unapproved='. npm blocked install scripts. If the tests need them, run npm install-scripts ls, approve those and commit package.json'; fi
[ -z "$late" ] || out_of_time 'the run on the base commit did not finish' '' ''
# npm's own words for a package.json changed without npm install. Its reason comes before a page of usage help, so keep only those lines.
if [ "$base" != 0 ] && [ ! -e "$work/installed" ] && grep -q '^npm [^ ]* `npm ci` can only install packages when your package.json and package-lock.json' "$log"; then
  awk '/^npm [^ ]+ (Missing|Invalid): / && !seen[$0]++ && ++n <= 20' "$log" >"$work/unmatched"
  if [ -s "$work/unmatched" ]; then cp "$work/unmatched" "$log"; fi
  finish none '' "no PR: package-lock.json does not match package.json on the base commit (npm ci: exit $base). Run npm install and commit package-lock.json${missing:+. $missing}" "$base" ''
fi
[ "$base" = 0 ] || [ -e "$work/installed" ] || finish none '' "no PR: npm ci fails on the base commit (exit $base). If it needs a token, private packages are not reachable: the test job gets no secrets${missing:+. $missing}" "$base" ''
node_from='.nvmrc or .node-version sets the Node version'
[ -z "${RINGOSEC_GITLAB:-}" ] || node_from='Node comes from the image input'
# The shell's code for a program it cannot find. npm passes it on. Its name comes from the repo, so it is not repeated.
if [ "$base" = 127 ]; then
  has="Node and what GitHub's ubuntu-latest image brings"
  [ -z "${RINGOSEC_GITLAB:-}" ] || has='only what the image input brings'
  finish none '' "no PR: the tests fail on the base commit (exit 127) with Node $version. A program they start is not installed in the test job, which has $has. Set test-command to a command that needs no other program${missing:+. $missing}$unapproved" 127 ''
fi
[ "$base" = 0 ] || finish none '' "no PR: the tests fail on the base commit (exit $base) with Node $version. Check the test-command input${build_first:-;} $node_from${missing:+. $missing}$unapproved" "$base" ''
! no_tests || finish none '' 'no PR: the test command says it ran no tests, so it cannot check an upgrade. Set test-command to the command that runs your tests' 0 ''
rc= tried=0 broken=0 best=
total=$(echo $sets | wc -w)
total=$((total))

# Out of time: a smaller set that passed is still a pull request.
spent() { # exit
  [ -z "$best" ] || pass
  out_of_time "$tried of $total sets of upgrades tried" 0 "$1"
}

# Which upgraded packages did the tests load? One more run of the set that passed, with Node listing the files, so that
# listing them cannot change a verdict. Sets $touched: r (loaded), n (not loaded) or u (unknown) per planned upgrade.
# ponytail: only for `node --test`, the one runner src/fix/touched.mjs can answer for; add a runner there first.
look() {
  local before=$codes seen
  [ $((limit - SECONDS)) -gt "$longest" ] || return 0
  node -e '
const [command, file] = process.argv.slice(1);
const script = /\bnpm (t|test|run test)\b/.test(command) ? JSON.parse(require("fs").readFileSync(file)).scripts.test : "";
process.exit(/\bnode\s([^&|;\n]*\s)?--test(\s|$)/m.test(`${command}\n${script}`) ? 0 : 1);
' "$TEST_COMMAND" "$test_dir/package.json" 2>/dev/null || return 0
  record=$work/record
  mkdir "$record"
  echo 'ringosec: the tests passed, running them once more to see which upgraded packages they load'
  attempt loaded "$best"
  if [ "$rc" = 0 ] && [ -z "$late" ]; then
    seen=$(node -e '
const [module, root, coverage, planned] = process.argv.slice(1);
import(require("url").pathToFileURL(module)).then((m) => {
  const names = JSON.parse(planned).upgrades.map((u) => u.name);
  const found = m.touched({ root, coverage, names });
  process.stdout.write(names.map((name) => ({ ran: "r", "not seen": "n" })[found[name]] ?? "u").join(""));
});
' "$(dirname "$0")/../src/fix/touched.mjs" "$work/repo/$test_dir" "$record" "$planned") || seen=
    touched=${seen:-none}
  fi
  rm -rf "$record"
  # This run is not one of the attempts: it leaves nothing for the results.
  record= late= rc=0 codes=$before
}

pass() {
  look
  cp "$work/best.log" "$log"
  finish green "$best" "tests pass with file set $best" 0 0
}

# try_set <set>: sets $rc, and $best if the tests pass.
try_set() {
  local what='tests failed' patched
  [ $((limit - SECONDS)) -gt "$longest" ] || spent "$rc"
  attempt "$1" "$1"
  # Only the full set: a second run for each smaller one would use up the time.
  if [ "$1" = 0 ] && [ -z "$late" ]; then once_more upgrades "$1" "$1"; fi
  [ -z "$late" ] || spent ''
  if [ "$rc" = 0 ]; then
    best=$1
    cp "$log" "$work/best.log"
    return 0
  fi
  tried=$((tried + 1))
  failed+="${failed:+,}$1"
  # Not blocked on the base commit: an approval for the old version only, and npm install-scripts ls would list nothing.
  if [ -z "$unapproved" ] && [ -e "$work/installed" ] && blocked; then
    unapproved='. npm blocked install scripts of the new versions. If the tests need them, allow those versions in allowScripts in package.json'
  fi
  [ -e "$work/installed" ] || { broken=$((broken + 1)); what='npm ci failed'; no_install+="${no_install:+,}$1"; }
  patched=
  [ -e "$work/installed" ] || patched=$(sed -n "$(($1 + 2))p" <<<"$patches")
  tries+="- $(sed -n "$(($1 + 1))p" <<<"$labels"): $what (exit $rc)${patched:+, patches/ holds a patch for another version of \`$patched\`}"$'\n'
}

case $'\n'$sets$'\n' in *$'\n0\n'*) try_set 0 ;; esac
[ -z "$best" ] || pass
# Halve the row to the first upgrade that makes the tests fail, then try every upgrade but that one.
# ponytail: a second bad upgrade is not searched for, so the good ones after the first wait for a later run.
row=($row) but=($but) lo=0 hi=${#row[@]}
while [ "$lo" -lt "$hi" ]; do
  mid=$(((lo + hi - 1) / 2))
  try_set "${row[$mid]}"
  if [ "$rc" = 0 ]; then lo=$((mid + 1)); else hi=$mid; fi
done
other=${but[$hi]:-0}
if [ "$other" != 0 ] && [ "$other" != "$best" ]; then try_set "$other"; fi
[ -z "$best" ] || pass
for n in $rest; do
  try_set "$n"
  [ -z "$best" ] || pass
done
if [ -z "$sets" ]; then finish none '' 'no PR: the plan changes no file' 0 ''; fi
if [ "$broken" = "$tried" ]; then finish none '' "no PR: npm ci fails with every candidate set of upgrades${patch_note:+. $patch_note}" 0 "$rc"; fi
[ "$broken" = 0 ] || finish none '' "no PR: the tests fail with every candidate set of upgrades that installed (npm ci failed on $broken of $tried)$unapproved" 0 "$rc"
finish none '' "no PR: the tests fail with every candidate set of upgrades$unapproved" 0 "$rc"
