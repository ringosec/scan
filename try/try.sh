#!/usr/bin/env bash
# Runs the tests on the base commit, then on the planned file sets, and reports the first green one.
# The repo and its packages are untrusted, and every attempt runs in a fresh copy of the checkout.
# This does not stop a hostile package from faking a pass; `open` only ever commits the hashed plan.
#
# cwd: the checkout. Env: PLAN_FILE PLAN_SHA256 TARGET_PATH TEST_COMMAND GITHUB_OUTPUT
# GITHUB_STEP_SUMMARY RUNNER_TEMP RINGOSEC_TRY_SECONDS RINGOSEC_GITLAB (optional)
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

# A test job has neither submodules nor LFS files. Read before any package runs.
missing=$(node -e '
import(require("url").pathToFileURL(process.argv[1])).then((m) => process.stdout.write(m.notCheckedOut(".")));
' "$(dirname "$0")/../src/checkout.mjs") || missing=

version=$(node --version)
echo "ringosec: Node $version"
codes=
tries= # what each failed set of upgrades ended with, as a list for the summary
flaky=none # which tests failed once and then passed: none, base, upgrades or both
longest=0 # seconds the longest attempt took
no_install= # the sets where npm ci failed, for the pull request text
log=$work/log
: >"$log"

finish() { # result index reason base-exit exit
  local end
  end="ringosec_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  {
    printf 'result=%s\nindex=%s\nreason=%s\nbase-exit=%s\nexit=%s\nexit-codes={%s}\nno-install=%s\nflaky=%s\nnode=%s\n' \
      "$1" "$2" "$3" "$4" "$5" "${codes%,}" "${no_install:-none}" "$flaky" "$version"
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

# The default command needs a real test script, and one of only echo, true, : or exit 0 tests nothing (the same
# rule as in src/init.mjs); a custom one is taken as it is. One in watch mode would use up the whole time limit. With none, name a script
# the repo has: one of five fixed names, its own tests first, never other text from package.json, which is untrusted.
if [ "$TEST_COMMAND" = 'npm test' ]; then
  hint=$(node -e '
const { scripts } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "")); // a byte order mark, as in parseJson
const nothing = /^\s*(?:(?:echo(?:[ \t]+(?:"[^"`$\\]*"|\x27[^\x27]*\x27|[^\s"\x27`$\\&|;<>()]+))*|true|:|exit 0)[ \t]*(?:&&|;|$)\s*)+$/;
const watching = /(?:^|&&|;)\s*(?:\w+=[^\s"\x27&|;]*\s+)*(?:npx\s+)?(?:node(?:\s+-[^\s"\x27&|;]+)*|jest(?:\s+[^\s"\x27&|;]+)*)\s+--watch(?:All)?(?:=true)?(?=\s|$|;|&&)(?![^&|;]*(?:=false|&(?!&)))/;
const watch = scripts?.test && watching.test(scripts.test);
if (!watch && scripts?.test && !scripts.test.includes("no test specified") && (scripts.pretest || scripts.posttest || !nothing.test(scripts.test))) process.exit();
const other = ["test:unit", "test:ci", "build", "typecheck", "check"].find((name) => scripts?.[name] && typeof scripts[name] === "string" && !nothing.test(scripts[name]) && !watching.test(scripts[name]));
// A member may have set only its own test script.
const member = process.argv[2] !== process.argv[3] && !watch && !other ? ". The plan covers the whole lockfile, so the tests run in its folder: set test-command to a command that tests from there" : "";
console.log("no PR: " + (watch ? "the test script runs in watch mode and never ends" : "package.json has no test script") + (other ? `. To check upgrades with your ${other} script, set test-command: npm run ${other}` : member));
' "$test_dir/package.json" "$test_dir" "$TARGET_PATH") || hint='no PR: package.json has no test script'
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
      PLAN_FILE PLAN_SHA256 TARGET_PATH TEST_COMMAND
    { npm ci || npm ci; } && : >"$work/installed" && bash -eo pipefail -c "$command"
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

attempt base
[ -n "$late" ] || once_more base base
base=$rc
[ -z "$late" ] || out_of_time 'the run on the base commit did not finish' '' ''
[ "$base" = 0 ] || [ -e "$work/installed" ] || finish none '' "no PR: npm ci fails on the base commit (exit $base). If it needs a token, private packages are not reachable: the test job gets no secrets${missing:+. $missing}" "$base" ''
node_from='.nvmrc or .node-version sets the Node version'
[ -z "${RINGOSEC_GITLAB:-}" ] || node_from='Node comes from the image input'
[ "$base" = 0 ] || finish none '' "no PR: the tests fail on the base commit (exit $base) with Node $version. Check the test-command input${build_first:-;} $node_from${missing:+. $missing}" "$base" ''
rc= tried=0 broken=0
total=$(echo $sets | wc -w)
total=$((total))
for n in $sets; do
  [ $((limit - SECONDS)) -gt "$longest" ] || out_of_time "$tried of $total sets of upgrades tried" 0 "$rc"
  attempt "$n" "$n"
  # Only the full set: a second run for each smaller one would use up the time.
  if [ "$n" = 0 ] && [ -z "$late" ]; then once_more upgrades "$n" "$n"; fi
  [ -z "$late" ] || out_of_time "$tried of $total sets of upgrades tried" 0 ''
  [ "$rc" != 0 ] || finish green "$n" "tests pass with file set $n" 0 0
  tried=$((tried + 1))
  what='tests failed'
  [ -e "$work/installed" ] || { broken=$((broken + 1)); what='npm ci failed'; no_install+="${no_install:+,}$n"; }
  tries+="- $(sed -n "$((n + 1))p" <<<"$labels"): $what (exit $rc)"$'\n'
done
if [ -z "$sets" ]; then finish none '' 'no PR: the plan changes no file' 0 ''; fi
if [ "$broken" = "$tried" ]; then finish none '' 'no PR: npm ci fails with every candidate set of upgrades' 0 "$rc"; fi
[ "$broken" = 0 ] || finish none '' "no PR: the tests fail with every candidate set of upgrades that installed (npm ci failed on $broken of $tried)" 0 "$rc"
finish none '' 'no PR: the tests fail with every candidate set of upgrades' 0 "$rc"
