#!/bin/bash
# Real Jenkins: one pipeline per sample, then the same stage alone as a user with no home folder (what a Jenkins Docker agent gives)
lab=$(cd "$(dirname "$0")" && pwd); cd "$1"; here=$2; bad=0
docker build -q -t ringo-ci-jenkins "$lab/jenkins" >/dev/null || exit 1
safe="-e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0=*"
set -f
docker run -d --rm --name ringo-ci-jenkins -m 2g -v "$PWD:/repos:ro" $safe ringo-ci-jenkins >/dev/null || exit 1
for t in clean:SUCCESS findings:UNSTABLE broken:FAILURE folders:SUCCESS; do
  c=${t%:*}; want=${t#*:}; got=
  for i in $(seq 90); do
    docker exec ringo-ci-jenkins cat /var/jenkins_home/jobs/jenkins-$c/builds/1/log > "$here/jenkins-$c.log" 2>/dev/null
    got=$(sed -n 's/^Finished: //p' "$here/jenkins-$c.log"); [ -z "$got" ] || break; sleep 5
  done
  [ "$got" = $want ] && echo "ok   jenkins-$c: $got" || { echo "WRONG jenkins-$c: ${got:-no result}, wanted $want"; bad=1; }
done
docker stop ringo-ci-jenkins >/dev/null
sed -n "s/.*script: '\(.*\)').*/\1/p" jenkins-clean/Jenkinsfile > "$here/stage.sh"; [ -s "$here/stage.sh" ] || exit 1
docker run --rm --name ringo-ci-nohome -u 1234:1234 -m 2g -v "$PWD:/repos:ro" -v "$here/stage.sh:/stage.sh:ro" -w /repos/jenkins-clean $safe node:24 sh /stage.sh > "$here/jenkins-nohome.log" 2>&1
got=$?; [ $got = 0 ] && echo "ok   jenkins, user with no home: exit 0" || { echo "WRONG jenkins, user with no home: exit $got"; bad=1; }
exit $bad
