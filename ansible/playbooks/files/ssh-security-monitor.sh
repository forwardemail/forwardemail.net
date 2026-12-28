#!/bin/bash
# SSH Security Monitor Script
# Copyright (c) Forward Email LLC
# SPDX-License-Identifier: BUSL-1.1
#
# Monitors ALL SSH activity including successful logins, failed attempts,
# logged in users, and commands executed
# Sends email alerts for security events
# Usage: Executed by systemd timer every 10 minutes

set -o pipefail

# NOTE: We intentionally do NOT use 'set -e' (errexit) here because many
# commands (grep, awk pipelines) legitimately return non-zero when there
# are no matches, which would crash the script on quiet servers.

# Configuration (with environment variable overrides)
HOSTNAME="$(hostname)"
HOST_IP="$(hostname -I | awk '{print $1}')"
TIMESTAMP="$(date '+%Y-%m-%d %H:%M:%S %Z')"
CHECK_TIME="$(date +%s)"
MONITOR_LOG="/var/log/ssh-security-monitor.log"
ACTIVITY_LOG="/var/log/ssh-activity.log"
# (in /run, which only root can write: a file a local user made in /var/lock,
#  dated ahead, would hold back every alert)
LOCK_DIR="/run"

# Rate limiting configuration (can be overridden via environment variables)
LOCK_DURATION_FAILED="${SSH_MONITOR_FAILED_RATE_LIMIT:-1800}"  # Default: 30 minutes for failed login alerts
LOCK_DURATION_ROOT="${SSH_MONITOR_ROOT_RATE_LIMIT:-0}"        # Default: No rate limiting for root access (always alert)
LOCK_DURATION_ACTIVITY="${SSH_MONITOR_ACTIVITY_RATE_LIMIT:-3600}"  # Default: 1 hour for activity summary
FAILED_THRESHOLD="${SSH_MONITOR_FAILED_THRESHOLD:-5}"         # Default: Number of failed attempts to trigger alert

CONFIG_DIR="/etc/security-monitor"
AUTHORIZED_IPS_FILE="$CONFIG_DIR/authorized-ips.conf"
AUTHORIZED_USERS_FILE="$CONFIG_DIR/authorized-users.conf"
BUSINESS_HOURS_START=8
BUSINESS_HOURS_END=18
LAST_CHECK_FILE="$CONFIG_DIR/ssh-last-check"
LAST_ACTIVITY_HASH_FILE="$CONFIG_DIR/ssh-last-activity-hash"

# Ensure directories and files exist
mkdir -p "$CONFIG_DIR"
touch "$MONITOR_LOG" 2>/dev/null || MONITOR_LOG="/tmp/ssh-security-monitor.log"
touch "$ACTIVITY_LOG" 2>/dev/null || ACTIVITY_LOG="/tmp/ssh-activity.log"
touch "$AUTHORIZED_IPS_FILE" 2>/dev/null || true
touch "$AUTHORIZED_USERS_FILE" 2>/dev/null || true
touch "$LAST_CHECK_FILE" 2>/dev/null || echo "0" > "$LAST_CHECK_FILE"

# Logging function
log_message() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$MONITOR_LOG"
}

# Log SSH activity
log_activity() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$ACTIVITY_LOG"
}

# Check if we should send an alert (rate limiting)
should_send_alert() {
    local alert_type="$1"
    local lockfile="$LOCK_DIR/ssh-monitor-${alert_type}.lock"
    local lock_duration

    # Determine lock duration based on alert type
    case "$alert_type" in
        root-access*)
            lock_duration=$LOCK_DURATION_ROOT
            ;;
        activity-summary)
            lock_duration=$LOCK_DURATION_ACTIVITY
            ;;
        *)
            lock_duration=$LOCK_DURATION_FAILED
            ;;
    esac

    # No local rate limiting if duration is 0.
    if [ "$lock_duration" -eq 0 ]; then
        return 0
    fi

    if [ -f "$lockfile" ]; then
        lockfile_time=$(stat -c %Y "$lockfile" 2>/dev/null || echo 0)
        current_time=$(date +%s)
        elapsed_time=$((current_time - lockfile_time))

        if [ $elapsed_time -lt $lock_duration ]; then
            log_message "Rate limit active for ${alert_type} (${elapsed_time}s elapsed)"
            return 1  # Don't send alert
        fi
    fi

    return 0  # Send alert
}

# Commit the local cooldown only after the shared sender has accepted the email.
record_alert_sent() {
    local alert_type="$1"
    local lockfile="$LOCK_DIR/ssh-monitor-${alert_type}.lock"

    if ! touch "$lockfile"; then
        log_message "ERROR: Failed to record alert cooldown: ${alert_type}"
        return 1
    fi
}

# Check if IP is in authorized list
is_authorized_ip() {
    local ip="$1"
    if [ -f "$AUTHORIZED_IPS_FILE" ]; then
        grep -qF "$ip" "$AUTHORIZED_IPS_FILE" 2>/dev/null && return 0
    fi
    return 1
}

# Check if user is in authorized list
is_authorized_user() {
    local user="$1"
    if [ -f "$AUTHORIZED_USERS_FILE" ]; then
        grep -qF "$user" "$AUTHORIZED_USERS_FILE" 2>/dev/null && return 0
    fi
    return 1
}

# Check if current time is outside business hours
is_outside_business_hours() {
    local hour=$(date +%H)
    hour=$((10#$hour))  # Convert to decimal
    [ $hour -lt $BUSINESS_HOURS_START ] || [ $hour -ge $BUSINESS_HOURS_END ]
}

# Send email alert using existing notification infrastructure
send_alert() {
    local alert_key="$1"
    local subject="$2"
    local body="$3"
    local priority="${4:-normal}"

    log_message "Sending ${priority} alert: $subject"

    if [ ! -x /usr/local/bin/send-rate-limited-email.sh ]; then
        log_message "ERROR: send-rate-limited-email.sh not found"
        return 1
    fi

    if ! /usr/local/bin/send-rate-limited-email.sh "$alert_key" "$subject" "$body"; then
        log_message "ERROR: Failed to queue alert: $subject"
        return 1
    fi
}

# Get last check timestamp
get_last_check() {
    if [ -f "$LAST_CHECK_FILE" ]; then
        local value
        value=$(cat "$LAST_CHECK_FILE" 2>/dev/null)
        # Return 0 if file is empty or contains non-numeric value
        if [ -z "$value" ] || ! [[ "$value" =~ ^[0-9]+$ ]]; then
            echo "0"
        else
            echo "$value"
        fi
    else
        echo "0"
    fi
}

# Update last check timestamp
update_last_check() {
    echo "$CHECK_TIME" > "$LAST_CHECK_FILE"
}

# Get new log entries since last check
# (up to the time this run started, where the next one continues, so that no
#  entry is skipped and none is read twice)
get_new_entries() {
    local last_check=$(get_last_check)

    if [ "$last_check" -eq 0 ]; then
        # First run - check last 10 minutes
        last_check=$((CHECK_TIME - 600))
    fi

    # (sshd-session logs the logins in OpenSSH 9.8 and later)
    journalctl --no-pager -q -o short --since "@$last_check" --until "@$CHECK_TIME" \
        -t sshd -t sshd-session -t sudo -t su 2>/dev/null
}

# Analyze successful SSH logins
analyze_successful_logins() {
    local new_entries="$1"
    local successful_logins=""

    # Match successful SSH logins
    successful_logins=$(echo "$new_entries" | grep -E "sshd.*Accepted (password|publickey)" || true)

    if [ -n "$successful_logins" ]; then
        while IFS= read -r line; do
            local user=$(echo "$line" | grep -oP "for \K\w+" || echo "unknown")
            local ip=$(echo "$line" | grep -oP "from \K[\d\.]+" || echo "unknown")
            local method=$(echo "$line" | grep -oP "Accepted \K\w+" || echo "unknown")
            local timestamp=$(echo "$line" | awk '{print $1, $2, $3}')

            log_activity "SUCCESSFUL LOGIN: user=$user ip=$ip method=$method timestamp=$timestamp"

            # Check for root login
            if [ "$user" = "root" ] && should_send_alert "root-access-$ip"; then
                if ! send_root_access_alert "$user" "$ip" "$method" "$timestamp" || ! record_alert_sent "root-access-$ip"; then
                    ALERT_FAILURE=1
                fi
            fi

            # Check for unknown IP
            if ! is_authorized_ip "$ip" && ! is_authorized_user "$user"; then
                log_message "WARNING: Login from unknown IP: $user@$ip"
            fi

            # Check for after-hours login
            if is_outside_business_hours; then
                log_message "INFO: After-hours login: $user@$ip"
            fi
        done <<< "$successful_logins"
    fi
}

# Analyze failed SSH login attempts
analyze_failed_logins() {
    local new_entries="$1"
    local failed_logins=""

    # Match failed SSH logins
    failed_logins=$(echo "$new_entries" | grep -E "sshd.*(Failed password|Invalid user)" || true)

    if [ -n "$failed_logins" ]; then
        # Count failed attempts by IP
        local failed_ips=$(echo "$failed_logins" | grep -oP "from \K[\d\.]+" 2>/dev/null | sort | uniq -c | sort -rn || true)

        while read -r count ip; do
            # Validate count is a valid number
            if [[ "$count" =~ ^[0-9]+$ ]] && [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
                log_activity "FAILED LOGINS: ip=$ip count=$count"

                if [ "$count" -ge "$FAILED_THRESHOLD" ] && should_send_alert "failed-$ip"; then
                    if ! send_failed_login_alert "$ip" "$count" "$failed_logins" || ! record_alert_sent "failed-$ip"; then
                        ALERT_FAILURE=1
                    fi
                fi
            fi
        done <<< "$failed_ips"
    fi
}

# Analyze currently logged in users
analyze_logged_in_users() {
    local logged_in=$(who)

    if [ -n "$logged_in" ]; then
        log_activity "LOGGED IN USERS:"
        while IFS= read -r line; do
            log_activity "  $line"
        done <<< "$logged_in"
    fi
}

# Analyze recent commands (from bash history, sudo logs, and bash-commands.log)
analyze_recent_commands() {
    local new_entries="$1"
    local last_check=$(get_last_check)

    # Get sudo commands from auth.log
    local sudo_commands=$(echo "$new_entries" | grep -E "sudo(\[[0-9]+\])?:.*COMMAND=" || true)

    if [ -n "$sudo_commands" ]; then
        log_activity "SUDO COMMANDS EXECUTED:"
        while IFS= read -r line; do
            # Extract user (word after "sudo:")
            local user=$(echo "$line" | sed -nE 's/^.{15} [^ ]+ sudo(\[[0-9]+\])?:[[:space:]]*([^[:space:]]+).*/\2/p')
            [ -z "$user" ] && user="unknown"
            # Extract full command (everything after COMMAND=)
            local command=$(echo "$line" | sed -n 's/.*COMMAND=\(.*\)/\1/p')
            [ -z "$command" ] && command="unknown"
            local timestamp=$(echo "$line" | awk '{print $1, $2, $3}')

            log_activity "  user=$user command=$command timestamp=$timestamp"
        done <<< "$sudo_commands"
    fi

    # Get non-interactive SSH command executions from bash-commands.log
    # The enhanced bash logging script logs these with NON_INTERACTIVE: prefix
    if [ -f /var/log/bash-commands.log ]; then
        local non_interactive_commands=$(awk -v start="$last_check" '
            BEGIN {
                cmd="date +%s"
                cmd | getline current_time
                close(cmd)
            }
            /NON_INTERACTIVE:/ {
                match($0, /[A-Z][a-z]{2} +[0-9]+ [0-9]{2}:[0-9]{2}:[0-9]{2}/, ts)
                if (ts[0]) {
                    cmd="date -d \"" ts[0] " " strftime("%Y") "\" +%s 2>/dev/null"
                    cmd | getline log_time
                    close(cmd)
                    if (log_time >= start) print
                }
            }
        ' /var/log/bash-commands.log 2>/dev/null || echo "")

        if [ -n "$non_interactive_commands" ]; then
            log_activity "NON-INTERACTIVE SSH COMMANDS EXECUTED:"
            while IFS= read -r line; do
                log_activity "  $line"
            done <<< "$non_interactive_commands"
        fi
    fi

    # Get all bash commands from bash-commands.log
    if [ -f /var/log/bash-commands.log ]; then
        local bash_commands=$(awk -v start="$last_check" '
            BEGIN { 
                cmd="date +%s"
                cmd | getline current_time
                close(cmd)
            }
            {
                # Extract timestamp from log line
                match($0, /[A-Z][a-z]{2} +[0-9]+ [0-9]{2}:[0-9]{2}:[0-9]{2}/, ts)
                if (ts[0]) {
                    cmd="date -d \"" ts[0] " " strftime("%Y") "\" +%s 2>/dev/null"
                    cmd | getline log_time
                    close(cmd)
                    if (log_time >= start) print
                }
            }
        ' /var/log/bash-commands.log 2>/dev/null || echo "")

        if [ -n "$bash_commands" ]; then
            log_activity "ALL BASH COMMANDS EXECUTED:"
            while IFS= read -r line; do
                log_activity "  $line"
            done <<< "$bash_commands"
        fi
    fi

    # Get su usage
    local su_usage=$(echo "$new_entries" | grep -E " su(\[[0-9]+\])?:.*session (opened|closed)" || true)
    if [ -n "$su_usage" ]; then
        log_activity "SU USAGE:"
        while IFS= read -r line; do
            log_activity "  $line"
        done <<< "$su_usage"
    fi
}

# Send root access alert
send_root_access_alert() {
    local user="$1"
    local ip="$2"
    local method="$3"
    local timestamp="$4"

    local subject="[CRITICAL] Root SSH Access: user $user from $ip - $HOSTNAME ($HOST_IP)"
    local body="<html><body>
<h2 style='color: #d9534f;'>🚨 Root SSH Access Alert</h2>
<p><strong>Server:</strong> $HOSTNAME</p>
<p><strong>Timestamp:</strong> $TIMESTAMP</p>
<hr>
<h3>Access Details:</h3>
<ul>
  <li><strong>User:</strong> $user</li>
  <li><strong>IP Address:</strong> $ip</li>
  <li><strong>Authentication Method:</strong> $method</li>
  <li><strong>Login Time:</strong> $timestamp</li>
</ul>
<hr>
<h3>⚠️ Immediate Actions Required:</h3>
<ol>
  <li>Verify this is an authorized access</li>
  <li>Review current logged in users: <code>who</code></li>
  <li>Check recent commands: <code>history</code></li>
  <li>If unauthorized, terminate session: <code>pkill -u root</code></li>
  <li>Add to whitelist if authorized: <code>echo '$ip' >> $AUTHORIZED_IPS_FILE</code></li>
</ol>
<p><em>This is an automated security alert. Root access is always reported immediately without rate limiting.</em></p>
</body></html>"

    send_alert "ssh-root-${ip}-${timestamp}" "$subject" "$body" "critical"
}

# Send failed login alert
send_failed_login_alert() {
    local ip="$1"
    local count="$2"
    local failed_logs="$3"

    local subject="[WARNING] Failed SSH Logins: $count attempts from $ip - $HOSTNAME ($HOST_IP)"
    local body="<html><body>
<h2 style='color: #f0ad4e;'>⚠️ Failed SSH Login Alert</h2>
<p><strong>Server:</strong> $HOSTNAME</p>
<p><strong>Timestamp:</strong> $TIMESTAMP</p>
<hr>
<h3>Attack Details:</h3>
<ul>
  <li><strong>Source IP:</strong> $ip</li>
  <li><strong>Failed Attempts:</strong> $count</li>
  <li><strong>Threshold:</strong> $FAILED_THRESHOLD</li>
</ul>
<hr>
<h3>Recent Failed Attempts:</h3>
<pre style='background-color: #f5f5f5; padding: 10px; overflow-x: auto;'>$(echo "$failed_logs" | grep "$ip" | tail -10)</pre>
<hr>
<h3>🛡️ Recommended Actions:</h3>
<ol>
  <li>Check if IP is known: <code>whois $ip</code></li>
  <li>Review fail2ban status: <code>fail2ban-client status sshd</code></li>
  <li>Block IP if malicious: <code>ufw deny from $ip</code></li>
  <li>Add to whitelist if authorized: <code>echo '$ip' >> $AUTHORIZED_IPS_FILE</code></li>
</ol>
<p><em>This alert is rate-limited to once every 30 minutes per IP address.</em></p>
</body></html>"

    send_alert "ssh-failed-${ip}" "$subject" "$body" "warning"
}

# Send activity summary (periodic report)
send_activity_summary() {
    local successful_count="$1"
    local failed_count="$2"
    local logged_in_users="$3"

    # Only send report if there were successful logins or other activity besides just failed logins
    if [ "$successful_count" -eq 0 ] && [ "$failed_count" -eq 0 ]; then
        log_message "No SSH activity to report"
        return
    fi

    # Don't send report if only failed logins occurred (no successful logins)
    # Failed logins are handled by separate failed login alerts
    if [ "$successful_count" -eq 0 ]; then
        log_message "Only failed logins detected, skipping activity summary"
        return
    fi

    if ! should_send_alert "activity-summary"; then
        return
    fi

    local subject="[INFO] SSH Activity Summary - $HOSTNAME ($HOST_IP)"
    local body="SSH Activity Summary
Timestamp: $TIMESTAMP
Server: $HOSTNAME ($HOST_IP)

Activity Summary:
  - Successful Logins: $successful_count
  - Failed Login Attempts: $failed_count

Currently Logged In Users:
$logged_in_users

Recent Activity Log:
$(tail -50 "$ACTIVITY_LOG")

View logs: sudo journalctl -u ssh-security-monitor.service -n 50

Note: This summary is sent hourly when SSH activity is detected."

    # Duplicate detection: Check if content is identical to last email
    # Generate hash of the activity counts and logged in users (not the full log)
    local content_signature="${successful_count}:${failed_count}:${logged_in_users}"
    local content_hash=$(echo "$content_signature" | md5sum | awk '{print $1}')

    # Check if this is a duplicate of the last email
    if [ -f "$LAST_ACTIVITY_HASH_FILE" ]; then
        local last_hash=$(cat "$LAST_ACTIVITY_HASH_FILE" 2>/dev/null || echo "")
        if [ "$content_hash" = "$last_hash" ] && [ -n "$last_hash" ]; then
            log_message "Duplicate activity summary detected (hash: $content_hash), skipping email"
            return
        fi
    fi

    if ! send_alert "ssh-activity-summary" "$subject" "$body" "info"; then
        return 1
    fi

    # Commit duplicate and cooldown state only after the email was accepted.
    if ! printf '%s\n' "$content_hash" > "$LAST_ACTIVITY_HASH_FILE"; then
        log_message "ERROR: Failed to record SSH activity summary hash"
        return 1
    fi
    record_alert_sent "activity-summary"
}

# Main execution
main() {
    ALERT_FAILURE=0

    log_message "=== SSH Security Monitor Started ==="

    # Get new log entries since last check
    local new_entries=$(get_new_entries)

    if [ -z "$new_entries" ]; then
        log_message "No new SSH activity detected"
        if ! update_last_check; then
            log_message "ERROR: Failed to update SSH monitor cursor"
            return 1
        fi
        return 0
    fi

    # Analyze all SSH activity
    analyze_successful_logins "$new_entries"
    analyze_failed_logins "$new_entries"
    analyze_logged_in_users
    analyze_recent_commands "$new_entries"

    # Count activity for summary
    local successful_count=$(echo "$new_entries" | grep -E "sshd.*Accepted" 2>/dev/null | wc -l)
    local failed_count=$(echo "$new_entries" | grep -E "sshd.*(Failed|Invalid)" 2>/dev/null | wc -l)
    local logged_in_users=$(who)

    # Send periodic activity summary.
    if ! send_activity_summary "$successful_count" "$failed_count" "$logged_in_users"; then
        ALERT_FAILURE=1
    fi

    if [ "$ALERT_FAILURE" -ne 0 ]; then
        log_message "ERROR: SSH monitoring completed with an unqueued alert; preserving cursor for retry"
        return 1
    fi

    # Advance the cursor only after every required alert was accepted.
    if ! update_last_check; then
        log_message "ERROR: Failed to update SSH monitor cursor"
        return 1
    fi

    log_message "=== SSH Security Monitor Completed ==="
    log_message "Successful logins: $successful_count, Failed attempts: $failed_count"
}

# Run main function and preserve delivery/state failures for systemd OnFailure.
main || exit 1

# Explicit exit
exit 0
