#!/usr/bin/env bash
# Proves, against the pinned Paseo, that the daemon a worker runs authenticates with only the
# bcrypt hash fffactory writes, that nothing it launches sees PASEO_PASSWORD, that it downloads
# no speech model with the merged config, that it accepts the `paseo run` flags whose requests the
# foreman's launch makes and the list flags of the Paseo adapter's runs, that it answers the agent
# list and inspection they read, and that
# its project commands register a checkout once and refuse a missing directory, and that it
# launches an agent on the Claude Code pinned in assets/steps/versions.env, which 0.20+ refuses
# when it is too old for the agent tools it gives every agent (docs/specs/control-plane.md
# §The Paseo pin, §Agent states):
#
#   tests/paseo/hash-only-daemon.sh            # just paseo-check
#
# It downloads the package pinned in assets/steps/control-plane/versions.env, checks its
# integrity and installs it, without its install scripts, into a private prefix. The hash is the
# one the real control-plane install hands setup (hash-main.ts), merged by the real
# paseo-config.sh as setup hands it over, and the daemon is started by paseo.service's own
# ExecStartPre and ExecStart, their paths moved into a temporary home. It runs in a user, network
# and PID namespace with only loopback, with an environment holding only what the unit sets, so
# it never meets this machine's own Paseo, network or credentials, and the daemon and its agents
# die with the namespace however the check ends. A stand-in `claude` on the daemon's PATH reports
# the pinned Claude Code's version and records the environment an agent is launched with.
#
# Needs Linux with unprivileged user namespaces (unshare), Node.js 22 with npm, jq, curl,
# python3, Bun, Git, and the network to download the package.
set -Eeuo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
readonly root
readonly control_plane="${root}/assets/steps/control-plane"
readonly port=6767

fail() {
  echo "paseo check: $*" >&2
  exit 1
}
pass() { echo "paseo check: $*"; }

# Inside the namespace: start the daemon as the unit does, then probe it.
sandboxed() {
  local work=$1 home=$1/home paseo_home=$1/home/.paseo bin=$1/home/.local/bin
  local unit_env=(HOME="${home}" PASEO_HOME="${paseo_home}" PATH="${bin}:/usr/local/bin:/usr/bin:/bin")
  local pre start daemon status out
  python3 - <<'PYTHON'
import fcntl, socket, struct
# Bring loopback up: the namespace's only interface, and down until then.
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
flags = struct.unpack("16sH14x", fcntl.ioctl(s, 0x8913, struct.pack("16sH14x", b"lo", 0)))[1]
fcntl.ioctl(s, 0x8914, struct.pack("16sH14x", b"lo", flags | 1))
PYTHON

  pre="$(sed -n 's/^ExecStartPre=//p' "${control_plane}/paseo.service")"
  start="$(sed -n 's/^ExecStart=//p' "${control_plane}/paseo.service")"
  pre=${pre//\/home\/factory/${home}}
  start=${start//\/home\/factory/${home}}
  [[ -n ${pre} && -n ${start} ]] || fail 'paseo.service lacks its ExecStartPre or ExecStart'

  # ExecStartPre refuses the config merged without a hash, as for a host with no reference or
  # one removed, so no daemon ever starts open or on a password fffactory no longer references.
  if eval "env -i ${unit_env[*]@Q} ${pre/"${paseo_home}/config.json"/"${work}/no-password/config.json"}" >/dev/null 2>&1; then
    fail 'ExecStartPre accepted a config merged without a password'
  fi
  pass 'ExecStartPre refuses a config merged without a password'
  eval "env -i ${unit_env[*]@Q} ${pre}" >/dev/null || fail 'ExecStartPre refused the merged config'

  # exec, so $! is the daemon itself: this shell, unshare's child, inherits SIGTERM ignored and
  # cannot reset it, so a shell left between would outlive the kill below.
  eval "exec env -i ${unit_env[*]@Q} ${start}" >"${work}/daemon.log" 2>&1 &
  daemon=$!
  for _ in $(seq 120); do
    curl -fsS -o /dev/null "http://127.0.0.1:${port}/api/health" 2>/dev/null && break
    kill -0 "${daemon}" 2>/dev/null || fail 'the daemon exited at start'
    sleep 0.5
  done
  curl -fsS -o /dev/null "http://127.0.0.1:${port}/api/health" || fail 'the daemon never became healthy'
  # shellcheck disable=SC1091
  source "${control_plane}/versions.env"
  # shellcheck disable=SC1091
  source "${root}/assets/steps/versions.env"
  [[ $("${bin}/paseo" --version) == "${PASEO_VERSION}" ]] || fail "paseo --version is not ${PASEO_VERSION}"
  pass "Paseo ${PASEO_VERSION} is healthy"

  # /proc holds only this namespace's processes: the daemon's whole tree (CLI, supervisor,
  # daemon, workers) and this check.
  local environ
  [[ -r /proc/${daemon}/environ ]] || fail "the daemon is not in this namespace's /proc"
  for environ in /proc/[0-9]*/environ; do
    if { tr '\0' '\n' <"${environ}" 2>/dev/null || true; } | grep -q '^PASEO_PASSWORD='; then
      fail "process ${environ//[^0-9]/} has PASEO_PASSWORD in its environment"
    fi
  done
  pass 'no daemon process has PASEO_PASSWORD in its environment'

  status="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/api/status")"
  [[ ${status} == 401 ]] || fail "an unauthenticated request was answered ${status}, not 401"
  pass 'an unauthenticated request is refused'

  # fffactory's own CLI calls: paseo-auth.sh as the adapter runs it, a stand-in aws answering the
  # password (aws-right) or another (aws-wrong), from a home that has no local credential.
  as_factory() {
    local aws=$1
    shift
    env -i HOME="${work}/cli" PATH="${bin}:/usr/bin:/bin" \
      FACTORY_PASEO_SECRET_REFERENCE="${work}/secret-arn" FACTORY_PASEO_AWS_BIN="${work}/${aws}" \
      "${control_plane}/paseo-auth.sh" "$@" --host "127.0.0.1:${port}"
  }
  mkdir -p "${work}/cli"
  # Health answers before the daemon accepts clients, which it refuses (503) until it has started.
  for _ in $(seq 120); do
    out="$(as_factory aws-right agent ls --json 2>&1)" && break
    [[ ${out} == *'Unexpected server response: 503'* ]] || break
    sleep 0.5
  done
  out="$(as_factory aws-right agent ls --json 2>&1)" || fail "the right password was refused: ${out}"
  [[ $(jq -r 'type' <<<"${out}") == array ]] || fail 'agent ls printed no array'
  pass 'the right password connects (paseo-auth.sh)'
  if out="$(as_factory aws-wrong agent ls --json 2>&1)"; then
    fail 'a wrong password connected'
  fi
  [[ ${out} == *AUTH_FAILED* ]] || fail "a wrong password failed for another reason: ${out}"
  pass 'a wrong password is refused (AUTH_FAILED)'
  if out="$(env -i HOME="${work}/cli" PATH="${bin}:/usr/bin:/bin" "${bin}/paseo" agent ls --json \
    --host "127.0.0.1:${port}" 2>&1)"; then
    fail 'no password connected'
  fi
  pass 'no password is refused'

  # The project contract the worker's execution backend registers placed checkouts by, read, as
  # its adapter reads it, from standard output only: a temporary Git checkout is registered once
  # however often it is created, and a missing directory is refused and registers nothing.
  local checkout="${work}/repos/example" missing="${work}/repos/missing" created project_id projects
  local count err
  local git=(env -i HOME="${work}/cli" PATH=/usr/bin:/bin GIT_CONFIG_NOSYSTEM=1 git)
  { "${git[@]}" init -q "${checkout}" && "${git[@]}" -C "${checkout}" -c user.name=factory \
    -c user.email=factory@localhost commit -q --allow-empty -m initial; } ||
    fail 'the temporary checkout could not be made'
  list_projects() {
    as_factory aws-right project ls --json 2>"${work}/project.err" ||
      fail "project ls failed: $(<"${work}/project.err")"
  }
  projects="$(list_projects)"
  [[ $(jq -r 'type' <<<"${projects}") == array ]] || fail "project ls printed no array: ${projects}"
  created="$(as_factory aws-right project create "${checkout}" --json 2>"${work}/project.err")" ||
    fail "project create failed: $(<"${work}/project.err")"
  project_id="$(jq -er --arg path "${checkout}" \
    'select(type == "object" and .path == $path and .kind == "git") | .projectId | strings' \
    <<<"${created}")" || fail "project create did not print the checkout's git project: ${created}"
  projects="$(list_projects)"
  jq -e --argjson created "${created}" --arg path "${checkout}" 'type == "array" and
    all(.[]; [.projectId, .name, .kind, .path] | all(type == "string")) and
    [.[] | select(.path == $path)] == [$created]' <<<"${projects}" >/dev/null ||
    fail "project ls does not list, once, the project create printed (${created}):
${projects}"
  pass 'project create registers a checkout as a git project, and project ls lists the same object'

  out="$(as_factory aws-right project create "${checkout}" --json 2>"${work}/project.err")" ||
    fail "a second project create failed: $(<"${work}/project.err")"
  [[ $(jq -r '.projectId' <<<"${out}") == "${project_id}" ]] ||
    fail "a second project create did not return the same project: ${out}"
  count="$(jq -r 'length' <<<"${projects}")"
  projects="$(list_projects)"
  [[ $(jq -r 'length' <<<"${projects}") == "${count}" &&
    $(jq -r --arg path "${checkout}" '[.[] | select(.path == $path)] | length' <<<"${projects}") == 1 ]] ||
    fail "a second project create added a project: ${projects}"
  pass 'a second project create returns the same project and adds none'

  if out="$(as_factory aws-right project create "${missing}" --json 2>"${work}/project.err")"; then
    fail "project create registered a missing directory: ${out}"
  fi
  err="$(<"${work}/project.err")"
  [[ -z ${out} && ${err} == *PROJECT_CREATE_FAILED* && ${err} == *'Directory not found'* ]] ||
    fail "project create refused a missing directory otherwise (stdout: ${out}; stderr: ${err})"
  [[ $(list_projects | jq -cS .) == "$(jq -cS . <<<"${projects}")" ]] ||
    fail "a refused project create changed the projects: $(list_projects)"
  pass 'project create refuses a missing directory (PROJECT_CREATE_FAILED) and registers nothing'

  # Launched with `paseo run`'s flags, as the foreman's launch reproduces them, and listed with
  # those the Paseo adapter's runs use; like them, read only standard output (0.12+ notes a
  # created workspace on standard error).
  out="$(as_factory aws-right run --provider claude --cwd "${home}" --no-wait --json \
    --label factory-dispatch=true 'Report your environment.' 2>"${work}/run.err")" ||
    fail "the agent could not be started: $(<"${work}/run.err")"
  local agent_id
  agent_id="$(jq -er '.agentId' <<<"${out}")" || fail "the agent's launch printed no agentId: ${out}"
  out="$(as_factory aws-right ls --global --background --label factory-dispatch=true --json 2>&1)" ||
    fail "the adapter's labelled agent list failed: ${out}"
  [[ $(jq -r '[.[].id] | join(" ")' <<<"${out}") == "${agent_id}" ]] ||
    fail "the adapter's labelled agent list does not show exactly the launched agent: ${out}"
  pass "an agent launched with --no-wait is listed with ls --global --background"
  # 0.20 prints each agent's labels in its row (0.15.0 printed none).
  jq -e '.[0].labels["factory-dispatch"] == "true"' <<<"${out}" >/dev/null ||
    fail "the labelled agent list does not print the agent's labels: ${out}"
  pass "ls prints each agent's labels"
  # What the adapter's runs read (control-plane.md §Agent states): each listed agent's
  # id, a token its AGENT_ID rule accepts, and status, and an inspected agent's pending permissions.
  out="$(as_factory aws-right ls --global --background --json 2>&1)" ||
    fail "the adapter's agent list failed: ${out}"
  jq -e --arg id "${agent_id}" '($id | test("^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")) and
    [.[] | select(.id == $id) | .status
    | IN("initializing", "running", "idle", "error", "closed")] == [true]' <<<"${out}" >/dev/null ||
    fail "the agent list does not show the launched agent's id and a known status: ${out}"
  out="$(as_factory aws-right agent inspect "${agent_id}" --json 2>&1)" ||
    fail "the agent could not be inspected: ${out}"
  jq -e --arg id "${agent_id}" '.Id == $id and (.PendingPermissions | type) == "array"' \
    <<<"${out}" >/dev/null || fail "the agent's inspection lacks its Id or PendingPermissions: ${out}"
  pass "ls lists each agent's id and status, and agent inspect its pending permissions"
  local launched=""
  for _ in $(seq 60); do
    launched="$(grep -l '^PASEO_AGENT_ID=' "${work}"/claude-env.* 2>/dev/null | head -n 1 || true)"
    [[ -n ${launched} ]] && break
    sleep 0.5
  done
  [[ -n ${launched} ]] ||
    fail "no agent was launched: does Paseo ${PASEO_VERSION} accept the pinned Claude Code? $(
      grep -ho 'Update Claude Code to [^"]*' "${work}/daemon.log" "${paseo_home}"/*.log 2>/dev/null | head -n 1
    )"
  pass "Paseo ${PASEO_VERSION} launches an agent on the pinned Claude Code ${CLAUDE_CODE_VERSION}"
  if grep -q '^PASEO_PASSWORD=' "${work}"/claude-env.* "${work}"/claude-version-env.* 2>/dev/null; then
    fail "an agent's environment has PASEO_PASSWORD"
  fi
  pass "an agent's environment has no PASEO_PASSWORD"

  # The merged speech switches: the daemon, healthy for a while now, has started no download of
  # its local speech models.
  if grep -rqs 'download for missing local speech models' "${work}/daemon.log" "${paseo_home}"/*.log ||
    [[ -n $(ls -A "${paseo_home}/models/local-speech" 2>/dev/null) ]]; then
    fail 'the daemon started downloading its speech models'
  fi
  pass 'the daemon downloads no speech model'

  kill "${daemon}"
  wait "${daemon}" 2>/dev/null || true
}

if [[ ${1:-} == --sandboxed ]]; then
  sandboxed "$2"
  exit 0
fi

for tool in unshare node npm jq curl python3 bun git; do
  command -v "${tool}" >/dev/null || fail "${tool} is required"
done
work="$(mktemp -d)"
readonly work
trap 'rm -rf -- "${work}"' EXIT
mkdir -p "${work}/home/.paseo" "${work}/home/.local/bin" "${work}/npm-home"
chmod 0700 "${work}/home/.paseo"

# shellcheck disable=SC1091
source "${control_plane}/versions.env"
# Private HOME and cache, so no npm configuration or cache of this machine is read or written.
npm_private=(env HOME="${work}/npm-home" npm_config_cache="${work}/npm-cache" npm_config_userconfig=/dev/null)
"${npm_private[@]}" npm pack "@getpaseo/cli@${PASEO_VERSION}" --pack-destination "${work}" --json \
  >"${work}/pack.json" 2>/dev/null || fail 'the Paseo download failed'
[[ $(jq -er '.[0].integrity' "${work}/pack.json") == "${PASEO_INTEGRITY}" ]] ||
  fail 'Paseo package integrity mismatch'
"${npm_private[@]}" npm install --global --prefix "${work}/prefix" --ignore-scripts --no-audit \
  --no-fund "${work}/$(jq -er '.[0].filename' "${work}/pack.json")" >/dev/null 2>&1 ||
  fail 'the Paseo install failed'
ln -s "${work}/prefix/bin/paseo" "${work}/home/.local/bin/paseo"
# The provider stand-in: it records its environment and exits. Paseo asks its version first and
# launches it only when that version passes Paseo's gate for the agent tools it gives every agent
# (0.20+), so the stand-in reports the Claude Code the release pins, and the version probe's
# environment is kept apart from the launch's: an agent launched proves the two pins agree.
# shellcheck disable=SC1091
source "${root}/assets/steps/versions.env"
cat >"${work}/home/.local/bin/claude" <<STANDIN
#!/bin/sh
if [ "\$1" = --version ]; then
  env >"${work}/claude-version-env.\$\$"
  echo '${CLAUDE_CODE_VERSION} (Claude Code)'
  exit 0
fi
env >"${work}/claude-env.\$\$"
exit 0
STANDIN
chmod 0755 "${work}/home/.local/bin/claude"
# Secrets Manager stand-ins for paseo-auth.sh: the value as `--output text` prints it.
echo 'arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-AbCdEf' >"${work}/secret-arn"
printf '#!/bin/sh\ncat %q; echo\n' "${work}/password" >"${work}/aws-right"
printf '#!/bin/sh\necho wrong-password\n' >"${work}/aws-wrong"
chmod 0755 "${work}/aws-right" "${work}/aws-wrong"

head -c 18 /dev/urandom | base64 | tr -d '\n' >"${work}/password"
hash="$(bun "${root}/tests/paseo/hash-main.ts" <"${work}/password")"
# The merge as setup-host.sh hands it the hash (empty for a host with no reference) and the config.
merge() {
  # shellcheck disable=SC2016 # expanded by that shell
  printf '%s\n' "$1" | env -i PATH=/usr/bin:/bin FACTORY_PASEO_CONFIG="$2" \
    FACTORY_PASEO_LISTEN="127.0.0.1:${port}" FACTORY_PASEO_HOSTNAMES=localhost \
    /bin/bash -c 'IFS= read -r FACTORY_PASEO_PASSWORD_HASH || true; export FACTORY_PASEO_PASSWORD_HASH; exec "$1"' \
    paseo-config "${control_plane}/paseo-config.sh"
}
merge "${hash}" "${work}/home/.paseo/config.json" || fail 'the config merge failed'
jq -e '.features.dictation.enabled == false and .features.voiceMode.enabled == false' \
  "${work}/home/.paseo/config.json" >/dev/null || fail 'config.json leaves speech switched on'
[[ $(jq -r '.daemon.auth.password' "${work}/home/.paseo/config.json") == "${hash}" ]] ||
  fail 'config.json does not hold the hash'
if grep -qF -- "$(<"${work}/password")" "${work}/home/.paseo/config.json"; then
  fail 'config.json holds the password'
fi
pass 'config.json holds only the hash'
# A host whose reference was removed: its next install merges no hash over the old config.
mkdir -m 0700 "${work}/no-password"
cp -- "${work}/home/.paseo/config.json" "${work}/no-password/config.json"
merge '' "${work}/no-password/config.json" || fail 'the config merge without a hash failed'
jq -e '.daemon.auth | has("password") | not' "${work}/no-password/config.json" >/dev/null ||
  fail 'the config merged without a hash still holds a password'
pass 'a config merged without a hash holds no password'

# --pid --fork makes the sandboxed check PID 1 of its namespace, so every process it starts
# dies with it, even when a check fails; --mount-proc lets it read those processes' /proc.
env -i PATH=/usr/bin:/bin unshare --user --map-root-user --net --pid --fork --kill-child \
  --mount-proc "$0" --sandboxed "${work}"
echo "paseo check: passed"
