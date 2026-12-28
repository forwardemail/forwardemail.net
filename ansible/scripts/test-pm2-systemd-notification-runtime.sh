#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
NODE_PLAYBOOK=${1:-$SCRIPT_DIR/../playbooks/node.yml}
HEALTH_UNIT_TEMPLATE=${2:-$SCRIPT_DIR/../playbooks/templates/pm2-health-check.service.j2}
TEST_ROOT=$(mktemp -d /tmp/forwardemail-pm2-notifier-test.XXXXXX)
MOCK_BIN="$TEST_ROOT/bin"
MOCK_ROOT="$TEST_ROOT/mock"
HEALTH_SCRIPT="$TEST_ROOT/pm2-health-check.sh"

cleanup() {
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

install -d -m 0700 "$MOCK_BIN" "$MOCK_ROOT"
python3 - "$NODE_PLAYBOOK" "$HEALTH_SCRIPT" <<'PY'
from pathlib import Path
import sys
import textwrap

source = Path(sys.argv[1]).read_text()
start_marker = "    - name: Create PM2 health check script\n"
end_marker = "    - name: Create PM2 health check systemd service\n"
start = source.index(start_marker)
content = source.index("        content: |\n", start) + len("        content: |\n")
end = source.index(end_marker, content)
Path(sys.argv[2]).write_text(textwrap.dedent(source[content:end]).rstrip() + "\n")
PY

sed -i \
  -e "s|/home/deploy/n/bin/pm2|$MOCK_BIN/pm2|g" \
  -e 's|source /home/deploy/.bashrc && ||g' \
  -e "s|/home/deploy/.pm2/dump.pm2|$MOCK_ROOT/dump.pm2|g" \
  -e "s|/sys/fs/cgroup/system.slice/pm2-deploy.service|$MOCK_ROOT/cgroup|g" \
  -e "s|/usr/local/bin/mail-probe.sh|$MOCK_BIN/mail-probe.sh|g" \
  -e "s|/usr/local/bin/pm2-lift-limits.sh|$MOCK_BIN/pm2-lift-limits.sh|g" \
  "$HEALTH_SCRIPT"
chmod 0755 "$HEALTH_SCRIPT"
bash -n "$HEALTH_SCRIPT"
shellcheck --severity=warning -x "$HEALTH_SCRIPT"

if grep -Fq 'send-rate-limited-email.sh' "$HEALTH_SCRIPT"; then
  printf '%s\n' 'FAIL: PM2 health script bypasses centralized systemd delivery' >&2
  exit 1
fi

grep -Fq 'ConditionPathExists=!/run/forwardemail-pm2-maintenance' \
  "$NODE_PLAYBOOK"
grep -Fq 'ConditionPathExists=!/run/forwardemail-pm2-maintenance' \
  "$HEALTH_UNIT_TEMPLATE"

cat > "$MOCK_BIN/sudo" <<'EOF_SUDO'
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "${1:-}" == '-u' ]]; then
  shift 2
fi
exec "$@"
EOF_SUDO
chmod 0755 "$MOCK_BIN/sudo"

write_pm2_mock() {
  cat > "$MOCK_BIN/pm2" <<'EOF_PM2'
#!/usr/bin/env bash
set -Eeuo pipefail
case "${1:-}" in
  jlist)
    cat "${PM2_JLIST_FILE:?}"
    ;;
  list)
    printf '%s\n' 'mock PM2 process table'
    ;;
  # What the health check starts again with: the call is noted, and the
  # processes are afterwards what the test says they then are (as they were,
  # when it says nothing: the process could not be started)
  restart | resurrect)
    printf '%s\n' "$*" >> "${PM2_CALLS_FILE:?}"
    if [[ -n "${PM2_AFTER_FILE:-}" ]]; then
      cp "$PM2_AFTER_FILE" "$PM2_JLIST_FILE"
    fi
    ;;
  *)
    exit 64
    ;;
esac
EOF_PM2
  chmod 0755 "$MOCK_BIN/pm2"
}

run_health() {
  local name=$1 expected_rc=$2 expected_text=$3 json=$4 dump=$5
  local output="$MOCK_ROOT/$name.log"
  printf '%s\n' "$json" > "$MOCK_ROOT/$name.json"
  if [[ "$dump" == '__missing__' ]]; then
    rm -f "$MOCK_ROOT/dump.pm2"
  else
    printf '%s\n' "$dump" > "$MOCK_ROOT/dump.pm2"
  fi
  : > "$MOCK_ROOT/calls"
  set +e
  PM2_JLIST_FILE="$MOCK_ROOT/$name.json" \
    PM2_CALLS_FILE="$MOCK_ROOT/calls" \
    PM2_AFTER_FILE="${PM2_AFTER_FILE:-}" \
    PM2_RECOVERY_WAIT=0 \
    PATH="$MOCK_BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    "$HEALTH_SCRIPT" > "$output" 2>&1
  local rc=$?
  set -e
  if [[ "$rc" -ne "$expected_rc" ]]; then
    printf 'FAIL: %s expected rc=%s, got rc=%s\n' \
      "$name" "$expected_rc" "$rc" >&2
    cat "$output" >&2
    exit 1
  fi
  grep -Fq "$expected_text" "$output"
}

# A missing PM2 executable is a failed health invocation and therefore enters
# the centralized systemd email-plus-SMS path on an approved Node.js host.
rm -f "$MOCK_BIN/pm2"
run_health \
  missing-pm2 1 \
  'PM2 is not installed or not executable' \
  '[]' \
  '[]'

write_pm2_mock
run_health \
  no-processes 1 \
  'NO PM2 PROCESSES DETECTED' \
  '[]' \
  '[]'
run_health \
  errored 1 \
  'ERRORED PROCESSES: api' \
  '[{"name":"api","pm2_env":{"status":"errored","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"api"}]'
run_health \
  stopped 1 \
  'STOPPED PROCESSES: smtp' \
  '[{"name":"smtp","pm2_env":{"status":"stopped","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"smtp"}]'
run_health \
  drift 1 \
  'PROCESS LIST DRIFT DETECTED' \
  '[{"name":"api","pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"api"},{"name":"smtp"}]'
run_health \
  healthy 0 \
  'All PM2 processes healthy' \
  '[{"name":"api","pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"api"}]'

# pm2 does not start a process again once it gave up on it or it was stopped,
# nor one that is gone from its list: the health check does, and the alert,
# which still goes out, says how that went.
expect_calls() {
  if [[ "$(cat "$MOCK_ROOT/calls")" != "$1" ]]; then
    printf 'FAIL: expected the pm2 calls %q, got %q\n' \
      "$1" "$(cat "$MOCK_ROOT/calls")" >&2
    exit 1
  fi
}
# (the checks above started nothing that was healthy, and each tried once)
run_health \
  healthy-starts-nothing 0 \
  'All PM2 processes healthy' \
  '[{"name":"api","pm_id":0,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"api"}]'
expect_calls ''

# an errored process is started again, and is online
printf '%s\n' \
  '[{"name":"bree","pm_id":1,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}}]' \
  > "$MOCK_ROOT/after.json"
PM2_AFTER_FILE="$MOCK_ROOT/after.json" run_health \
  errored-started-again 1 \
  'bree (id 1) is online again' \
  '[{"name":"bree","pm_id":1,"pm2_env":{"status":"errored","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"bree"}]'
expect_calls 'restart 1'
grep -Fq 'ERRORED PROCESSES: bree' "$MOCK_ROOT/errored-started-again.log"
# (so the next run of the check is healthy again)
PM2_AFTER_FILE='' run_health \
  errored-started-again-next 0 \
  'All PM2 processes healthy' \
  "$(cat "$MOCK_ROOT/after.json")" \
  '[{"name":"bree"}]'
expect_calls ''

# one that cannot start says so, and where to look
run_health \
  errored-stays 1 \
  'bree (id 1) COULD NOT BE STARTED AGAIN: it is errored (see: pm2 logs bree --lines 100)' \
  '[{"name":"bree","pm_id":1,"pm2_env":{"status":"errored","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"bree"}]'
expect_calls 'restart 1'

# a stopped one too, and only the instances that are down: the healthy
# instances of the same app are not restarted with them
printf '%s\n' \
  '[{"name":"api","pm_id":0,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}},{"name":"api","pm_id":3,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}},{"name":"smtp","pm_id":4,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}}]' \
  > "$MOCK_ROOT/after.json"
PM2_AFTER_FILE="$MOCK_ROOT/after.json" run_health \
  one-instance-down 1 \
  'api (id 3) is online again' \
  '[{"name":"api","pm_id":0,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}},{"name":"api","pm_id":3,"pm2_env":{"status":"errored","pm_uptime":1,"pmx_module":false}},{"name":"smtp","pm_id":4,"pm2_env":{"status":"stopped","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"api"},{"name":"api"},{"name":"smtp"}]'
expect_calls $'restart 3\nrestart 4'
grep -Fq 'smtp (id 4) is online again' "$MOCK_ROOT/one-instance-down.log"

# a saved process that is not listed (none are, after pm2 was killed) is
# started from the saved list
printf '%s\n' \
  '[{"name":"bree","pm_id":0,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}}]' \
  > "$MOCK_ROOT/after.json"
PM2_AFTER_FILE="$MOCK_ROOT/after.json" run_health \
  none-listed-started-again 1 \
  'bree is online again (from the saved list)' \
  '[]' \
  '[{"name":"bree"}]'
expect_calls 'resurrect'
grep -Fq 'NO PM2 PROCESSES DETECTED' "$MOCK_ROOT/none-listed-started-again.log"
run_health \
  missing-stays 1 \
  'smtp COULD NOT BE STARTED AGAIN: it is not listed' \
  '[{"name":"api","pm_id":0,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"api"},{"name":"smtp"}]'
expect_calls 'resurrect'
# (a module of pm2, which is listed and not saved, is not a process to start)
run_health \
  module-is-not-missing 0 \
  'All PM2 processes healthy' \
  '[{"name":"api","pm_id":0,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}},{"name":"pm2-logrotate","pm_id":1,"pm2_env":{"status":"online","pm_uptime":1,"pmx_module":true}}]' \
  '[{"name":"api"}]'
expect_calls ''

# pm2 lists every process as online under a CPU or memory limit (a limit of 75%
# of one core stopped a 24-core server so): the health check fails with an
# exit status of its own, which the SMS shows.
HEALTHY_JSON='[{"name":"api","pm2_env":{"status":"online","pm_uptime":1,"pmx_module":false}}]'
write_cgroup() {
  install -d "$MOCK_ROOT/cgroup"
  printf '%s\n' "$1" > "$MOCK_ROOT/cgroup/cpu.max"
  printf '%s\n' "$2" > "$MOCK_ROOT/cgroup/memory.high"
  printf '%s\n' "$3" > "$MOCK_ROOT/cgroup/memory.max"
  printf 'usage_usec 1\nnr_periods 15444\nnr_throttled 15438\n' \
    > "$MOCK_ROOT/cgroup/cpu.stat"
}
# The health check lifts a limit itself, with files/pm2-lift-limits.sh (which
# has tests of its own): this stand-in lifts it as that script does, or fails.
cat > "$MOCK_BIN/pm2-lift-limits.sh" <<EOF_LIFT
#!/usr/bin/env bash
if [[ -e "$MOCK_ROOT/lift-fails" ]]; then
  echo 'PM2 STILL RUNS UNDER A LIMIT: cpu.max=75000/100000'
  exit 1
fi
echo 'removed /etc/systemd/system/pm2-deploy.service.d/resource-limits.conf'
echo 'max 100000' > "$MOCK_ROOT/cgroup/cpu.max"
echo max > "$MOCK_ROOT/cgroup/memory.high"
echo max > "$MOCK_ROOT/cgroup/memory.max"
echo 'PM2 runs without a CPU or memory limit'
EOF_LIFT
chmod 0755 "$MOCK_BIN/pm2-lift-limits.sh"

write_cgroup 'max 100000' max max
run_health \
  no-limit 0 \
  'All PM2 processes healthy' \
  "$HEALTHY_JSON" \
  '[{"name":"api"}]'
write_cgroup '75000 100000' max max
run_health \
  cpu-limit 3 \
  'PM2 RUNS UNDER A RESOURCE LIMIT: cpu.max=75000/100000 (throttled 15438 times)' \
  "$HEALTHY_JSON" \
  '[{"name":"api"}]'
# it was lifted there and then, and the alert says what set it
grep -Fq 'It was lifted, and what set it removed:' "$MOCK_ROOT/cpu-limit.log"
grep -Fq 'removed /etc/systemd/system/pm2-deploy.service.d/resource-limits.conf' \
  "$MOCK_ROOT/cpu-limit.log"
[[ "$(cut -d' ' -f1 "$MOCK_ROOT/cgroup/cpu.max")" == max ]]
# so the next run of the check is healthy again
run_health \
  cpu-limit-lifted 0 \
  'All PM2 processes healthy' \
  "$HEALTHY_JSON" \
  '[{"name":"api"}]'
# a limit that cannot be lifted says so, and how to try by hand
touch "$MOCK_ROOT/lift-fails"
write_cgroup '75000 100000' max max
run_health \
  cpu-limit-stays 3 \
  'IT COULD NOT BE LIFTED:' \
  "$HEALTHY_JSON" \
  '[{"name":"api"}]'
grep -Fq 'Run: sudo /usr/local/bin/pm2-lift-limits.sh' "$MOCK_ROOT/cpu-limit-stays.log" ||
  grep -Fq 'pm2-lift-limits.sh' "$MOCK_ROOT/cpu-limit-stays.log"
rm -f "$MOCK_ROOT/lift-fails"
write_cgroup 'max 100000' 93873532928 113989287936
run_health \
  memory-limit 3 \
  'PM2 RUNS UNDER A RESOURCE LIMIT: memory.high=93873532928 memory.max=113989287936' \
  "$HEALTHY_JSON" \
  '[{"name":"api"}]'
# (a stopped process keeps its exit status, and the limit is reported with it)
write_cgroup '75000 100000' max max
run_health \
  stopped-and-limit 1 \
  'PM2 RUNS UNDER A RESOURCE LIMIT' \
  '[{"name":"smtp","pm2_env":{"status":"stopped","pm_uptime":1,"pmx_module":false}}]' \
  '[{"name":"smtp"}]'
write_cgroup 'max 100000' max max

# The mail probe, where Ansible installed it: its failure fails the health
# check, with its output and an exit status of its own.
printf '%s\n' '#!/usr/bin/env bash' \
  'echo "MAIL PROBE: IMAP sign-in or INBOX failed for the probe mailbox"' \
  'exit 1' > "$MOCK_BIN/mail-probe.sh"
chmod 0755 "$MOCK_BIN/mail-probe.sh"
run_health \
  mail-probe-failed 4 \
  'MAIL PROBE: IMAP sign-in or INBOX failed' \
  "$HEALTHY_JSON" \
  '[{"name":"api"}]'
printf '%s\n' '#!/usr/bin/env bash' \
  'echo "mail probe: signed in over IMAP and opened the INBOX"' \
  > "$MOCK_BIN/mail-probe.sh"
run_health \
  mail-probe-passed 0 \
  'All PM2 processes healthy' \
  "$HEALTHY_JSON" \
  '[{"name":"api"}]'
rm -f "$MOCK_BIN/mail-probe.sh"

# Prove the systemd negated path condition independently without touching the
# production maintenance path.
condition_marker="$TEST_ROOT/maintenance"
systemd-analyze condition "ConditionPathExists=!$condition_marker" >/dev/null
: > "$condition_marker"
if systemd-analyze condition "ConditionPathExists=!$condition_marker" >/dev/null 2>&1; then
  printf '%s\n' 'FAIL: PM2 maintenance condition did not suppress execution' >&2
  exit 1
fi

printf '%s\n' \
  'PASS: PM2 missing, empty, errored, stopped, drifted, resource-limited and mail-probe-failed states fail into centralized notification; errored, stopped and missing processes are started again; healthy and maintenance states do not alert'
