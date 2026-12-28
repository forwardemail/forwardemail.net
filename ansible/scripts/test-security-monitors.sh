#!/usr/bin/env bash
# The SSH, root access, open ports and package monitors report every event
# since their last run once, name the right user, port or package, and keep an
# event for the next run when its email is held back or refused.  The command
# logging also loads in a nested shell.
set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
FILES="$SCRIPT_DIR/../playbooks/files"
TEST_ROOT=$(mktemp -d /tmp/forwardemail-security-monitors.XXXXXX)
MOCK_BIN="$TEST_ROOT/bin"
export MOCK_ROOT="$TEST_ROOT/mock"

cleanup() {
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

CONFIG="$TEST_ROOT/etc"
install -d -m 0700 "$MOCK_BIN" "$MOCK_ROOT" "$CONFIG" "$TEST_ROOT/log" \
  "$TEST_ROOT/lib" "$TEST_ROOT/run"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  cat "$TEST_ROOT"/log/*.log "$MOCK_ROOT/alerts" >&2 2> /dev/null || true
  exit 1
}

# The scripts as deployed, with their paths moved to the test directory.
for name in ssh-security root-access open-ports package; do
  sed \
    -e "s|/usr/local/bin/send-rate-limited-email.sh|$MOCK_BIN/send-email|g" \
    -e "s|\"/etc/security-monitor\"|\"$CONFIG\"|" \
    -e "s|\"/var/log/|\"$TEST_ROOT/log/|g" \
    -e "s|\"/var/lib/|\"$TEST_ROOT/lib/|g" \
    -e "s|LOCK_DIR=\"/run\"|LOCK_DIR=\"$TEST_ROOT/run\"|" \
    "$FILES/$name-monitor.sh" > "$TEST_ROOT/$name-monitor.sh"
  bash -n "$TEST_ROOT/$name-monitor.sh"
done

# The journal: lines of "<time> <identifier> <message>", printed as
# journalctl -o short does for the times and identifiers asked for.
cat > "$MOCK_BIN/journalctl" <<'EOF_JOURNALCTL'
#!/bin/bash
since=0 until=9999999999 identifiers=' '
while (($#)); do
  case "$1" in
    --since) since=${2#@}; shift ;;
    --until) until=${2#@}; shift ;;
    -t) identifiers+="$2 "; shift ;;
  esac
  shift
done
while read -r time identifier message; do
  if ((time >= since && time <= until)) && [[ "$identifiers" == *" $identifier "* ]]; then
    printf '%s server %s[4000]: %s\n' "$(date -d "@$time" '+%b %d %H:%M:%S')" "$identifier" "$message"
  fi
done < "${MOCK_ROOT:?}/journal"
EOF_JOURNALCTL
cat > "$MOCK_BIN/send-email" <<'EOF_EMAIL'
#!/bin/bash
[[ ! -e "${MOCK_ROOT:?}/refuse" ]] || exit 75
printf '%s|%s\n' "$1" "$2" >> "$MOCK_ROOT/alerts"
printf '%s\n' "$3" > "$MOCK_ROOT/body"
EOF_EMAIL
cat > "$MOCK_BIN/hostname" <<'EOF_HOSTNAME'
#!/bin/bash
[[ "${1:-}" == -I ]] && echo 192.0.2.1 || echo server.example.com
EOF_HOSTNAME
cat > "$MOCK_BIN/ss" <<'EOF_SS'
#!/bin/bash
[[ "$1" == -tulne ]] || exit 0
while read -r port; do
  printf 'tcp LISTEN 0 511 0.0.0.0:%s 0.0.0.0:* cgroup:/system.slice/test.service\n' "$port"
done < "${MOCK_ROOT:?}/ports"
EOF_SS
cat > "$MOCK_BIN/dpkg" <<'EOF_DPKG'
#!/bin/bash
sed 's/^/ii  /' "${MOCK_ROOT:?}/packages"
EOF_DPKG
printf '#!/bin/bash\n' | tee "$MOCK_BIN/who" "$MOCK_BIN/ufw" "$MOCK_BIN/logger" \
  "$MOCK_BIN/lsof" > /dev/null
chmod 0755 "$MOCK_BIN"/*
PATH="$MOCK_BIN:$PATH"

# run <monitor> <expected exit>
run() {
  local status=0
  : > "$MOCK_ROOT/alerts"
  bash "$TEST_ROOT/$1-monitor.sh" || status=$?
  [[ "$status" -eq "$2" ]] || fail "$1-monitor exited $status, expected $2"
}
alerts() {
  [[ "$(sed -E 's/^[^|]*[|]//; s/ - server.*//' "$MOCK_ROOT/alerts")" == "$1" ]] ||
    fail "expected the alerts: $1"
}

NOW=$(date +%s)

#
# SSH: failed logins after the last check, none of them in its second
#
echo "$((NOW - 100))" > "$CONFIG/ssh-last-check"
{
  echo "$((NOW - 200)) sshd Failed password for root from 198.51.100.4 port 1 ssh2"
  for seconds in 95 80 60 40 20 10; do
    echo "$((NOW - seconds)) sshd Failed password for root from 203.0.113.9 port 1 ssh2"
  done
  echo "$((NOW - 50)) sshd-session Accepted publickey for root from 192.0.2.50 port 1 ssh2: ED25519 SHA256:x"
  echo "$((NOW - 40)) sudo      bob : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/bin/ls"
} > "$MOCK_ROOT/journal"
run ssh-security 0
alerts '[CRITICAL] Root SSH Access: user root from 192.0.2.50
[WARNING] Failed SSH Logins: 6 attempts from 203.0.113.9
[INFO] SSH Activity Summary'
grep -Fq 'user=bob command=/bin/ls' "$TEST_ROOT/log/ssh-activity.log" || fail 'no sudo command'
((10#$(cat "$CONFIG/ssh-last-check") >= NOW)) || fail 'the cursor did not advance'
# Read once.
run ssh-security 0
alerts ''

#
# Root access: the user who ran sudo or su, against the list of allowed users
#
printf '%s\n' '# Authorized users (one per line)' devops |
  tee "$CONFIG/authorized-sudo-users.conf" > "$CONFIG/authorized-root-users.conf"
root_access() {
  rm -f "${TEST_ROOT:?}/run"/*
  echo "$((NOW - 100))" > "$CONFIG/root-access-last-check.timestamp"
  printf '%s\n' "$@" | sed "s/^/$((NOW - 30)) /" > "$MOCK_ROOT/journal"
  run root-access 0
}
root_access 'sudo   devops : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/bin/ls' \
  'sudo     root : PWD=/ ; USER=deploy ; COMMAND=/usr/bin/bash -c pm2 list' \
  'su pam_unix(su-l:session): session opened for user root(uid=0) by devops(uid=1000)' \
  'su pam_unix(su-l:session): session opened for user deploy(uid=1001) by bob(uid=1002)'
alerts ''
root_access 'sudo      bob : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/bin/sh -c pm2 jlist' \
  'sudo      dev : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/bin/ls' \
  'su pam_unix(su-l:session): session opened for user root(uid=0) by eve(uid=1002)'
alerts '[WARNING] Sudo Usage: bob
[WARNING] Sudo Usage: dev
[WARNING] Su to Root: eve'

#
# Open ports: only the port that changed, and never lost
#
STATE="$TEST_ROOT/lib/open-ports-monitor/ports-state.txt"
printf '%s\n' 22 443 3000 27017 > "$MOCK_ROOT/ports"
run open-ports 0
printf '%s\n' 22 80 443 3000 27017 > "$MOCK_ROOT/ports"
touch "$MOCK_ROOT/refuse"
run open-ports 1
rm "$MOCK_ROOT/refuse"
[[ "$(paste -sd, "$STATE")" == 22,443,3000,27017 ]] || fail 'an unsent change became the baseline'
run open-ports 0
alerts '[WARNING] Open Ports Changed'
grep -Fq 'Port changes detected: 1 new, 0 closed' "$TEST_ROOT/log/open-ports-monitor.log" ||
  fail 'wrong port changes'
[[ "$(sed -n '/New Open Ports/,/<hr>/p' "$MOCK_ROOT/body" | grep -oP '^  <td>\K[0-9]+(?=</td>)')" == 80 ]] ||
  fail 'wrong new ports in the email'
# Within an hour of that alert: held back, then sent.
printf '%s\n' 22 80 3000 27017 > "$MOCK_ROOT/ports"
run open-ports 0
alerts ''
touch -d '2 hours ago' "$TEST_ROOT/run/open-ports-monitor.lock"
run open-ports 0
alerts '[INFO] Open Ports Changed'
[[ "$(paste -sd, "$STATE")" == 22,80,3000,27017 ]] || fail 'the baseline was not updated'

#
# Packages: several installed at once are not also removed and upgraded, and
# an upgraded one is not also installed and removed
#
printf '%s\n' 'a 1' 'z 1' > "$MOCK_ROOT/packages"
run package 0
printf '%s\n' 'a 1' 'b 1' 'c 1' 'd 1' 'z 2' > "$MOCK_ROOT/packages"
run package 0
grep -Fq 'Package changes detected: 3 installed, 1 upgraded, 0 removed' \
  "$TEST_ROOT/log/package-monitor.log" || fail 'wrong package changes'

#
# Command logging: once per shell, and again in a shell started from it
#
LOGGING="$FILES/bash-logging-enhanced.sh"
# shellcheck disable=SC2016
nested=$(env -u PROMPT_COMMAND LOGGING="$LOGGING" bash --norc -c '
  PS1=x
  source "$LOGGING"
  source "$LOGGING"
  echo "$PROMPT_COMMAND"
  bash --norc -c "PS1=x; source \"\$LOGGING\"; echo \"\$PROMPT_COMMAND\""')
[[ "$nested" == $'history -a; log_bash_command\nhistory -a; log_bash_command' ]] ||
  fail "a nested shell does not log its commands: $nested"

echo 'PASS: security monitors report each event once, with the right names, and keep what was not sent'
