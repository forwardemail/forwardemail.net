#!/bin/bash
# Mail Probe Script
# Copyright (c) Forward Email LLC
# SPDX-License-Identifier: BUSL-1.1
#
# Checks that mail works for a real mailbox, from the outside in: the probe
# mailbox signs in over IMAP and opens its INBOX, sends itself a message over
# SMTP, and finds that message in its INBOX.  It deletes its old messages as
# it goes, so the mailbox stays empty but for the newest one.  pm2 can list every process as
# online while none of this works (a CPU limit, a mailbox that cannot be
# opened, a queue that does not drain), so the PM2 health check runs this
# where Ansible configured it and fails with it, which sends the email and
# the SMS of a failed unit.
#
# Usage:
#   mail-probe.sh check    one step, for the health check that runs every 10
#                          minutes: opens the INBOX, looks for the message of
#                          the last run and sends the next one
#   mail-probe.sh verify   the whole round trip at once (up to 3 minutes), for
#                          Ansible to prove the probe works before it is left
#                          to raise alerts
#
# It sends no alert itself and prints no credential.

set -uo pipefail

CONF=/etc/forwardemail-alerts/mail-probe.conf
STATE=/var/lib/forwardemail-alerts/mail-probe.state
IMAP_URL_SCHEME=imaps
SMTP_URL_SCHEME=smtps
SMTP_PORT=465
# a message not in the INBOX this long after it was sent was not delivered
DELIVERY_SECONDS=900
RETRY_SECONDS=30

MODE=${1:-check}

MAIL_PROBE_ADDRESS=''
MAIL_PROBE_PASSWORD=''
MAIL_PROBE_IMAP_HOST=''
MAIL_PROBE_SMTP_HOST=''
if [[ ! -r "$CONF" ]]; then
  echo "mail probe: not configured"
  exit 0
fi
# shellcheck disable=SC1090
source "$CONF"
if [[ -z "$MAIL_PROBE_ADDRESS" || -z "$MAIL_PROBE_PASSWORD" ||
  -z "$MAIL_PROBE_IMAP_HOST" || -z "$MAIL_PROBE_SMTP_HOST" ]]; then
  echo "mail probe: $CONF is incomplete"
  exit 1
fi

umask 077
MESSAGE_FILE=$(mktemp /tmp/mail-probe.XXXXXX) || exit 1
CURL_CONF=$(mktemp /tmp/mail-probe.XXXXXX) || exit 1
trap 'rm -f "$MESSAGE_FILE" "$CURL_CONF"' EXIT

# The credentials reach curl in a configuration file only this user reads,
# never in arguments (which every user of the server can list).
curl_quote() {
  local value=${1//\\/\\\\}
  printf '%s' "${value//\"/\\\"}"
}
printf 'user = "%s:%s"\n' "$(curl_quote "$MAIL_PROBE_ADDRESS")" \
  "$(curl_quote "$MAIL_PROBE_PASSWORD")" > "$CURL_CONF"
unset MAIL_PROBE_PASSWORD

# (one command in a folder, INBOX unless another is given)
imap() {
  curl --silent --show-error --max-time 45 --config "$CURL_CONF" \
    "$IMAP_URL_SCHEME://$MAIL_PROBE_IMAP_HOST/${2:-INBOX}" --request "$1"
}

# sign in and open the INBOX (twice before it counts: one slow answer is not
# an outage)
open_inbox() {
  local attempt
  for attempt in 1 2; do
    if imap NOOP > /dev/null; then
      return 0
    fi
    [[ "$attempt" -eq 1 ]] && sleep "$RETRY_SECONDS"
  done
  return 1
}

# whether a message with this token in its subject is in the INBOX
find_message() {
  local found
  found=$(imap "SEARCH SUBJECT \"$1\"") || return 2
  grep -Eq '^\* SEARCH [0-9]' <<< "$found"
}

#
# Delete the probe's old messages, so the mailbox does not grow by one message
# every 10 minutes: every message with "mail probe" in its subject, in the
# INBOX and in the spam folder (where a message that was filed as spam, and so
# counted as not delivered, would stay).  Other mail in the mailbox is left
# alone.  Best effort: a failure here is not a failure of the probe.
#
delete_old_messages() {
  local folder uids
  for folder in INBOX Spam; do
    uids=$(imap 'UID SEARCH SUBJECT "mail probe"' "$folder" 2> /dev/null |
      sed -n 's/^\* SEARCH \([0-9 ]*[0-9]\).*/\1/p' | tr -s ' ' ',') || continue
    [[ "$uids" =~ ^[0-9]+(,[0-9]+)*$ ]] || continue
    imap "UID STORE $uids +FLAGS.SILENT (\\Deleted)" "$folder" > /dev/null 2>&1 || true
    imap EXPUNGE "$folder" > /dev/null 2>&1 || true
  done
}

send_message() {
  local token=$1 attempt
  {
    printf 'From: %s\r\n' "$MAIL_PROBE_ADDRESS"
    printf 'To: %s\r\n' "$MAIL_PROBE_ADDRESS"
    printf 'Subject: mail probe %s\r\n' "$token"
    printf 'Date: %s\r\n' "$(date -R)"
    printf 'Message-ID: <%s@mail-probe.%s>\r\n' "$token" "$(hostname -f 2>/dev/null || hostname)"
    printf 'Auto-Submitted: auto-generated\r\n'
    printf '\r\n'
    printf 'Sent by mail-probe.sh on %s to check that mail is delivered.\r\n' "$(hostname)"
  } > "$MESSAGE_FILE"
  for attempt in 1 2; do
    if curl --silent --show-error --max-time 60 --config "$CURL_CONF" \
      --mail-from "$MAIL_PROBE_ADDRESS" --mail-rcpt "$MAIL_PROBE_ADDRESS" \
      --upload-file "$MESSAGE_FILE" \
      "$SMTP_URL_SCHEME://$MAIL_PROBE_SMTP_HOST:$SMTP_PORT" > /dev/null; then
      return 0
    fi
    [[ "$attempt" -eq 1 ]] && sleep "$RETRY_SECONDS"
  done
  return 1
}

new_token() {
  printf 'p%s%s' "$(date +%s)" "$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
}

FAILED=0

if ! open_inbox; then
  echo "MAIL PROBE: IMAP sign-in or INBOX failed for the probe mailbox on $MAIL_PROBE_IMAP_HOST"
  # (nothing below can be checked without the INBOX)
  exit 1
fi
echo "mail probe: signed in over IMAP and opened the INBOX on $MAIL_PROBE_IMAP_HOST"

if [[ "$MODE" == verify ]]; then
  token=$(new_token)
  if ! send_message "$token"; then
    echo "MAIL PROBE: SMTP did not accept the probe message on $MAIL_PROBE_SMTP_HOST"
    exit 1
  fi
  for _ in $(seq 1 36); do
    if find_message "$token"; then
      echo "mail probe: the message sent over SMTP arrived in the INBOX"
      delete_old_messages
      rm -f "$STATE"
      exit 0
    fi
    sleep 5
  done
  echo "MAIL PROBE: the probe message did not arrive in the INBOX within 3 minutes"
  exit 1
fi

# the message of an earlier run
if [[ -s "$STATE" ]]; then
  read -r token sent_at < "$STATE" || true
  if [[ "${token:-}" =~ ^p[0-9a-f]+$ && "${sent_at:-}" =~ ^[0-9]+$ ]]; then
    if find_message "$token"; then
      echo "mail probe: the message sent $(($(date +%s) - sent_at))s ago arrived in the INBOX"
    elif (($(date +%s) - sent_at < DELIVERY_SECONDS)); then
      echo "mail probe: waiting for the message sent $(($(date +%s) - sent_at))s ago"
      exit 0
    else
      echo "MAIL PROBE: a message sent $(($(date +%s) - sent_at))s ago through $MAIL_PROBE_SMTP_HOST is not in the INBOX: mail is not being delivered"
      FAILED=1
    fi
  fi
fi

# the message for the next run
delete_old_messages
token=$(new_token)
if send_message "$token"; then
  mkdir -p "$(dirname "$STATE")"
  printf '%s %s\n' "$token" "$(date +%s)" > "$STATE"
else
  rm -f "$STATE"
  echo "MAIL PROBE: SMTP did not accept the probe message on $MAIL_PROBE_SMTP_HOST"
  FAILED=1
fi

exit "$FAILED"
