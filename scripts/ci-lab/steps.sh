#!/bin/bash
# Imitates Bitbucket (root, node:24, sh, 4 GB, shallow clone) and Azure (bash file, plain user). Neither vendor offers its engine offline.
cd "$1"; here=$2; bad=0
one() { h=$1 c=$2 want=$3; d=$h-$c
  ruby -ryaml -e 'y=YAML.load_file(ARGV[0]); puts ARGV[1]=="azure" ? y["steps"].map{|s| s["script"]}.compact : y["pipelines"]["pull-requests"]["**"].flat_map{|s| s["step"]["script"]}' "$d"/*pipelines.yml $h > "$here/$d.sh"
  if [ $h = azure ]; then who="-u node -e NPM_CONFIG_PREFIX=/home/node/npm"; run='export PATH=$HOME/npm/bin:$PATH; bash --noprofile --norc /step.sh'; else who="-u root"; run='sh -e /step.sh'; fi
  docker run --rm --name ringo-ci-$d -m 4g $who -v "$PWD:/repos:ro" -v "$here/$d.sh:/step.sh:ro" node:24 bash -c "git config --global --add safe.directory '*'; git clone -q --depth 50 file:///repos/$d \$HOME/w && cd \$HOME/w && $run" > "$here/$d.log" 2>&1; got=$?
  [ $got = 0 ] && r=pass || r=fail; [ $r = $want ] && echo "ok   $d: $r" || { echo "WRONG $d: $r, wanted $want"; bad=1; }; }
for h in bitbucket azure; do one $h clean pass; one $h findings pass; one $h broken fail; one $h folders pass; done
exit $bad
