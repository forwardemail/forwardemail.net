#!/usr/bin/env bash
# Runs mail-probe.sh against a mailbox on localhost (mail-probe-test-server.js)
# with the real curl: a healthy round trip, IMAP down, SMTP refusing, and a
# message that is accepted and never delivered.
set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PROBE_SOURCE=${1:-$SCRIPT_DIR/../playbooks/files/mail-probe.sh}
TEST_ROOT=$(mktemp -d /tmp/forwardemail-mail-probe-test.XXXXXX)
PROBE="$TEST_ROOT/mail-probe.sh"
SERVER_PID=''

cleanup() {
  [[ -n "$SERVER_PID" ]] && kill "$SERVER_PID" 2>/dev/null
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

bash -n "$PROBE_SOURCE"
shellcheck --severity=warning -x "$PROBE_SOURCE"

(cd "$SCRIPT_DIR/../.." && exec node "$SCRIPT_DIR/mail-probe-test-server.js" \
  "$TEST_ROOT" 'probe@example.com' 'pa"ss\word:1') &
SERVER_PID=$!
for _ in $(seq 1 100); do
  [[ -s "$TEST_ROOT/ports" ]] && break
  sleep 0.1
done
read -r IMAP_PORT SMTP_PORT < "$TEST_ROOT/ports"

# the file Ansible writes (see node.yml), its values quoted for the shell
write_conf() {
  cat > "$TEST_ROOT/mail-probe.conf" <<EOF_CONF
MAIL_PROBE_ADDRESS='probe@example.com'
MAIL_PROBE_PASSWORD='$1'
MAIL_PROBE_IMAP_HOST='127.0.0.1:$IMAP_PORT'
MAIL_PROBE_SMTP_HOST='127.0.0.1'
EOF_CONF
}
write_conf 'pa"ss\word:1'

sed \
  -e "s|/etc/forwardemail-alerts/mail-probe.conf|$TEST_ROOT/mail-probe.conf|" \
  -e "s|/var/lib/forwardemail-alerts/mail-probe.state|$TEST_ROOT/state|" \
  -e 's|^IMAP_URL_SCHEME=imaps|IMAP_URL_SCHEME=imap|' \
  -e 's|^SMTP_URL_SCHEME=smtps|SMTP_URL_SCHEME=smtp|' \
  -e "s|^SMTP_PORT=465|SMTP_PORT=$SMTP_PORT|" \
  -e 's|^RETRY_SECONDS=30|RETRY_SECONDS=0|' \
  "$PROBE_SOURCE" > "$PROBE"
chmod 0755 "$PROBE"

run_probe() {
  local name=$1 mode=$2 expected_rc=$3 expected_text=$4
  local output="$TEST_ROOT/$name.log"
  set +e
  "$PROBE" "$mode" > "$output" 2>&1
  local rc=$?
  set -e
  if [[ "$rc" -ne "$expected_rc" ]] || ! grep -Fq "$expected_text" "$output"; then
    printf 'FAIL: %s expected rc=%s and "%s", got rc=%s\n' \
      "$name" "$expected_rc" "$expected_text" "$rc" >&2
    cat "$output" >&2
    exit 1
  fi
  if grep -Fq 'ss\word' "$output"; then
    printf 'FAIL: %s printed the password\n' "$name" >&2
    exit 1
  fi
}

# how many of the probe's messages a folder holds, and whether the message
# that was in the INBOX before the probe is still there
probe_messages() {
  node -e '
    const m = JSON.parse(require("fs").readFileSync(process.argv[1]));
    console.log(m[process.argv[2]].filter((s) => s.includes("mail probe")).length);
  ' "$TEST_ROOT/mailbox.json" "$1"
}
expect_mailbox() {
  local name=$1 inbox=$2 spam=$3
  if [[ "$(probe_messages inbox)" != "$inbox" || "$(probe_messages spam)" != "$spam" ]] ||
    ! grep -Fq 'a message that is not the probe' "$TEST_ROOT/mailbox.json"; then
    printf 'FAIL: %s expected %s probe message(s) in the INBOX and %s in spam, and the other message kept\n' \
      "$name" "$inbox" "$spam" >&2
    cat "$TEST_ROOT/mailbox.json" >&2
    exit 1
  fi
}

# the whole round trip at once, as Ansible runs it before enabling the probe:
# it leaves none of its messages behind
run_probe verify verify 0 'arrived in the INBOX'
expect_mailbox verify 0 0

# the health check's steps: the first run sends, the next finds the message
run_probe first check 0 'opened the INBOX'
[[ -s "$TEST_ROOT/state" ]]
run_probe second check 0 'arrived in the INBOX'
# the probe deletes its old messages: after any number of runs the INBOX holds
# the newest one only, and the mail that is not the probe's is untouched
expect_mailbox second 1 0
for run in 3 4 5 6; do
  run_probe "run-$run" check 0 'arrived in the INBOX'
done
expect_mailbox many-runs 1 0

# IMAP down: nothing else is checked
: > "$TEST_ROOT/imap-down"
run_probe imap-down check 1 'IMAP sign-in or INBOX failed'
rm "$TEST_ROOT/imap-down"

# SMTP refuses the message
: > "$TEST_ROOT/smtp-down"
run_probe smtp-down check 1 'SMTP did not accept the probe message'
rm "$TEST_ROOT/smtp-down"

# accepted and never delivered: fine while it may still arrive, a failure
# once it is overdue, and healthy again when mail flows
: > "$TEST_ROOT/drop"
run_probe drop-send check 0 'opened the INBOX'
run_probe drop-waiting check 0 'waiting for the message'
read -r token _ < "$TEST_ROOT/state"
printf '%s %s\n' "$token" "$(($(date +%s) - 1000))" > "$TEST_ROOT/state"
run_probe drop-overdue check 1 'mail is not being delivered'
# (the overdue run sent the next message, which was dropped too: it fails once
#  more when that one is overdue, and the message it sends then arrives)
rm "$TEST_ROOT/drop"
read -r token _ < "$TEST_ROOT/state"
printf '%s %s\n' "$token" "$(($(date +%s) - 1000))" > "$TEST_ROOT/state"
run_probe recovering check 1 'mail is not being delivered'
run_probe recovered check 0 'arrived in the INBOX'

# filed as spam: not delivered to the INBOX, so it fails once overdue, and the
# message in the spam folder is deleted too (one is there, not one per run)
: > "$TEST_ROOT/spam"
run_probe spam-send check 0 'arrived in the INBOX'
expect_mailbox spam-send 0 1
for run in 1 2; do
  read -r token _ < "$TEST_ROOT/state"
  printf '%s %s\n' "$token" "$(($(date +%s) - 1000))" > "$TEST_ROOT/state"
  run_probe "spam-overdue-$run" check 1 'mail is not being delivered'
  expect_mailbox "spam-overdue-$run" 0 1
done
rm "$TEST_ROOT/spam"

# a wrong password
write_conf wrong
run_probe wrong-password check 1 'IMAP sign-in or INBOX failed'

# not configured: the probe does nothing and does not fail the health check
rm "$TEST_ROOT/mail-probe.conf"
run_probe unconfigured check 0 'not configured'

printf '%s\n' \
  'PASS: the mail probe signs in, sends and finds its message, and deletes its old ones from the INBOX and the spam folder; IMAP down, SMTP refusing and undelivered mail fail; an unconfigured host is left alone'
