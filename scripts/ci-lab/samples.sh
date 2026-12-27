#!/bin/bash
# usage: samples.sh <out dir> <cli.mjs>: one git repo per case and host, with the CI file `ringosec init` writes
set -e
out=$1; cli=$2; rm -rf "$out"; mkdir -p "$out"
lock() { printf '{"name":"%s","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"%s","version":"1.0.0"}}}\n' "$1" "$1" > "$2/package-lock.json"; printf '{"name":"%s","version":"1.0.0"}\n' "$1" > "$2/package.json"; }
for host in jenkins gitlab bitbucket azure; do
  case $host in
    jenkins) url=https://git.example.test/a/b.git;; gitlab) url=https://gitlab.example.test/a/b.git;;
    bitbucket) url=https://bitbucket.org/a/b.git;; azure) url=https://dev.azure.com/a/b/_git/b;;
  esac
  for c in clean findings broken folders; do
    d=$out/$host-$c; mkdir -p "$d"; git -C "$d" init -qb main
    git -C "$d" config user.email t@example.test; git -C "$d" config user.name t
    echo 'export const add = (a, b) => a + b;' > "$d/index.js"
    if [ $c = folders ]; then mkdir -p "$d/api" "$d/web"; lock api "$d/api"; lock web "$d/web"; else lock app "$d"; fi
    [ $c != findings ] || printf "import { exec } from 'node:child_process';\nexport function run(req, res) { exec('ls ' + req.query.dir); res.send(eval(req.query.code)); }\n" > "$d/bad.js"
    [ $host != jenkins ] || printf 'pipeline {\n  agent any\n  stages {\n    stage("build") { steps { echo "ok" } }\n  }\n}\n' > "$d/Jenkinsfile"
    git -C "$d" remote add origin $url
    git -C "$d" add -A; git -C "$d" commit -qm sample
    (cd "$d" && node "$cli" init > "$out/$host-$c.init" 2>&1) || echo "init exit $? $host-$c"
    # Jenkins gets a stage to paste: put it after the "build" stage, as a reader would
    [ $host != jenkins ] || { sed -n "/^stage('ringosec')/,/^}/p" "$out/$host-$c.init" > "$out/stage"; [ -s "$out/stage" ]; sed -i.bak "/stage(\"build\")/r $out/stage" "$d/Jenkinsfile"; rm "$d/Jenkinsfile.bak"; }
    [ $c != broken ] || echo '{ not json' > "$d/package-lock.json"
    git -C "$d" add -A; git -C "$d" commit -qm 'add ringosec'
  done
done
