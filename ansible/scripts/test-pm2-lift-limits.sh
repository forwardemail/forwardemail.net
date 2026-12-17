#!/usr/bin/env bash
#
# files/pm2-lift-limits.sh, run against a made-up server: its systemd
# directories and PM2's cgroup are folders here, and `systemctl` is a stand-in
# that does to them what systemd does (reads the drop-ins in the order of
# their file names in every directory together, and applies the last value).
#
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
SOURCE="$SCRIPT_DIR/../playbooks/files/pm2-lift-limits.sh"
ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT

bash -n "$SOURCE"
shellcheck --severity=warning "$SOURCE"

UNIT=pm2-deploy.service
ETC="$ROOT/etc/systemd/system"
CONTROL="$ROOT/etc/systemd/system.control"
RUNTIME="$ROOT/run/systemd/system.control"
CGROUP="$ROOT/sys/fs/cgroup/system.slice/$UNIT"
BIN="$ROOT/bin"
install -d "$BIN"

# the script, pointed at the made-up server
LIFT="$ROOT/pm2-lift-limits.sh"
sed -e "s|/etc/systemd|$ROOT/etc/systemd|g" \
  -e "s|/run/systemd|$ROOT/run/systemd|g" \
  -e "s|/sys/fs/cgroup|$ROOT/sys/fs/cgroup|g" \
  "$SOURCE" > "$LIFT"
chmod 0755 "$LIFT"

# What systemd would apply to PM2 from the drop-ins there are: every
# directory's files together, in the order of their names, the last value
# of a setting winning, and an empty value meaning none.
cat > "$BIN/systemctl" <<EOF_SYSTEMCTL
#!/usr/bin/env bash
set -Eeuo pipefail
ROOT='$ROOT'
UNIT='$UNIT'
CGROUP='$CGROUP'
apply() {
  local quota="" weight=100 high=max max=max file line
  while IFS= read -r file; do
    while IFS= read -r line; do
      case "\$line" in
        CPUQuota=*) quota=\${line#CPUQuota=} ;;
        CPUWeight=*) weight=\${line#CPUWeight=} ;;
        MemoryHigh=*) high=\${line#MemoryHigh=} ;;
        MemoryMax=*) max=\${line#MemoryMax=} ;;
      esac
    done < "\$file"
  done < <(
    for dir in "\$ROOT/etc/systemd/system" "\$ROOT/etc/systemd/system.control" \\
      "\$ROOT/run/systemd/system.control"; do
      for file in "\$dir/\$UNIT.d"/*.conf; do
        [[ -f "\$file" ]] && printf '%s\t%s\n' "\$(basename "\$file")" "\$file"
      done
    done | sort | cut -f2
  )
  [[ "\$high" == infinity ]] && high=max
  [[ "\$max" == infinity ]] && max=max
  install -d "\$CGROUP"
  if [[ -z "\$quota" ]]; then
    echo 'max 100000' > "\$CGROUP/cpu.max"
  else
    echo "\$((\${quota%\%} * 1000)) 100000" > "\$CGROUP/cpu.max"
  fi
  echo "\${weight:-100}" > "\$CGROUP/cpu.weight"
  echo "\$high" > "\$CGROUP/memory.high"
  echo "\$max" > "\$CGROUP/memory.max"
}
echo "\$*" >> "\$ROOT/systemctl.log"
case "\${1:-}" in
  daemon-reload) apply ;;
  set-property)
    shift
    dir="\$ROOT/etc/systemd/system.control"
    if [[ "\$1" == --runtime ]]; then
      dir="\$ROOT/run/systemd/system.control"
      shift
    fi
    shift
    install -d "\$dir/\$UNIT.d" "\$CGROUP"
    [[ -f "\$CGROUP/cpu.max" ]] || apply
    # (stored for the next reload, and applied to the running service now,
    #  whatever the files say)
    for setting in "\$@"; do
      printf '[Service]\n%s\n' "\$setting" > "\$dir/\$UNIT.d/50-\${setting%%=*}.conf"
      value=\${setting#*=}
      [[ "\$value" == infinity ]] && value=max
      case "\$setting" in
        CPUQuota=) echo 'max 100000' > "\$CGROUP/cpu.max" ;;
        CPUQuota=*) echo "\$((\${value%\%} * 1000)) 100000" > "\$CGROUP/cpu.max" ;;
        CPUWeight=*) echo "\$value" > "\$CGROUP/cpu.weight" ;;
        MemoryHigh=*) echo "\$value" > "\$CGROUP/memory.high" ;;
        MemoryMax=*) echo "\$value" > "\$CGROUP/memory.max" ;;
      esac
    done
    ;;
  *) exit 64 ;;
esac
EOF_SYSTEMCTL
chmod 0755 "$BIN/systemctl"
export PATH="$BIN:$PATH"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  [[ -f "$ROOT/out" ]] && cat "$ROOT/out" >&2
  exit 1
}

reset() {
  rm -rf "${ROOT:?}/etc" "${ROOT:?}/run" "${ROOT:?}/sys" "${ROOT:?}/systemctl.log"
  install -d "$ETC/$UNIT.d" "$ROOT/sys/fs/cgroup/system.slice"
  echo 'max 100000' > "$ROOT/sys/fs/cgroup/system.slice/cpu.max"
  echo max > "$ROOT/sys/fs/cgroup/system.slice/memory.max"
  # the two drop-ins the playbooks keep on every server
  printf '[Unit]\nOnFailure=failure-notification@%%n.service\n' \
    > "$ETC/$UNIT.d/failure-notification.conf"
  printf '[Service]\nExecStart=\nExecStart=/usr/bin/numactl --interleave=all pm2 resurrect\n' \
    > "$ETC/$UNIT.d/numa-optimization.conf"
}

limited() {
  [[ "$(cut -d' ' -f1 "$CGROUP/cpu.max")" != max ]] ||
    [[ "$(cat "$CGROUP/memory.high")" != max ]] ||
    [[ "$(cat "$CGROUP/memory.max")" != max ]] ||
    [[ "$(cat "$CGROUP/cpu.weight")" != 100 ]]
}

lift() {
  set +e
  "$LIFT" > "$ROOT/out" 2>&1
  local rc=$?
  set -e
  return "$rc"
}

kept() {
  [[ -f "$ETC/$UNIT.d/failure-notification.conf" ]] || fail "$1: the failure notification was removed"
  [[ -f "$ETC/$UNIT.d/numa-optimization.conf" ]] || fail "$1: the NUMA start command was removed"
}

# 1. A server that never had a limit: nothing is removed, nothing reloaded.
reset
systemctl daemon-reload
rm -f "$ROOT/systemctl.log"
lift || fail 'clean server: exit status'
grep -Fq 'PM2 runs without a CPU or memory limit' "$ROOT/out" || fail 'clean server: says so'
grep -q '^removed ' "$ROOT/out" && fail 'clean server: removed something'
[[ ! -e "$ROOT/systemctl.log" ]] || fail 'clean server: called systemctl'
kept 'clean server'

# 2. What was seen on the servers: the limit file of the Bree playbook, the
#    priorities of sshd and of the admin user, and PM2's OOM setting.
reset
printf '[Service]\nCPUAccounting=yes\nCPUQuota=75%%\nCPUWeight=20\nMemoryAccounting=yes\nMemoryHigh=70%%\nMemoryMax=85%%\n' \
  > "$ETC/$UNIT.d/resource-limits.conf"
printf '[Service]\nOOMScoreAdjust=500\nOOMPolicy=continue\n' > "$ETC/$UNIT.d/oom.conf"
install -d "$ETC/ssh.service.d" "$ETC/user-1000.slice.d"
printf '[Service]\nCPUWeight=1000\n' > "$ETC/ssh.service.d/priority.conf"
printf '[Slice]\nCPUWeight=1000\n' > "$ETC/user-1000.slice.d/priority.conf"
systemctl daemon-reload
limited || fail 'limit file: the stand-in applied no limit'

# Lifting it by hand, as the alert used to say, does not last: the file is
# read after the stored property, and the limit is back at the next reload.
systemctl set-property "$UNIT" CPUQuota= CPUWeight=100 MemoryHigh=infinity MemoryMax=infinity
limited && fail 'limit file: set-property did not lift it'
systemctl daemon-reload
limited || fail 'limit file: the limit did not come back after a reload (the case this script is for)'

lift || fail 'limit file: exit status'
limited && fail 'limit file: still limited'
for file in "$ETC/$UNIT.d/resource-limits.conf" "$ETC/$UNIT.d/oom.conf" \
  "$ETC/ssh.service.d/priority.conf" "$ETC/user-1000.slice.d/priority.conf"; do
  [[ ! -e "$file" ]] || fail "limit file: $file is still there"
  grep -Fq "removed ${file}" "$ROOT/out" || fail "limit file: did not say it removed $file"
done
kept 'limit file'
# and it stays lifted through a reload and a boot (which empties /run)
systemctl daemon-reload
limited && fail 'limit file: back after a reload'
rm -rf "${ROOT:?}/run"
systemctl daemon-reload
limited && fail 'limit file: back after a boot'
# a second run finds nothing to do
lift || fail 'limit file: second run'
grep -q '^removed ' "$ROOT/out" && fail 'limit file: second run removed something'

# 3. A limit stored with set-property alone, with no file of ours.
reset
systemctl set-property "$UNIT" CPUQuota=75% MemoryMax=85%
limited || fail 'stored property: not limited'
lift || fail 'stored property: exit status'
limited && fail 'stored property: still limited'
[[ -z "$(ls -A "$CONTROL/$UNIT.d" 2> /dev/null)" ]] || fail 'stored property: files are left'
systemctl daemon-reload
limited && fail 'stored property: back after a reload'
kept 'stored property'

# 4. A limit under a file name nobody thought of.
reset
printf '[Service]\n  MemoryHigh = 1G\n' > "$ETC/$UNIT.d/zz-anything.conf"
install -d "$RUNTIME/$UNIT.d"
printf '[Service]\nCPUQuota=50%%\n' > "$RUNTIME/$UNIT.d/50-CPUQuota.conf"
systemctl daemon-reload
lift || fail 'other names: exit status'
limited && fail 'other names: still limited'
[[ ! -e "$ETC/$UNIT.d/zz-anything.conf" ]] || fail 'other names: the file is still there'
kept 'other names'

# 5. A limit that cannot be lifted (set on all services) fails, and says so.
reset
systemctl daemon-reload
echo '200000 100000' > "$ROOT/sys/fs/cgroup/system.slice/cpu.max"
lift && fail 'parent limit: exit status 0'
grep -Fq 'PM2 STILL RUNS UNDER A LIMIT: system.slice/cpu.max=200000/100000' "$ROOT/out" ||
  fail 'parent limit: does not name it'

printf '%s\n' 'pm2-lift-limits tests passed'
