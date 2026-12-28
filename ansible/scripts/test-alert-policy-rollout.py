#!/usr/bin/env python3
# Copyright (c) Forward Email LLC
# SPDX-License-Identifier: BUSL-1.1
"""Verify the safe rollout sequence for the fleet-wide systemd notifier."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
SECURITY = ROOT / "ansible" / "playbooks" / "security.yml"
UNIT = ROOT / "ansible" / "playbooks" / "templates" / "failure-notification@.service.j2"
SCRIPT = ROOT / "ansible" / "playbooks" / "templates" / "send-failure-notification.sh.j2"
TAG = "forwardemail-alert-policy"
MARKER = "/etc/forwardemail-alerts/systemd-notifier-policy"


def require(text: str, expected: str, source: Path) -> int:
    index = text.find(expected)
    if index < 0:
        raise AssertionError(f"Missing {expected!r} in {source}")
    return index


def run_play(play: dict, environment: dict[str, str]) -> str:
    """Run a play on this machine and return its output."""
    with tempfile.TemporaryDirectory() as temporary:
        playbook = Path(temporary) / "play.yml"
        base = {"hosts": "localhost", "connection": "local", "gather_facts": False}
        playbook.write_text(json.dumps([{**base, **play}]))
        result = subprocess.run(
            ["ansible-playbook", "-i", "localhost,", str(playbook)],
            env={
                "PATH": os.environ["PATH"],
                "HOME": temporary,
                "ANSIBLE_LOCAL_TEMP": f"{temporary}/local",
                "ANSIBLE_REMOTE_TEMP": f"{temporary}/remote",
                **environment,
            },
            capture_output=True,
            text=True,
            check=False,
        )
    if result.returncode != 0:
        raise AssertionError(result.stdout + result.stderr)
    return result.stdout


def verify_plays() -> None:
    plays = {play["name"]: play for play in yaml.safe_load(SECURITY.read_text())}

    # Ban and upgrade emails go to the configured alert recipients.
    roles = {
        role["role"]: role for role in plays["Sysctl"]["roles"] if isinstance(role, dict)
    }
    settings = [
        (roles["fail2ban"], "fail2ban_destemail", "ops@example.com"),
        (roles["fail2ban"], "fail2ban_sender", "alerts@example.com"),
        (roles["hifis.toolkit.unattended_upgrades"], "unattended_mail", "ops@example.com"),
        (roles["hifis.toolkit.unattended_upgrades"], "unattended_mail_sender", "alerts@example.com"),
    ]
    output = run_play(
        {
            "vars": plays["Sysctl"]["vars"],
            "tasks": [
                {"debug": {"msg": f"{name}={role[name]}"}} for role, name, _ in settings
            ],
        },
        {
            "ALERT_EMAIL_RECIPIENTS": "ops@example.com",
            "ALERT_EMAIL_FROM": "alerts@example.com",
        },
    )
    for _, name, expected in settings:
        if f"{name}={expected}" not in output:
            raise AssertionError(f"{name} is not {expected}: {output}")

    # The outbound traffic timer is restarted only when that monitor is on.
    handler = next(
        item
        for item in plays["Security"]["handlers"]
        if item["name"] == "Restart monitoring services"
    )
    task = {key: value for key, value in handler.items() if key != "systemd"}
    task["debug"] = {"msg": "restarted={{ item }}"}
    for enabled in (True, False):
        output = run_play(
            {"vars": {"outbound_traffic_monitor_enabled": enabled}, "tasks": [task]}, {}
        )
        if "restarted=package-monitor.timer" not in output:
            raise AssertionError("The other monitor timers are not restarted")
        if ("restarted=outbound-traffic-monitor.timer" in output) != enabled:
            raise AssertionError(f"Wrong outbound traffic timer restart when {enabled=}")

    # A run with only an alert tag creates the directory its files go in.
    directory = next(
        item
        for item in plays["Security"]["tasks"]
        if item["name"] == "Create root-only infrastructure alert configuration directory"
    )
    for tag in (TAG, "forwardemail-systemd-incident"):
        if tag not in directory.get("tags", []):
            raise AssertionError(f"{directory['name']!r} is skipped with --tags {tag}")


def main() -> None:
    verify_plays()
    security = SECURITY.read_text()
    unit = UNIT.read_text()
    script = SCRIPT.read_text()

    require(unit, f"ConditionPathExists={MARKER}", UNIT)
    require(unit, "Environment=\"FORWARDEMAIL_SMS_HOST=", UNIT)
    require(unit, "Environment=\"FORWARDEMAIL_SMS_SERVICES=", UNIT)
    if "Status=$sms_status" in script or "Logs=$sms_logs" in script:
        raise AssertionError("Legacy detailed SMS body remains in notifier source")

    mask = require(security, "- name: Disable notifications while updating alert policy", SECURITY)
    remove_marker = require(security, "- name: Remove old alert policy marker", SECURITY)
    install_script = require(security, "- name: Deploy failure notification script", SECURITY)
    install_unit = require(security, "- name: Deploy systemd failure notification service template", SECURITY)
    reload = require(security, "- name: Reload systemd daemon for fleet-wide failure notifications", SECURITY)
    verify_unit = require(security, "- name: Verify current failure notification unit", SECURITY)
    verify_legacy = require(security, "- name: Verify legacy detailed SMS body is absent", SECURITY)
    assert_current = require(security, "- name: Refuse to activate legacy failure notifier", SECURITY)
    write_marker = require(security, "- name: Mark current failure notification policy ready", SECURITY)
    unmask = require(security, "- name: Re-enable updated failure notifications", SECURITY)

    if not (
        mask < remove_marker < install_script < install_unit < reload < verify_unit
        < verify_legacy < assert_current < write_marker < unmask
    ):
        raise AssertionError("Notifier rollout steps are not in safe fail-closed order")

    for required in (
        "- mask",
        "- unmask",
        "- --runtime",
        f"path: {MARKER}",
        "failure-notification@.service",
        "ConditionPathExists=/etc/forwardemail-alerts/systemd-notifier-policy",
        "Status=$sms_status",
        "forwardemail-alert-policy",
    ):
        require(security, required, SECURITY)

    if security.count(TAG) < 12:
        raise AssertionError("Focused rollout tag does not cover enough alert-policy tasks")
    if "forwardemail-systemd-sms" in security:
        raise AssertionError("Obsolete partial SMS rollout tag remains in the security play")

    reboot_policy = (
        "unattended_automatic_reboot: \"{{ false if ('mongo' in group_names "
        "or 'redis' in group_names or 'logs' in group_names) else true }}\""
    )
    require(security, reboot_policy, SECURITY)
    reboot_time = (
        "unattended_automatic_reboot_time: \"{{ '08:%02d' | format("
        "(groups['all'].index(inventory_hostname) % 12) * 5) }}\""
    )
    require(security, reboot_time, SECURITY)
    if 'unattended_automatic_reboot_time: "02:00"' in security:
        raise AssertionError("Old 02:00 UTC reboot schedule remains in the security play")

    print(
        "PASS: fleet rollout masks the legacy notifier, installs and verifies the "
        "current policy, applies the 08:00 to 08:55 UTC reboot window, writes the "
        "readiness marker, then unblocks notifications"
    )


if __name__ == "__main__":
    try:
        main()
    except AssertionError as error:
        print(f"FAIL: {error}", file=sys.stderr)
        raise SystemExit(1)
