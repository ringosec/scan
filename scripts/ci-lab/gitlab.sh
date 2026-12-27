#!/bin/bash
# Real GitLab server + real runner (docker executor): push each sample to main and as a merge request, compare the job results
cd "$1"; here=$2; bad=0
if ! docker inspect ringo-ci-gitlab >/dev/null 2>&1; then
  # GitLab plus one job needs about 5 GB. With less, Docker kills GitLab's processes and it answers 502 halfway through
  free=$(docker run --rm alpine awk '/^MemAvailable/ { print int($2 / 1024) }' /proc/meminfo) || exit 1
  if [ "$free" -lt 5000 ]; then echo "GitLab check not run: Docker has $free MB free and it needs 5000. Stop other containers or give Docker more memory."; exit 2; fi
  docker network create ringo-ci >/dev/null
  docker run -d --name ringo-ci-gitlab --hostname gitlab --network ringo-ci --network-alias gitlab -m 4500m--shm-size 256m -e GITLAB_ROOT_PASSWORD="$(openssl rand -hex 16)" -e GITLAB_OMNIBUS_CONFIG="external_url 'http://gitlab'; puma['worker_processes']=0; sidekiq['concurrency']=5; prometheus_monitoring['enable']=false; registry['enable']=false; gitlab_kas['enable']=false; gitlab_rails['env']={'MALLOC_CONF'=>'dirty_decay_ms:1000,muzzy_decay_ms:1000'}" gitlab/gitlab-ce:latest >/dev/null || exit 1
  for i in $(seq 90); do docker exec ringo-ci-gitlab curl -sfo /dev/null http://localhost/users/sign_in && break; sleep 10; done
fi
umask 077; [ -s "$here/gl-token" ] || openssl rand -hex 20 > "$here/gl-token"
docker cp -q "$here/gl-token" ringo-ci-gitlab:/tmp/t; docker exec -u root ringo-ci-gitlab chmod 644 /tmp/t
docker exec ringo-ci-gitlab gitlab-rails runner "u=User.find_by_username('root'); t=u.personal_access_tokens.find_by(name: 'lab') || u.personal_access_tokens.build(name: 'lab', scopes: ['api','write_repository','create_runner'], expires_at: 7.days.from_now); t.set_token(File.read('/tmp/t').strip); t.save!; puts 'token ok'" 2>&1 | tail -2
# A freshly started GitLab answers some calls with a 502 page: try those again for up to 5 minutes
api() { docker exec ringo-ci-gitlab bash -c 'curl -sSf --retry 60 --retry-delay 5 --retry-connrefused -H "PRIVATE-TOKEN: $(cat /tmp/t)" "$@"' _ "$@"; }
base=http://localhost/api/v4
if ! docker inspect ringo-ci-runner >/dev/null 2>&1; then
  rt=$(api -X POST $base/user/runners -d runner_type=instance_type -d run_untagged=true | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])') || exit 1
  docker run -d --name ringo-ci-runner --network ringo-ci -v /var/run/docker.sock:/var/run/docker.sock gitlab/gitlab-runner:latest >/dev/null
  docker exec ringo-ci-runner gitlab-runner register --non-interactive --url http://gitlab --token "$rt" --executor docker --docker-image node:24 --docker-network-mode ringo-ci --docker-memory 1g 2>&1 | grep -i 'succe\|error' | cut -c1-120
fi
docker cp -q . ringo-ci-gitlab:/tmp/repos
for c in clean findings broken folders; do
  docker exec ringo-ci-gitlab bash -c 'cp -r /tmp/repos/gitlab-$1 /tmp/w-$1; cd /tmp/w-$1; git config --global --add safe.directory "*"; u=http://root:$(cat /tmp/t)@localhost/root/gitlab-$1.git; git push -q $u HEAD:main 2>&1 | grep -v "^remote" ; echo "export const x = 1;" > extra.js; git add -A; git -c user.name=t -c user.email=t@example.test commit -qm change; git push -q $u HEAD:change 2>&1 | grep -v "^remote"' _ $c
  api -X POST "$base/projects/root%2Fgitlab-$c/merge_requests" -d source_branch=change -d target_branch=main -d title=change >/dev/null
done
# <job status> <pipeline status> <exit code of our step>. While polling, GitLab can answer with nothing: that counts as "not yet"
want() { case $1 in clean|folders) echo "success success 0";; findings) echo "failed success 1";; broken) echo "failed failed 2";; esac; }
for c in clean findings broken folders; do
  p="$base/projects/root%2Fgitlab-$c"
  for q in ref=main source=merge_request_event; do
    log="$here/gitlab-$c-${q#*=}.log"
    for try in 1 2 3; do
      for i in $(seq 60); do
        read -r id state < <(api "$p/pipelines?$q" | python3 -c 'import json,sys; p=json.load(sys.stdin); print(p[0]["id"], p[0]["status"]) if p else print("- none")' 2>/dev/null || echo "- none")
        case $state in success|failed|canceled|skipped) break;; esac; sleep 10
      done
      job="- none"; [ "$id" = - ] || job=$(api "$p/pipelines/$id/jobs" | python3 -c 'import json,sys; j=json.load(sys.stdin)[0]; print(j["id"], j["status"])')
      read -r jid got <<< "$job"
      : > "$log"; [ "$jid" = - ] || api "$p/jobs/$jid/trace" > "$log"
      # A job that never reached our step says nothing about it (the server failed the checkout): run it again
      { [ "$got" = failed ] && ! grep -q 'npm install -g' "$log"; } || break
      [ $try = 3 ] || { echo "again gitlab-$c ${q#*=}: the job stopped before our step"; api -X POST "$p/jobs/$jid/retry" >/dev/null; sleep 10; }
    done
    code=0; [ "$got" = success ] || code=$(grep -oE 'exit code [0-9]+' "$log" | tail -1 | grep -oE '[0-9]+$')
    if [ "$got $state $code" = "$(want $c)" ]; then echo "ok   gitlab-$c ${q#*=}: job $got, pipeline $state, exit $code"; else echo "WRONG gitlab-$c ${q#*=}: job $got, pipeline $state, exit ${code:-unknown}, wanted $(want $c)"; bad=1; fi
  done
done
echo "GitLab server: $(docker exec ringo-ci-gitlab grep oom_kill /sys/fs/cgroup/memory.events | head -1) (above 0: it ran out of memory)"
exit $bad
