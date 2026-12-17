#!/usr/bin/env bash
#
# Takes every CPU, memory and I/O limit and every priority off PM2, and removes
# the files that set them, so they cannot come back.
#
# The limits and priorities once set by the playbooks were rolled back there,
# but stay on a server that got them: as drop-in files, and as properties set
# with `systemctl set-property`. Lifting a limit with `set-property` does not
# last while such a file is still there: drop-ins are read in the order of
# their file names in every directory together, so `resource-limits.conf`
# comes after the stored `50-CPUQuota.conf` and wins again at the next
# `systemctl daemon-reload` (a package upgrade runs one) or boot. That put all
# of PM2 back on 75% of one core, on servers with 24.
#
# Run by node.yml on every Node.js server, and by the PM2 health check as soon
# as it finds a limit. PM2 is not restarted. Prints what it removed, and exits
# 1 when PM2 still has a limit afterwards.
#
set -Eeuo pipefail

UNIT=pm2-deploy.service
SYSTEMD_DIRS=(
  /etc/systemd/system
  /etc/systemd/system.control
  /run/systemd/system
  /run/systemd/system.control
  /run/systemd/transient
)
SLICE=/sys/fs/cgroup/system.slice
CGROUP=$SLICE/$UNIT

# What sets a limit or a priority. A drop-in of PM2 with any of these is one
# of ours to remove: the ones the playbooks keep there (the failure
# notification, the NUMA start command) have none.
SETTINGS='^[[:space:]]*(CPUAccounting|CPUQuota|CPUQuotaPeriodSec|CPUWeight|StartupCPUWeight|CPUShares|StartupCPUShares|AllowedCPUs|MemoryAccounting|MemoryMin|MemoryLow|MemoryHigh|MemoryMax|MemoryLimit|MemorySwapMax|IOAccounting|IOWeight|StartupIOWeight|IOReadBandwidthMax|IOWriteBandwidthMax|IOReadIOPSMax|IOWriteIOPSMax|BlockIOWeight|OOMScoreAdjust|OOMPolicy)[[:space:]]*='

removed=0
remove() {
  if [[ -e "$1" ]]; then
    rm -f -- "$1"
    echo "removed $1"
    removed=1
  fi
}

# PM2's own drop-ins that set a limit or a priority, wherever they are kept
for dir in "${SYSTEMD_DIRS[@]}"; do
  [[ -d "$dir/$UNIT.d" ]] || continue
  for file in "$dir/$UNIT.d"/*.conf; do
    [[ -f "$file" ]] || continue
    if grep -Eq "$SETTINGS" "$file"; then remove "$file"; fi
  done
  rmdir --ignore-fail-on-non-empty "$dir/$UNIT.d" 2> /dev/null || true
done

# the priorities sshd and the admin users' sessions were given over PM2
remove /etc/systemd/system/ssh.service.d/priority.conf
for file in /etc/systemd/system/user-*.slice.d/priority.conf; do
  [[ -f "$file" ]] && remove "$file"
done

if [[ "$removed" -eq 1 ]]; then systemctl daemon-reload; fi

# what the kernel applies to PM2 now ("max" is no limit, 100 the usual weight)
limits() {
  local found="" value
  if [[ -r "$CGROUP/cpu.max" ]]; then
    value=$(cut -d' ' -f1 "$CGROUP/cpu.max")
    [[ "$value" == max ]] || found+=" cpu.max=$(tr ' ' '/' < "$CGROUP/cpu.max")"
  fi
  for name in memory.high memory.max; do
    if [[ -r "$CGROUP/$name" ]]; then
      value=$(cat "$CGROUP/$name")
      [[ "$value" == max ]] || found+=" $name=$value"
    fi
  done
  if [[ -r "$CGROUP/cpu.weight" ]]; then
    value=$(cat "$CGROUP/cpu.weight")
    [[ "$value" == 100 ]] || found+=" cpu.weight=$value"
  fi
  # (a limit on all services holds PM2 back as well; nothing sets one here,
  #  and it is not PM2's to lift, so it is only reported)
  if [[ -r "$SLICE/cpu.max" ]]; then
    value=$(cut -d' ' -f1 "$SLICE/cpu.max")
    [[ "$value" == max ]] || found+=" system.slice/cpu.max=$(tr ' ' '/' < "$SLICE/cpu.max")"
  fi
  if [[ -r "$SLICE/memory.max" ]]; then
    value=$(cat "$SLICE/memory.max")
    [[ "$value" == max ]] || found+=" system.slice/memory.max=$value"
  fi
  printf '%s' "$found"
}

# A limit still applied after the files are gone was set on the running
# service. It is lifted on the running service only (--runtime), so that
# nothing is stored for a later file to be read after.
if [[ -n "$(limits)" ]]; then
  echo "lifting$(limits)"
  systemctl set-property --runtime "$UNIT" \
    CPUQuota= CPUWeight=100 MemoryHigh=infinity MemoryMax=infinity || true
fi

left=$(limits)
if [[ -n "$left" ]]; then
  echo "PM2 STILL RUNS UNDER A LIMIT:$left"
  exit 1
fi

echo "PM2 runs without a CPU or memory limit"
