#!/bin/bash
# Lynis System Audit Monitor Script
# Copyright (c) Forward Email LLC
# SPDX-License-Identifier: BUSL-1.1
#
# Runs Lynis system security audit and sends email alerts for findings
# Usage: Executed by systemd timer daily

set -o pipefail

# NOTE: We intentionally do NOT use 'set -e' (errexit) here because many
# commands (grep, lynis) legitimately return non-zero when there are no
# findings or when parsing report files, which would crash the script.

# Configuration
HOSTNAME="$(hostname)"
HOST_IP="$(hostname -I | awk '{print $1}')"
TIMESTAMP="$(date '+%Y-%m-%d %H:%M:%S %Z')"
MONITOR_LOG="/var/log/lynis-audit-monitor.log"
LYNIS_LOG="/var/log/lynis.log"
LYNIS_REPORT="/var/log/lynis-report.dat"
# (in /run, which only root can write: a file a local user made in /var/lock,
#  dated ahead, would hold back every alert)
LOCK_DIR="/run"
# 23 hours: the daily timer starts at about the same time each day, so a full
# 24 hours would skip every other day's audit
LOCK_DURATION=82800
CONFIG_DIR="/etc/security-monitor"

# Ensure directories exist
mkdir -p "$CONFIG_DIR"
touch "$MONITOR_LOG" 2>/dev/null || MONITOR_LOG="/tmp/lynis-audit-monitor.log"

# Logging function
log_message() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$MONITOR_LOG"
}

# Check if we should send an alert (rate limiting)
should_send_alert() {
    local lockfile="$LOCK_DIR/lynis-audit-monitor.lock"

    if [ -f "$lockfile" ]; then
        lockfile_time=$(stat -c %Y "$lockfile" 2>/dev/null || echo 0)
        current_time=$(date +%s)
        elapsed_time=$((current_time - lockfile_time))

        if [ $elapsed_time -lt $LOCK_DURATION ]; then
            log_message "Rate limit active (${elapsed_time}s elapsed)"
            return 1
        fi
    fi

    return 0
}

# Commit the daily cooldown only after the report email has been accepted.
record_alert_sent() {
    local lockfile="$LOCK_DIR/lynis-audit-monitor.lock"

    if ! touch "$lockfile"; then
        log_message "ERROR: Failed to record Lynis report cooldown"
        return 1
    fi
}

# Send email alert
send_alert() {
    local subject="$1"
    local body="$2"

    log_message "Sending alert: $subject"

    if [ ! -x /usr/local/bin/send-rate-limited-email.sh ]; then
        log_message "ERROR: send-rate-limited-email.sh not found"
        return 1
    fi

    if ! /usr/local/bin/send-rate-limited-email.sh "lynis-audit-monitor" "$subject" "$body"; then
        log_message "ERROR: Failed to queue Lynis audit report"
        return 1
    fi
}

# Install Lynis if not present
install_lynis() {
    if ! command -v lynis &> /dev/null; then
        log_message "Installing Lynis..."

        # Install from package manager
        if command -v apt-get &> /dev/null; then
            apt-get update -qq
            apt-get install -y -qq lynis
        elif command -v yum &> /dev/null; then
            yum install -y -q lynis
        else
            log_message "ERROR: Cannot install Lynis - unsupported package manager"
            return 1
        fi

        log_message "Lynis installed successfully"
    fi
}

# Run Lynis audit
run_lynis_audit() {
    log_message "Running Lynis system audit..."

    # Run Lynis audit (non-interactive, at low CPU and disk priority so it
    # does not slow mail on busy servers)
    nice -n 19 ionice -c 3 lynis audit system --quick --quiet --log-file "$LYNIS_LOG" --report-file "$LYNIS_REPORT" || true

    if [ ! -f "$LYNIS_REPORT" ]; then
        log_message "ERROR: Lynis report not generated"
        return 1
    fi

    log_message "Lynis audit completed"
}

# Parse Lynis report
parse_lynis_report() {
    if [ ! -f "$LYNIS_REPORT" ]; then
        echo "ERROR: Lynis report file not found"
        return 1
    fi

    # Extract key metrics - use tr -d to strip ALL whitespace and newlines for robustness
    local hardening_index
    hardening_index=$(grep "^hardening_index=" "$LYNIS_REPORT" 2>/dev/null | cut -d'=' -f2 | head -1 | tr -d ' \t\n\r')
    hardening_index=${hardening_index:-0}

    local tests_performed
    tests_performed=$(grep "^tests_executed=" "$LYNIS_REPORT" 2>/dev/null | cut -d'=' -f2 | tr -d '\n\r' | awk -F'|' '{print NF}')
    tests_performed=${tests_performed:-0}

    local warnings
    warnings=$(grep -c "^warning\[\]=" "$LYNIS_REPORT" 2>/dev/null)
    warnings=$(echo "$warnings" | tr -d ' \t\n\r')
    warnings=${warnings:-0}

    local suggestions
    suggestions=$(grep -c "^suggestion\[\]=" "$LYNIS_REPORT" 2>/dev/null)
    suggestions=$(echo "$suggestions" | tr -d ' \t\n\r')
    suggestions=${suggestions:-0}

    # Ensure hardening_index is a valid number
    if ! [[ "$hardening_index" =~ ^[0-9]+$ ]]; then
        hardening_index="0"
    fi

    # Ensure tests_performed is a valid number
    if ! [[ "$tests_performed" =~ ^[0-9]+$ ]]; then
        tests_performed="0"
    fi

    echo "$hardening_index|$tests_performed|$warnings|$suggestions"
}

# Get warnings from Lynis report
get_warnings() {
    if [ ! -f "$LYNIS_REPORT" ]; then
        echo "No warnings found"
        return
    fi

    { grep "^warning\[\]=" "$LYNIS_REPORT" 2>/dev/null || true; } | cut -d'=' -f2 | sed 's/|/ - /g'
}

# Get suggestions from Lynis report
get_suggestions() {
    if [ ! -f "$LYNIS_REPORT" ]; then
        echo "No suggestions found"
        return
    fi

    { grep "^suggestion\[\]=" "$LYNIS_REPORT" 2>/dev/null || true; } | cut -d'=' -f2 | head -20 | sed 's/|/ - /g' | sed 's/^- //g'
}

# Get vulnerable packages
get_vulnerable_packages() {
    if [ ! -f "$LYNIS_REPORT" ]; then
        echo "No vulnerable packages found"
        return
    fi

    { grep "^vulnerable_package\[\]=" "$LYNIS_REPORT" 2>/dev/null || true; } | cut -d'=' -f2
}

# Send audit report
send_audit_report() {
    local report_data="$1"

    local hardening_index=$(echo "$report_data" | cut -d'|' -f1)
    local tests_performed=$(echo "$report_data" | cut -d'|' -f2)
    local warnings=$(echo "$report_data" | cut -d'|' -f3)
    local suggestions=$(echo "$report_data" | cut -d'|' -f4)

    # Validate hardening_index is a number
    if ! [[ "$hardening_index" =~ ^[0-9]+$ ]]; then
        hardening_index=0
    fi

    # Determine severity color
    local color="#5cb85c"  # Green
    local severity="GOOD"

    if [ "$hardening_index" -lt 50 ]; then
        color="#d9534f"  # Red
        severity="CRITICAL"
    elif [ "$hardening_index" -lt 70 ]; then
        color="#f0ad4e"  # Orange
        severity="WARNING"
    elif [ "$hardening_index" -lt 85 ]; then
        color="#5bc0de"  # Blue
        severity="INFO"
    fi

    # Extract additional system information from report
    local os_fullname=$(grep "^os_fullname=" "$LYNIS_REPORT" 2>/dev/null | cut -d'=' -f2 || echo "Unknown")
    local kernel_version=$(grep "^os_kernel_version_full=" "$LYNIS_REPORT" 2>/dev/null | cut -d'=' -f2 || echo "Unknown")
    local uptime_days=$(grep "^uptime_in_days=" "$LYNIS_REPORT" 2>/dev/null | cut -d'=' -f2 || echo "0")
    local firewall_active=$(grep "^firewall_active=" "$LYNIS_REPORT" 2>/dev/null | cut -d'=' -f2 || echo "0")
    local lynis_tests_done=$(grep "^lynis_tests_done=" "$LYNIS_REPORT" 2>/dev/null | cut -d'=' -f2 || echo "0")

    local subject="[${severity}] Lynis Security Audit - $HOSTNAME ($HOST_IP)"
    local body="<html><body>
<h2 style='color: $color;'>🔒 Lynis System Security Audit</h2>
<p><strong>Server:</strong> $HOSTNAME ($HOST_IP)</p>
<p><strong>OS:</strong> $os_fullname</p>
<p><strong>Kernel:</strong> $kernel_version</p>
<p><strong>Uptime:</strong> $uptime_days days</p>
<p><strong>Audit Time:</strong> $TIMESTAMP</p>
<hr>
<h3>Security Score:</h3>
<table border='1' cellpadding='5' cellspacing='0' style='border-collapse: collapse;'>
<tr style='background-color: #f2f2f2;'>
  <th>Metric</th>
  <th>Value</th>
</tr>
<tr>
  <td><strong>Hardening Index</strong></td>
  <td style='color: $color; font-size: 18px;'><strong>$hardening_index / 100</strong></td>
</tr>
<tr>
  <td>Tests Performed</td>
  <td>$tests_performed</td>
</tr>
<tr>
  <td>Warnings</td>
  <td style='color: $([ "$warnings" -gt 0 ] && echo "#d9534f" || echo "#5cb85c");'>$warnings</td>
</tr>
<tr>
  <td>Suggestions</td>
  <td>$suggestions</td>
</tr>
<tr>
  <td>Tests Completed</td>
  <td>$lynis_tests_done</td>
</tr>
<tr>
  <td>Firewall Active</td>
  <td style='color: $([ "$firewall_active" -eq 1 ] && echo "#5cb85c" || echo "#d9534f");'>$([ "$firewall_active" -eq 1 ] && echo "Yes" || echo "No")</td>
</tr>
</table>
<hr>
<h3>⚠️ Warnings:</h3>
<pre style='background-color: #f5f5f5; padding: 10px; overflow-x: auto;'>$(get_warnings)</pre>
<hr>
<h3>💡 Top Suggestions:</h3>
<pre style='background-color: #f5f5f5; padding: 10px; overflow-x: auto;'>$(get_suggestions)</pre>
<hr>
<h3>🔓 Vulnerable Packages:</h3>
<pre style='background-color: #f5f5f5; padding: 10px; overflow-x: auto;'>$(get_vulnerable_packages)</pre>
<hr>
<h3>📊 Detailed Report:</h3>
<p>Full Lynis report available at: <code>$LYNIS_REPORT</code></p>
<p>Full Lynis log available at: <code>$LYNIS_LOG</code></p>
<hr>
<h3>🛡️ Recommended Actions:</h3>
<ol>
  <li>Review warnings and address critical security issues</li>
  <li>Implement suggested security improvements</li>
  <li>Update vulnerable packages: <code>apt-get update && apt-get upgrade</code></li>
  <li>Re-run audit after changes: <code>lynis audit system</code></li>
</ol>
<p><em>This audit runs daily. Lynis is an open-source security auditing tool: <a href='https://github.com/CISOfy/lynis'>https://github.com/CISOfy/lynis</a></em></p>
</body></html>"

    send_alert "$subject" "$body"
}

# Main execution
main() {
    log_message "=== Lynis Audit Monitor Started ==="

    # Check rate limiting
    if ! should_send_alert; then
        log_message "Skipping audit - rate limit active"
        return 0
    fi

    # Install Lynis if needed
    install_lynis || exit 1

    # Run Lynis audit
    run_lynis_audit || exit 1

    # Parse report
    local report_data=$(parse_lynis_report)

    if [ -z "$report_data" ]; then
        log_message "ERROR: Failed to parse Lynis report"
        exit 1
    fi

    # Send the audit report, then commit the local daily cooldown.
    if ! send_audit_report "$report_data" || ! record_alert_sent; then
        log_message "ERROR: Lynis audit completed but its report was not committed"
        return 1
    fi

    log_message "=== Lynis Audit Monitor Completed ==="
    log_message "Report: $report_data"
}

# Run main function and preserve delivery/state failures for systemd OnFailure.
main || exit 1

# Explicit exit
exit 0
