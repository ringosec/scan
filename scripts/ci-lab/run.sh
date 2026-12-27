#!/bin/bash
# Runs the CI jobs `ringosec init` writes, in local Docker. By hand: needs Docker with about 6 GB of memory free and 10 GB of disk.
#   scripts/ci-lab/run.sh [jenkins] [steps] [gitlab]     (default: all three)
# jenkins and gitlab are the vendors' own servers. steps imitates Bitbucket and Azure, which offer no offline engine.
here=$(cd "$(dirname "$0")" && pwd); out=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/ringo-ci-XXXXXX")" && pwd); bad=0
clean() { docker rm -fv ringo-ci-jenkins ringo-ci-gitlab ringo-ci-runner >/dev/null 2>&1; docker network rm ringo-ci >/dev/null 2>&1; }
trap clean EXIT; clean
bash "$here/samples.sh" "$out/repos" "$here/../../src/cli.mjs" || exit 1
for part in ${@:-jenkins steps gitlab}; do bash "$here/$part.sh" "$out/repos" "$out" || bad=1; done
rm -f "$out/gl-token"; echo "logs: $out"; exit $bad
