// The command parser behind the coding-agent hook. Pure input/output: nothing is executed.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/hook/parse.mjs';

const root = mkdtempSync(join(tmpdir(), 'parse-'));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
writeFileSync(join(root, 'node_modules', '.bin', 'tsc'), '');
mkdirSync(join(root, 'sub'));

const specs = (command, cwd = root) => parse(command, cwd).packages.map((p) => (p.spec ? `${p.name}@${p.spec}` : p.name));
const locks = (command, cwd = root) => parse(command, cwd).locks.map((l) => `${l.tool}:${l.dir}`);
const is = (command, expected) => assert.deepEqual(specs(command), expected, command);

test('every install form names its packages', () => {
  for (const c of ['npm i bad', 'npm install bad', 'npm add bad', 'pnpm add bad', 'pnpm install bad', 'yarn add bad', 'yarn global add bad',
    'bun add bad', 'bun i bad', 'npx bad', 'bunx bad', 'bun x bad', 'pnpm dlx bad', 'yarn dlx bad', 'npm exec bad', 'npm x -- bad']) is(c, ['bad']);
  is('npm i a b@1.0.0 @s/c@^2 d@beta', ['a', 'b@1.0.0', '@s/c@^2', 'd@beta']);
  is('npm i -D JSONStream', ['JSONStream']);
});

test('chained commands, prefixes and pipes', () => {
  is('cd sub && npm i bad', ['bad']);
  is('npm i a; npm i b || npm i c | cat & npm i d\nnpm i e', ['a', 'b', 'c', 'd', 'e']);
  is('(npm i a)', ['a']);
  is('CI=1 FOO="a b" sudo -E env X=1 command time npm i bad', ['bad']);
  is('sudo -u root /usr/local/bin/npm i bad', ['bad']);
  is('npm i bad 2>&1 > out.log', ['bad']);
  is('npm i bad &>/dev/null', ['bad']);
  is('npm i \\\n  bad', ['bad']);
});

test('quoting', () => {
  is('echo "npm i bad"', []);
  is("echo 'x && npm i bad'", []);
  is('git commit -m "fix; npm i bad"', []);
  is('npm i "bad@>= 1.0 < 2"', ['bad@>= 1.0 < 2']);
  is("npm i 'b'ad", ['bad']);
  is('# npm i bad', []);
  is('ls # ; npm i bad', []);
  is('cat <<\'EOF\' > notes.md\nnpm i bad\nEOF\nnpm i good', ['good']);
});

test('malformed input never throws', () => {
  for (const c of ['', '   ', 'npm i "bad', "npm i 'bad", 'npm i bad\\', '))((', 'npm i >', 'cat <<', 'cd', 'sudo', 'npx', 'npm', 'npm --prefix', 'npx -p']) {
    assert.doesNotThrow(() => parse(c, root), c);
  }
  assert.doesNotThrow(() => parse(undefined, undefined));
  is('npm i $PKG ${A} $(cat x) `cat y` a*', []);
});

test('flags and their values are not packages', () => {
  is('npm --loglevel silent i --registry https://r.example -w web --tag next bad', ['bad']);
  is('npm i --registry=https://r.example --save-exact bad', ['bad']);
  is('pnpm --filter web add -w bad', ['bad']);
  is('yarn add -W -D bad', ['bad']);
});

test('npx: only the package run and -p values', () => {
  is('npx -y create-thing@1 my-app other', ['create-thing@1']);
  is('npx -p a --package=b run-it arg', ['a', 'b']);
  is('npx -c "bad" ', []);
  is('npm exec --package=a -- run-it', ['a']);
  is('pnpm dlx bad arg', ['bad']);
});

test('npx runs a local bin from node_modules/.bin: nothing to check', () => {
  is('npx tsc --noEmit', []);
  is('cd sub && npx tsc', []);
  is('npm exec tsc', []);
  is('npx tsc@5.0.0', ['tsc@5.0.0']);
  is('pnpm dlx tsc', ['tsc']);
  is('npx -p tsc tsc', ['tsc']);
});

test('aliases check the real name', () => {
  is('npm i nice@npm:bad@1.0.0', ['bad@1.0.0']);
  is('yarn add @s/nice@npm:@t/bad', ['@t/bad']);
});

test('git, URL, tarball, folder and workspace specs are counted, not looked up', () => {
  const r = parse('npm i git+https://x.example/a.git github:o/r o/r#v1 https://x.example/a.tgz ./dir ../d /abs ~/d pkg.tgz a@file:../a b@workspace:* git@github.com:o/r.git .', root);
  assert.deepEqual(r.packages, []);
  assert.equal(r.other, 13);
});

test('bare installs name the lockfile folder', () => {
  for (const [c, tool] of [['npm install', 'npm'], ['npm i', 'npm'], ['npm ci', 'npm'], ['pnpm install', 'pnpm'], ['pnpm i', 'pnpm'],
    ['yarn', 'yarn'], ['yarn install --frozen-lockfile', 'yarn'], ['bun install', 'bun'], ['bun i', 'bun']]) {
    assert.deepEqual(locks(c), [`${tool}:${root}`], c);
  }
  assert.deepEqual(locks('cd sub && npm ci'), [`npm:${join(root, 'sub')}`]);
  assert.deepEqual(locks('npm ci --prefix sub'), [`npm:${join(root, 'sub')}`]);
  assert.deepEqual(locks('npm --prefix=sub install'), [`npm:${join(root, 'sub')}`]);
  assert.deepEqual(locks('(cd sub && true); npm ci'), [`npm:${root}`]);
  assert.deepEqual(locks('cd "$DIR" && npm ci'), ['npm:null']);
});

test('pushd and popd move the lockfile folder like cd', () => {
  const sub = [`npm:${join(root, 'sub')}`], here = [`npm:${root}`], unknown = ['npm:null'];
  for (const [c, expected] of [
    ['pushd sub && npm ci && popd', sub],
    ['pushd sub >/dev/null; npm ci', sub],
    ['pushd -- sub && npm ci', sub],
    ['pushd sub && popd && npm ci', here],
    ['pushd sub || true; popd | cat; npm ci', here],
    ['pushd sub && cd .. && pushd sub && popd && npm ci', here],
    ['(pushd sub && true); npm ci', here],
    ['pushd sub && (popd) && npm ci', sub],
    ['pushd "$X" && npm ci', unknown],
    ['pushd && npm ci', unknown],
    ['pushd +1 && npm ci', unknown],
    ['pushd sub && popd -0 && npm ci', unknown],
    ['popd && npm ci', unknown],
    ['pushd sub && popd && popd && npm ci', unknown],
    ['cd "$X" && pushd sub && popd && npm ci', unknown],
    ['pushd sub && pushd +1 && popd && npm ci', unknown],
    ['(popd); npm ci', here],
  ]) assert.deepEqual(locks(c), expected, c);
});

test('not installs', () => {
  for (const c of ['ls -la', 'npm run build', 'npm test', 'npm run update x', 'npm dedupe', 'npm init', 'npm init -y', 'yarn build', 'yarn --version', 'yarn -v',
    'command -v yarn', 'npm i -g', 'pnpm why x', 'bun test', 'bun run x', 'eval "npm i bad"']) {
    assert.deepEqual(parse(c, root), { packages: [], locks: [], other: 0 }, c);
  }
});

test('<< inside arithmetic is not a heredoc', () => {
  is('echo $((1<<2))\nnpm i bad', ['bad']);
  is('(( x = (1+1)<<2 ))\nnpm i bad', ['bad']);
  is('((npm i a); npm i b)', ['a', 'b']);
});

test('npm and bun install aliases', () => {
  for (const c of ['npm in bad', 'npm ins bad', 'npm inst bad', 'npm isntall bad', 'npm it bad', 'npm install-test bad', 'bun a bad']) is(c, ['bad']);
  for (const c of ['npm cit', 'npm ic', 'npm install-clean', 'npm clean-install']) assert.deepEqual(locks(c), [`npm:${root}`], c);
});

test('shell keywords and wrappers before the install', () => {
  for (const c of ['if npm i bad; then :; fi', 'while npm i bad; do :; done', 'until npm i bad; do :; done', 'nice npm i bad', 'nice -n 5 npm i bad',
    'nohup npm i bad', 'exec npm i bad', 'timeout 60 npm i bad', 'timeout -s KILL 60 npm i bad', 'corepack pnpm add bad']) is(c, ['bad']);
});

test('each wrapper has its own value flags', () => {
  for (const c of ['time -p npm i bad', 'command -p npm i bad', 'sudo --user root npm i bad', 'sudo -p pw npm i bad', 'env -u X npm i bad']) is(c, ['bad']);
});

test('npm -C and pnpm -F take a value', () => {
  is('npm -C sub i bad', ['bad']);
  is('pnpm -F x add bad', ['bad']);
  assert.deepEqual(locks('npm -C sub ci'), [`npm:${join(root, 'sub')}`]);
});

test('values of npm flags are never looked up', () => {
  is('npm i --otp 123456 bad', ['bad']);
  is('npm --before 2026-01-01 i bad', ['bad']);
  is('npm i --min-release-age 3 --install-strategy nested --location project bad', ['bad']);
});

test('every install alias npm lists, and value flags before the package', () => {
  for (const c of ['npm isnt evil', 'npm instal evil', 'npm insta evil', 'npm isnta evil', 'npm isntal evil',
    'pnpm --loglevel error add evil', 'pnpm --color never add evil', 'pnpm add --color always evil', 'pnpm --color add evil', 'pnpm --color=never add evil',
    'yarn add --mode skip-build evil', 'bun add --backend hardlink evil']) is(c, ['evil']);
  for (const c of ['npm install-ci-test', 'npm clean-install-test', 'npm sit', 'npm isntall-clean']) assert.deepEqual(locks(c), [`npm:${root}`], c);
  for (const c of ['npm isntaller evil', 'npm sitar evil', 'pnpm --loglevel error why evil', 'pnpm --color never run evil']) {
    assert.deepEqual(parse(c, root), { packages: [], locks: [], other: 0 }, c);
  }
});

test('create runs a create-* package, named the way `npm init` documents', () => {
  for (const c of ['npm create', 'npm init', 'npm innit', 'pnpm create', 'yarn create', 'bun create']) {
    is(`${c} foo`, ['create-foo']);
    is(`${c} foo@1 my-app other`, ['create-foo@1']);
    is(`${c} @scope`, ['@scope/create']);
    is(`${c} @scope@1`, ['@scope/create@1']);
    is(`${c} @scope/foo`, ['@scope/create-foo']);
  }
  is('npm create --yes vite@latest my-app -- --template react', ['create-vite@latest']);
  is('cd sub && pnpm create --allow-build esbuild vite', ['create-vite']);
});

test('a name that already starts with create-: each tool its own way', () => {
  is('npm create create-foo', ['create-create-foo']);
  is('bun create create-foo', ['create-create-foo']);
  is('pnpm create create-foo', ['create-foo']);
  is('pnpm create @scope/create-foo', ['@scope/create-foo']);
  is('yarn create create-foo', []); // Yarn 1 and Yarn 4 disagree
});

test('create with no registry package stays silent', () => {
  mkdirSync(join(root, '.bun-create', 'mine'), { recursive: true });
  for (const c of ['npm init --yes', 'npm create ./template', 'npm init ../template', 'npm init user/repo', 'npm init github:user/repo',
    'npm create git+https://x.example/a.git', 'pnpm create ./template', 'yarn create /abs', 'yarn create', 'bun create user/repo my-app',
    'bun create github.com/user/repo', 'bun create mine', 'bun create ./Component.tsx', 'bun create Component.tsx', 'bun create react',
    'bun create next', 'bun create elysia', 'npm create $NAME', 'pnpm init vite', 'yarn init vite', 'bun init vite']) {
    assert.deepEqual(parse(c, root), { packages: [], locks: [], other: 0 }, c);
  }
});

test('yarn workspace, pnpx and yarnpkg', () => {
  for (const c of ['yarn workspace web add bad', 'yarn workspace @s/web add -D bad', 'yarn --cwd sub workspace web add bad', 'yarn workspace web dlx bad',
    'pnpx bad', 'pnpx bad arg', 'pnpx --package=bad run-it', 'yarnpkg add bad', 'yarnpkg workspace web add bad']) is(c, ['bad']);
  for (const c of ['yarnpkg install', 'yarn workspace web install']) assert.deepEqual(locks(c), [`yarn:${root}`], c);
  for (const c of ['yarn workspace web run build', 'yarn workspace web build add', 'yarn workspaces foreach run add', 'yarn workspace', 'yarn workspace web',
    'yarn workspace add bad', 'pnpx', 'pnpx --version', 'yarnpkg build']) {
    assert.deepEqual(parse(c, root), { packages: [], locks: [], other: 0 }, c);
  }
});

test('a flag with a value before or after the command does not hide the install', () => {
  for (const c of ['yarn --modules-folder x add bad', 'yarn add --network-timeout 600000 bad', 'yarn --network-timeout=600000 add bad',
    'pnpm --store-dir .s add bad', 'pnpm --store-dir=.s add bad', 'pnpm add --virtual-store-dir .v bad', 'pnpm --modules-dir m --lockfile-dir . add bad',
    'bun add --cache-dir .c bad', 'bun -F web add bad', 'bun add --linker hoisted bad', 'npm --color always i bad', 'npm i --color false bad']) is(c, ['bad']);
  for (const [c, tool] of [['yarn --network-timeout 600000', 'yarn'], ['yarn --cache-folder .yc install', 'yarn'], ['yarn --mutex network install', 'yarn'],
    ['pnpm --store-dir .s install', 'pnpm'], ['pnpm --store-dir=.s install', 'pnpm'], ['bun --cache-dir .c install', 'bun'],
    ['npm --color always ci', 'npm']]) {
    // pnpm and Yarn also install what package.json names and the lockfile does not have yet.
    const edited = tool === 'pnpm' || tool === 'yarn';
    assert.deepEqual(parse(c, root), { packages: [], locks: [{ tool, dir: root, ...(edited && { edited }) }], other: 0 }, c);
  }
});

test('a flag without a value leaves the next word alone', () => {
  for (const c of ['npm --color i bad', 'pnpm --color add bad', 'pnpm --prefer-offline add bad', 'yarn --non-interactive add bad', 'yarn add --exact bad',
    'bun add --exact bad', 'bun add --catalog bad', 'bun add -c bad']) is(c, ['bad']);
  assert.deepEqual(locks('npm --color ci'), [`npm:${root}`]);
});

test('an update that names packages names them, with the version it would fetch', () => {
  const dir = join(root, 'updates');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { a: '^1.0.0', al: 'npm:real@~2.0.0', f: 'file:../f', c: 'catalog:' },
    devDependencies: { d: '1.x' } }));
  const got = (c) => parse(c, dir).packages;
  const range = [{ name: 'a', spec: '^1.0.0', ranged: true }];
  for (const c of ['npm update a', 'npm up a', 'npm u a', 'npm upgrade a', 'npm udpate a', 'pnpm up a', 'pnpm update a', 'pnpm upgrade a',
    'pnpm update --depth Infinity a', 'yarn upgrade a', 'yarn up -R a', 'bun update a', 'bun up a', 'cd src && npm update a']) assert.deepEqual(got(c), range, c);
  assert.deepEqual(got('npm update d al'), [{ name: 'd', spec: '1.x', ranged: true }, { name: 'real', spec: '~2.0.0', ranged: true }]);
  // With a version or tag, that is what is checked.
  for (const c of ['pnpm up a@latest', 'pnpm up a --tag latest', 'yarn upgrade a@latest']) assert.deepEqual(got(c), [{ name: 'a', spec: 'latest' }], c);
  // The newest release, whatever package.json says.
  for (const c of ['yarn up a', 'pnpm up -L a', 'pnpm update --latest a', 'yarn upgrade a --latest', 'bun update a -L', 'npm update -g a']) {
    assert.deepEqual(got(c), [{ name: 'a' }], c);
  }
  // Which version would be fetched cannot be told from here.
  for (const c of ['npm update b', 'npm update c', 'pnpm -r up a', 'pnpm --filter web up a', 'npm update -w web a', 'yarn workspace web upgrade a',
    'yarn global upgrade a', 'pnpm up -g a', 'cd "$X" && npm update a']) {
    assert.deepEqual(got(c).map(({ name, guess }) => [name, guess]), [[c.split(' ').at(-1), true]], c);
  }
  assert.equal(parse('npm update f', dir).other, 1);
  for (const c of ['npm update', 'npm update -g', 'pnpm up', 'pnpm up --latest', 'yarn upgrade', 'bun update', "pnpm up '@s/*'", "pnpm up '!a'", 'yarn global upgrade']) {
    assert.deepEqual(parse(c, dir), { packages: [], locks: [], other: 0, unnamed: true }, c);
  }
  assert.deepEqual(parse('npm update --help', dir), { packages: [], locks: [], other: 0 });
});

test('nvm exec, fnm exec and volta run are read through', () => {
  for (const c of ['nvm exec 20 npm i bad', 'nvm exec --silent v20.1.0 npm i bad', 'nvm exec lts/iron npm i bad', 'nvm exec --lts npm i bad',
    'nvm exec --lts=iron -- npm i bad', 'nvm exec my-alias npx bad', 'nvm exec npm i bad', 'nvm exec 20 -- npm i bad',
    'fnm exec npm i bad', 'fnm exec --using=20 npm i bad', 'fnm exec --using 20 -- npm i bad', 'fnm --log-level quiet exec --arch arm64 npm i bad',
    'fnm exec --fnm-dir /f --node-dist-mirror https://m.example --version-file-strategy local --resolve-engines false --corepack-enabled npm i bad',
    'volta run npm i bad', 'volta run --node 20 npm i bad', 'volta run --npm 10 --pnpm 9 --yarn 4 --env A=1 --bundled-npm npm i bad',
    'volta --verbose run --node=20 --no-pnpm --no-yarn -- npm i bad', 'sudo nvm exec 20 npm i bad']) is(c, ['bad']);
  for (const c of ['nvm use 20', 'nvm install 20', 'fnm install 20', 'volta install node', 'nvm exec 20 echo npm i bad', 'volta run --node npm i bad']) is(c, []);
});

test('the command given to claude mcp add and codex mcp add is read', () => {
  for (const c of ['claude mcp add x -- npx -y bad', 'claude mcp add x npx bad', 'claude mcp add -s user -t stdio x -- bunx bad', 'claude mcp add x -e A=1 -- npx -y bad',
    'claude mcp add x -e A=1 B=2 -- npx -y bad', 'claude mcp add -e A=1 -- x npx bad', 'claude mcp add x --scope=user -- env A=1 npx -y bad', 'claude mcp add x npx bad -- --flag',
    'codex mcp add x -- npx -y bad', 'codex mcp add x --env A=1 --env B=2 -- npx -y bad', 'codex -c a=b mcp add x -- pnpm dlx bad']) is(c, ['bad']);
  for (const c of ['claude mcp list', 'claude mcp remove npx bad', 'claude mcp get x', 'claude mcp add', 'claude mcp add x', 'claude mcp add x -- node server.js',
    'claude mcp add --transport http x https://example.com/mcp --header "A: npx bad"', 'codex mcp add x --url https://example.com/mcp', 'claude npx bad', 'codex exec "npx bad"']) is(c, []);
});

test('mise, asdf, direnv, doppler, op and dotenv are read through', () => {
  for (const c of ['mise exec -- npm i bad', 'mise x node@22 -- npm i bad', 'mise x node@22 python@3 -- npm i bad', 'asdf exec npm i bad',
    'direnv exec . npm i bad', 'doppler run -- npm i bad', 'op run -- npm i bad', 'dotenv -- npm i bad', 'sudo mise x -- npm i bad',
    'doppler run -- mise exec -- npm i bad', 'mise -C sub -q exec -j 2 -- npm i bad', 'doppler run npm i bad', 'doppler run -p web -c dev --only-secrets A -- npm i bad',
    'op --account me run --env-file .env --no-masking -- npm i bad', 'dotenv npm i bad', 'dotenv -e .env.local -v A=1 npm i bad', 'dotenv -c -- npm i bad',
    'dotenv -c test npm i bad', 'dotenv -f .env run -- npm i bad', 'dotenv run npm i bad']) is(c, ['bad']);
  for (const c of ['mise exec -- echo npm i bad', 'mise use node@22', 'mise install npm', 'asdf install nodejs', 'asdf exec echo npm i bad',
    'direnv allow .', 'direnv exec . echo npm i bad', 'doppler secrets', 'doppler run -- echo npm i bad', 'op read x', 'op run -- echo npm i bad',
    'dotenv -- echo npm i bad']) is(c, []);
});

test('volta install and mise use npm: install the npm packages they name', () => {
  for (const c of ['volta install bad', 'volta install node@22 bad yarn', 'volta --quiet install bad', 'mise use npm:bad', 'mise use -g npm:bad',
    'mise u node@22 npm:bad', 'mise install npm:bad', 'mise i -f npm:bad', 'mise -C sub use -j 2 -p mise.toml npm:bad', 'mise use --postinstall "echo hi" npm:bad',
    'sudo volta install bad', 'cd sub && mise use npm:bad']) is(c, ['bad']);
  is('volta install bad@1.0.0', ['bad@1.0.0']);
  is('mise use npm:@s/bad@1', ['@s/bad@1']);
  is('mise use "npm:bad[os=linux]@1.0.0"', ['bad@1.0.0']);
  for (const c of ['volta install node@22 yarn', 'volta install npm pnpm@9', 'volta list', 'volta uninstall x', 'volta pin node@22', 'mise use node@22', 'mise use cargo:ripgrep',
    'mise use --remove npm:x', 'mise ls npm:x', 'mise uninstall npm:x']) is(c, []);
  assert.equal(parse('mise use npm:github:o/r', root).other, 1);
  assert.equal(parse('volta install $X', root).variable, true);
});

test('stdbuf, setsid, caffeinate and watch before a command', () => {
  for (const c of ['stdbuf -oL npm i bad', 'stdbuf -o L npm i bad', 'stdbuf --output=L --error L npm i bad', 'setsid npm i bad', 'setsid -w npm i bad',
    'caffeinate npm i bad', 'caffeinate -dims -t 60 npm i bad', 'watch npm i bad', 'watch -n 5 npm i bad', 'watch -n5 --color npm i bad']) is(c, ['bad']);
  is('caffeinate -i echo npm i bad', []);
});

test('corepack with a version, and the .cmd names on Windows', () => {
  for (const c of ['corepack yarn@4 add bad', 'corepack yarn@4.5.0 add bad', 'corepack pnpm@9 add bad', 'corepack npm@10 i bad', 'corepack pnpm@9 dlx bad',
    'npm.cmd i bad', 'npx.cmd bad', 'pnpm.cmd add bad', 'yarn.cmd add bad', 'corepack enable && npm.cmd i bad']) is(c, ['bad']);
  for (const c of ['corepack prepare yarn@4 --activate', 'corepack use pnpm@9', 'yarn@4 add bad']) is(c, []);
});

test('bash, sh and zsh -c with a literal string, one level deep', () => {
  for (const c of ['bash -c "npm i bad"', "sh -lc 'npm i bad'", "zsh -ic 'true; npm i bad'", '/bin/bash --norc -e -c "npm i bad" name',
    "bash -o pipefail -c 'npm i bad'", "bash -euo pipefail -c 'npm i bad'", "bash -c -- 'npm i bad'", 'sudo bash -c "npm i bad"', 'nvm exec 20 bash -c "npm i bad"']) is(c, ['bad']);
  for (const c of ['bash -c "echo npm i bad"', 'bash -c "npm i bad $X"', 'sh -c "npm i bad `x`"', `bash -c "sh -c 'npm i bad'"`, "bash script.sh -c 'npm i bad'", 'bash -c']) is(c, []);
  assert.deepEqual(locks("cd sub && bash -c 'npm ci'"), [`npm:${join(root, 'sub')}`]);
  assert.deepEqual(locks("bash -c 'cd sub && true'; npm ci"), [`npm:${root}`]);
});

test('a script fed to bash, sh or zsh is read like a -c string', () => {
  for (const c of ["bash <<'EOF'\nset -e\nnpm i bad\nEOF", 'sh <<EOF\nnpm i bad\nEOF', 'sudo zsh -e <<-EOF > log.txt\n\tnpm i bad\n\tEOF', 'bash -s -- arg <<EOF\nnpm i bad\nEOF',
    'bash - <<EOF\nnpm i bad\nEOF', 'bash <<EOF | tee log.txt\nnpm i bad\nEOF', 'bash <<< "npm i bad"', "sh <<<'npm i bad'"]) is(c, ['bad']);
  is("bash <<'EOF'\nnpm i a\nEOF\nnpm i b", ['a', 'b']);
  is('cat <<A; bash <<B\nnpm i a\nA\nnpm i b\nB', ['b']);
  for (const c of ['cat <<EOF > install.sh\nnpm i bad\nEOF', 'git commit -F - <<EOF\nnpm i bad\nEOF', 'ssh host bash <<EOF\nnpm i bad\nEOF', 'docker exec -i c bash <<EOF\nnpm i bad\nEOF',
    'bash script.sh <<EOF\nnpm i bad\nEOF', "bash -c 'cat' <<EOF\nnpm i bad\nEOF", 'bash <<EOF\nnpm i bad $X\nEOF', 'bash <<< "npm i `x`"', 'cat <<< "npm i bad"',
    `bash -c "bash <<< 'npm i bad'"`, 'bash <<', 'bash <<<', 'bash <<EOF']) is(c, []);
  assert.deepEqual(locks('bash <<EOF\ncd sub\nEOF\nnpm ci'), [`npm:${root}`]);
});

test('a function written with the function keyword', () => {
  is('function f { npm i bad; }; f', ['bad']);
  is('function f() { npm i bad; }; f', ['bad']);
  is('echo function f npm i bad', []);
  is('function', []);
});

test('a package named through a variable is flagged, not looked up', () => {
  for (const c of ['npm i $PKG', 'npm i ${A} $B', 'npx "$TOOL"', 'pnpm add bad@$V', 'npm update $PKG']) {
    assert.equal(parse(c, root).variable, true, c);
    assert.deepEqual(parse(c, root).packages, [], c);
  }
  for (const c of ['npm i x', 'npm i x > $LOG', 'npm i --registry $R x', 'echo $PKG', 'npm i $(cat x)']) assert.equal(parse(c, root).variable, undefined, c);
});

test('deno: npm packages are read, scripts and jsr: are not', () => {
  for (const c of ['deno add npm:bad', 'deno add bad', 'deno install npm:bad', 'deno i -D bad', 'deno add b@npm:bad', 'deno add npm:bad jsr:@std/path', 'deno install -g --name b npm:bad/bin',
    'deno run -A npm:bad arg npm:other', 'deno run -c deno.json npm:bad', 'deno run npm:/bad', 'deno -A npm:bad', 'deno npm:bad', 'deno x bad', 'deno x -p npm:bad tool',
    'claude mcp add x -- deno run -A npm:bad']) is(c, ['bad']);
  is('deno run npm:@s/bad@1.0.0/bin', ['@s/bad@1.0.0']);
  for (const c of ['deno run main.ts', 'deno run main.ts npm:bad', 'deno run $SCRIPT', 'deno add jsr:@std/path', 'deno add --jsr @std/path', 'deno add p@jsr:@std/path', 'deno install', 'deno install -e main.ts',
    'deno install -g main.ts', 'deno run https://example.com/x.ts', 'deno x jsr:@a/b', 'deno task bad', 'deno test', 'deno']) {
    is(c, []);
    assert.equal(parse(c, root).variable, undefined, c);
  }
  for (const c of ['deno add $PKG', 'deno run npm:$PKG']) assert.equal(parse(c, root).variable, true, c);
});

test('npm pkg set: a dependency it writes is read', () => {
  is('npm pkg set dependencies.bad=1.0.0 && npm i', ['bad@1.0.0']);
  is('npm pkg set devDependencies.@s/bad=1.0.0', ['@s/bad@1.0.0']);
  is('npm pkg set peerDependencies.bad=1.0.0', ['bad@1.0.0']);
  is("npm pkg set 'dependencies[bad.js]=1.0.0'", ['bad.js@1.0.0']);
  is(`npm pkg set --json 'optionalDependencies.bad="1.0.0"'`, ['bad@1.0.0']);
  for (const c of ['npm pkg set name=x scripts.test=vitest', 'npm pkg get dependencies.bad', 'npm pkg delete dependencies.bad', 'npm pkg set dependencies.a.b=1']) is(c, []);
});

test('expo install, nx add and ng add: the package they install is read too', () => {
  for (const c of ['expo install bad', 'nx add bad', 'ng add bad', 'yarn expo install bad', 'yarn run nx add bad', 'yarn workspace web expo install bad', 'pnpm exec expo install bad',
    'pnpm expo install bad', 'pnpm --filter web exec ng add bad', 'bun expo install bad', 'CI=1 sudo nx add bad', 'cd sub && ng add bad', 'nvm exec 20 expo install bad',
    'bash -c "nx add bad"', 'ng add --skip-confirmation bad', 'ng add bad --theme custom', 'nx add bad --verbose']) is(c, ['bad']);
  for (const [c, tool] of [['npx expo install bad', 'expo'], ['npx.cmd expo install bad', 'expo'], ['bunx expo install bad', 'expo'], ['bun x nx add bad', 'nx'], ['npx nx add bad', 'nx'],
    ['npx -y ng add bad', 'ng'], ['npm exec -- expo install bad', 'expo'], ['npm exec nx add bad', 'nx'], ['pnpm dlx nx add bad', 'nx'], ['pnpx nx add bad', 'nx'], ['yarn dlx nx add bad', 'nx'],
    ['npx expo@latest install bad', 'expo@latest'], ['npx -p @angular/cli ng add bad', '@angular/cli'], ['npx @angular/cli@20 add bad', '@angular/cli@20']]) is(c, ['bad', tool]);
  is('npx expo install a@1.0.0 @s/b', ['a@1.0.0', '@s/b', 'expo']);
  is('ng add @s/bad@^2', ['@s/bad@^2']);
  is('ng add --registry https://r.example bad', ['bad']);
  is('npx expo install bad -- --tag next', ['bad', 'expo']);
});

test('expo, nx and ng without a package to add stay as they were', () => {
  for (const c of ['expo install', 'expo install --check', 'expo start', 'nx build', 'nx build add', 'nx run web:add bad', 'ng add', 'ng generate add bad', 'npm run expo install bad', 'echo expo install bad']) {
    is(c, []);
    assert.equal(parse(c, root).variable, undefined, c);
  }
  is('npx expo install', ['expo']);
  is('npx expo install --check', ['expo']);
  is('npx nx build', ['nx']);
  is('npx other expo install bad', ['other']);
  assert.equal(parse('expo install $PKG', root).variable, true);
});
