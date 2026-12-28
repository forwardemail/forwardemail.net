# PM2 monitoring

[PM2][1] is checked every 10 minutes by a [systemd timer][2]. A PM2 problem sends a detailed email and a short SMS on the server running PM2.


## What triggers an alert

| Problem                                          | Alert         |
| ------------------------------------------------ | ------------- |
| `pm2-deploy.service` fails to start or crashes   | Email and SMS |
| PM2 is missing                                   | Email and SMS |
| PM2 has no managed processes                     | Email and SMS |
| A process is stopped or errored                  | Email and SMS |
| The running process list differs from `pm2 save` | Email and SMS |
| PM2 runs under a CPU or memory limit             | Email and SMS |
| The mail probe fails (IMAP servers)              | Email and SMS |

The email includes the service result, current status, PM2 findings, and logs from the failing run. The SMS is short and does not include process output or logs. A sustained PM2 problem also opens an incident on the public status page for the affected service. It closes automatically after PM2 has recovered.


## Processes that are down are started again

PM2 restarts a process that crashes. It gives up on one that crashes too often in a row, which it then lists as errored, and it leaves a stopped process stopped. The health check starts these again as soon as it finds them:

| What it finds                              | What it runs                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------ |
| An errored or stopped process              | `pm2 restart <id>`, for that process only, so healthy instances are left alone |
| A process of `pm2 save` that is not listed | `pm2 resurrect`, which starts only the saved processes that are not listed     |

The alert still goes out. It says for each process whether it is online again, or that it could not be started and is still errored. A process that keeps failing is tried again at every check, every 10 minutes.

To keep a process stopped on purpose, mark planned maintenance first (see below). The check does not run while the marker is there.


## Processes that are online and not working

PM2 can list every process as online while none of them does its work. Two checks cover that. Each ends the health check with an exit status of its own, which the SMS shows as `ExitStatus`.

| ExitStatus | Check                      | What it means                                                                                     |
| ---------- | -------------------------- | ------------------------------------------------------------------------------------------------- |
| 1          | PM2 itself                 | A process is missing, stopped, errored, or the list differs from `pm2 save`                       |
| 3          | CPU or memory limit on PM2 | `pm2-deploy.service` had a CPU quota or a memory limit, which the check lifts when it finds it    |
| 4          | Mail probe                 | A real mailbox cannot sign in over IMAP, or the message it sends itself over SMTP does not arrive |

### CPU or memory limit

A limit on `pm2-deploy.service` applies to all PM2 processes together. A limit of 75% of one core stopped a 24-core SQLite server while every process was online and the server looked idle.

No playbook sets a CPU, memory or I/O limit or a priority on PM2. Ones set in the past were rolled back in the playbooks but stayed on the servers that got them, as drop-in files and as properties stored by `systemctl set-property`.

Lifting a limit with `systemctl set-property` does not last while such a file is there. systemd reads the drop-ins of every directory together in the order of their file names, so `resource-limits.conf` is read after the stored `50-CPUQuota.conf` and wins again at the next `systemctl daemon-reload` (a package upgrade runs one) or boot.

`/usr/local/bin/pm2-lift-limits.sh` removes every drop-in of PM2 that sets a limit or a priority (and the priorities once given to sshd and the admin users' sessions), lifts what is still applied without restarting PM2, and exits 1 while a limit is left. It runs:

* in `node.yml`, on every Node.js server
* from the health check, as soon as it finds a limit. The alert still goes out and lists what was removed.

Run only this on every Node.js server:

```bash
ansible-playbook ansible/playbooks/node.yml --tags pm2-limits
```

Look at what applies now on one server:

```bash
cat /sys/fs/cgroup/system.slice/pm2-deploy.service/cpu.max   # "max 100000" means no limit
cat /sys/fs/cgroup/system.slice/pm2-deploy.service/cpu.stat  # nr_throttled counts the periods held back
sudo /usr/local/bin/pm2-lift-limits.sh
```

The spam scanner's language model (`ollama-spamscanner.service`) is a separate service with a CPU quota and a memory limit of its own. Those do not apply to PM2.

### Mail probe

On the IMAP servers the health check also runs `/usr/local/bin/mail-probe.sh`. A mailbox used for nothing else signs in over IMAP and opens its INBOX, sends itself a message over SMTP, and finds that message in its INBOX on a later run. It fails when the sign-in fails twice, when SMTP refuses the message twice, or when a message has not arrived 15 minutes after it was sent.

The probe deletes its old messages on every run (those with "mail probe" in the subject, in the INBOX and in the spam folder), so the mailbox holds the newest one only. Other mail in that mailbox is left alone.

Set these in `.env.production` and run `node.yml` (or `imap.yml`):

| Variable               | Value                                                            |
| ---------------------- | ---------------------------------------------------------------- |
| `MAIL_PROBE_ADDRESS`   | An alias used only for this, on a domain that can send over SMTP |
| `MAIL_PROBE_PASSWORD`  | Its generated password                                           |
| `MAIL_PROBE_IMAP_HOST` | Optional, defaults to `IMAP_HOST`                                |
| `MAIL_PROBE_SMTP_HOST` | Optional, defaults to `SMTP_HOST`                                |

The playbook runs the whole round trip once (`mail-probe.sh verify`, up to 3 minutes) before it leaves the probe in place. If that fails, it removes the probe again and reports why, so a probe that cannot work never raises alerts. Without the two variables the probe is not installed.

Run it by hand on an IMAP server (this sends no alert):

```bash
sudo /usr/local/bin/mail-probe.sh verify
```


## Check PM2

```bash
sudo systemctl status pm2-health-check.timer --no-pager
sudo journalctl -u pm2-health-check.service -n 100 --no-pager
sudo -u deploy bash -lc 'pm2 list'
```

If the process list changed on purpose, save the new list:

```bash
sudo -u deploy bash -lc 'pm2 save'
```


## Planned maintenance

A normal `systemctl stop pm2-deploy.service` does not count as a systemd failure. The health check will still notice stopped processes unless you mark planned maintenance first.

```bash
sudo touch /run/forwardemail-pm2-maintenance
sudo systemctl stop pm2-deploy.service
```

Bring PM2 back and remove the marker when finished:

```bash
sudo systemctl start pm2-deploy.service
sudo rm -f /run/forwardemail-pm2-maintenance
sudo systemctl start pm2-health-check.service
```

The marker lasts only until reboot and skips only the scheduled PM2 health check. It does not hide a real PM2 startup failure.


## Safe test

Run the repository test instead of stopping a production PM2 service:

```bash
ansible/scripts/test-pm2-systemd-notification-runtime.sh
ansible/scripts/test-mail-probe.sh
```

The test uses local mocks and sends no real email or SMS.


## Deployment

PM2 monitoring is deployed by `node.yml`:

```bash
ansible-playbook -i hosts.yml ansible/playbooks/node.yml
```


## References

[1]: https://pm2.keymetrics.io/docs/usage/startup/ "PM2 startup"

[2]: https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html "systemd timers"
