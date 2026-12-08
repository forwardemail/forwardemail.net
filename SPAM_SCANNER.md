# Spam Scanner

[Spam Scanner](https://spamscanner.net) scans the mail Forward Email receives (MX) and sends (SMTP, the API, and resent emails). It runs in worker threads (`helpers/spam-scanner.js`, `helpers/spam-scanner-worker.js`), with an optional local language model for close calls. This page covers what it does by default, its settings, and how to run it.


## Table of Contents

* [What it does](#what-it-does)
  * [Monitor mode](#monitor-mode)
  * [Inbound mail](#inbound-mail)
  * [Outbound mail](#outbound-mail)
  * [Mail that is never scanned](#mail-that-is-never-scanned)
  * [Domain settings](#domain-settings)
  * [Abuse reports](#abuse-reports)
  * [Feedback loop headers](#feedback-loop-headers)
  * [Feedback loop DNS record](#feedback-loop-dns-record)
* [Language model](#language-model)
* [Environment variables](#environment-variables)
* [Logs and stats](#logs-and-stats)
* [Runbook](#runbook)
  * [Deploying](#deploying)
  * [Checking it works](#checking-it-works)
  * [Turning things off](#turning-things-off)
  * [Workers busy, or mail unchecked](#workers-busy-or-mail-unchecked)
  * [The language model](#the-language-model)
  * [Recipient blocks](#recipient-blocks)
  * [Leaving monitor mode](#leaving-monitor-mode)
* [Limits](#limits)


## What it does

### Monitor mode

Spam Scanner starts in monitor mode (`SPAM_SCANNER_MONITOR_ONLY`, on unless set to `false`). In monitor mode nothing it or its language model finds rejects, defers, blocks, or files mail as spam, and a scan that fails changes nothing. What it would do is written to the console as `[SPAM_SCANNER]` lines.

The exception is what outbound mail was already refused for before Spam Scanner 7 (see [Outbound mail](#outbound-mail)). That is still refused in monitor mode, unless `SPAM_SCANNER_OUTBOUND_BLOCK=false`.

### Inbound mail

* `SPAM_SCANNER_MX_PERCENT` of inbound mail is scanned, each message picked at random: by default all of it out of monitor mode, and 10 in it. Out of monitor mode a message left out is not filtered, so its spam goes to the inbox (a warning says so). Change it and restart the MX servers to scan more or less.
* The scan runs while the recipients are looked up. In monitor mode the MX server waits at most `SPAM_SCANNER_MX_WAIT` (1 second) for it, then delivers without its headers while the scan finishes and is logged.
* A scanned message gets `X-Spam-Scanner-Version`, `-Website` (<https://spamscanner.net>), `-Flag`, `-Score`, `-Action`, `-Status`, `-Language` and `-LLM` headers. These replace any a sender added. The standard `X-Spam-*` headers are added only out of monitor mode.
* The MX server's SPF, DKIM, DMARC and ARC results count toward the score. A DMARC failure counts in full whatever the domain's policy: the MX server has already rejected most mail that fails a policy of quarantine or reject. A sender that passes DMARC is not scored for showing its own address over a tracking link, or for invisible characters and styled letters; showing a brand's address that is not its own still counts.
* Out of monitor mode, each recipient domain's settings (see [Domain settings](#domain-settings)) are applied to inbound mail: a virus (with ClamAV), a program attachment (unless executable protection is off) and a link to an adult site (with adult content protection on, the only case in which links are also looked up with Cloudflare's family resolver, and then without counting toward the score) block it for that recipient. It is not delivered to its mailbox, nor forwarded, and the sender gets a temporary error (421, logged as `virus`). Our abuse address is never blocked for, as reports carry what they report. Phishing and malware links, and GTUBE, count toward the score instead, so a mailbox gets them in its spam folder.

### Outbound mail

When a message is submitted (SMTP, API, or resent from My Account), it is scanned. In monitor mode too, it is refused (SMTP 554, API 403), and the domain's admins are emailed (once a day at most), for:

* a virus (only when ClamAV is turned on, `SPAM_SCANNER_CLAMAV`)
* the GTUBE test string
* a program attachment (`.exe`, `.js`, `.bat` and the like, also in archives and attached messages), unless the domain turned executable protection off
* a link to a host Cloudflare's malware resolver blocks for phishing or malware (always)
* a link to a host Cloudflare's family resolver blocks for adult content, if the domain turned adult content protection on
* links to more than 250 different hosts (too many to look up), or content too complex to check in full

A submission that cannot be scanned in monitor mode is queued marked unchecked rather than refused, so a busy server never refuses mail. This happens when the scan fails, times out, or the workers are busy. Such mail is scanned again as it is sent, refused for the same findings, and deferred while it still cannot be scanned. One hour after it was queued, it is sent unchecked and reported, rather than retried until it bounces.

As mail is sent (`smtp-bree`), the verdict kept from submission is used. The language model is asked only where its verdict could change the outcome. Anything Spam Scanner would reject as spam is only logged unless both `SPAM_SCANNER_MONITOR_ONLY=false` and `SPAM_SCANNER_OUTBOUND_MONITOR_ONLY=false`.

### Mail that is never scanned

* Outbound mail from our own domain (`WEB_HOST`), and mail only to our own addresses.
* Inbound mail only to our own addresses, and mail with a passing DKIM signature of our domain aligned with its From address.
* Our own bounces (DSNs).

### Domain settings

Each domain's Advanced Settings page has these settings. They apply to mail the domain sends and, out of monitor mode, to mail it receives (see [Inbound mail](#inbound-mail)). Domains on the free plan always have the defaults.

| Setting                        | Default | What it does                                                                                                                               |
| ------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `has_adult_content_protection` | `false` | Links are checked with Cloudflare's family resolver too, and mail linking to a site it blocks for adult content is refused.                |
| `has_executable_protection`    | `true`  | Mail with a program attachment is refused. Turned off, program attachments neither block mail nor count toward the score.                  |
| `has_phishing_protection`      | `true`  | No longer a setting: phishing and malware links are always checked and refused. Kept for API clients, and ignored by the web form and API. |
| `has_virus_protection`         | `true`  | No longer a setting: viruses are refused whenever ClamAV is turned on. Kept for API clients, and ignored by the web form and API.          |

The first time `bree` starts with this version, the `reset-spam-scanner-settings` job turns adult content protection off for every domain, and phishing and virus protection on. It goes through the domains 1,000 at a time, with a short pause after each batch, and saves where it got to, so a restart goes on from there. It runs once: a `migrations` document in MongoDB marks it done, so an owner who turns adult content protection back on keeps it.

### Abuse reports

Abuse reports (ARF) that mailbox providers' feedback loops send to `EMAIL_ABUSE` are read by the MX server (`helpers/arf-report.js`). A report is read only if:

* it is to `EMAIL_ABUSE` alone, about abuse, fraud or a virus
* it is from an address in `ARF_REPORTERS`, passing DMARC with a DKIM signature of its own domain, or (for a reporter that signs nothing, as mailspamprotection.com) passing SPF for its own domain from a server whose reverse hostname is under that domain and forward-confirms, with DMARC not failing

`ARF_REPORTERS` names Yahoo's, Microsoft's (`staff@hotmail.com`), Comcast's (`abuse-noreply@alerts.xfinity.com`), SPFBL's (`admin@spfbl.net`), mailspamprotection.com's (`feedback@antispam.mailspamprotection.com`) and Abusix's (any address at `report.abusix.com`) feedback loops by default. Abusix sends its reports of complaints, spam trap hits and Blackhole MX hits to the address in our DKIM-FBL record. If you set `ARF_REPORTERS` yourself, add the new defaults to it. A report that names no recipient (Abusix hides its spam traps) counts once a day at most for each sender and reporter, and the minimum report counts keep any one reporter from resetting a sender.

Any other mail to `EMAIL_ABUSE` is delivered as before. So is a report that nothing came of, or one that could not be handled.

A report read:

* counts against the outbound SMTP reputation of the user who sent the message, as a truth source's spam rejection does
* blocks the sender of a message we forwarded, for the reporting alias's forwarding address alone, for 90 days (`ARF_RECIPIENT_BLOCK`). The sender's mail to that address then gets a temporary error (421). The block is listed on the alias's page, where its owner can lift it
* counts against the sender for everyone (`ARF_SENDER_BLOCK`), when the sender passed DMARC with a DKIM signature of its From domain (or of a domain above it). The sender is counted and listed by one name: the domain of its From address, or the address alone when that domain is on the allowlist or a truth source. An address that is on the allowlist itself, and our own mail (at our domain or the domains our users share, or sent by our SMTP servers), are never listed. Once at least 5 account owners whose plans are paid for have reported a sender's mail (the aliases, members and domains of one account count once), those are at least a tenth of the recipients that mail reached since the sender's first report, and that first report is at least 2 days old, the sender is put on the denylist for 7 days. It is the same denylist as everywhere else: the sender's mail gets its temporary error (421) with the page to ask for removal on, and admins list and remove its entries. Our alerts address (`EMAIL_ALERTS_FROM_EMAIL`) is emailed about every sender listed, with a link to review or remove it. A report of mail that did not pass that way counts against no one, so a spoofed address cannot be listed. A platform that sends for its users (a document signing or invoicing service, whose From address every user's mail shares) is kept off by the tenth: its other mail reaches far more recipients than are reported. Spamscanner's brand rules (such as a subject that writes a brand with digits for letters) catch phishing sent through one as it arrives
* is learned by every server's classifier as spam (`ARF_LEARN`), within daily limits for each mailbox, account and the whole service. Only the message's features that name no party are learned

A sender is put on that denylist with no report too, for mail to many addresses that no one has (`ARF_SENDER_TRAPS`). An address no alias names, at a domain whose catch-all forwards its mail to mailboxes elsewhere, may be one a sender made up. A sender that writes to 20 of them at one domain within a day, at the domains of 5 account owners whose plans are paid for within 30 days, is put on the denylist for 7 days, and our alerts address is emailed. Only a sender whose mail passed DMARC with a DKIM signature of its From domain, from a server SPF passes for under that domain too (so not a signed message someone else sends again), is counted, by that domain, and never one at a domain on the allowlist or a truth source. Mail a catch-all forwards to another mail server under the same addresses is not counted, nor mail to domains of the free plan, nor mail our own SMTP servers sent

A report is read in any layout: `multipart/report` as RFC 5965 writes it (ARF), or another message holding its feedback report (`message/feedback-report`, a file named `feedback-report.txt`, or its `Feedback-Type:` fields in its text, as mailspamprotection.com writes them) and the message reported or its header (`message/rfc822`, `text/rfc822-headers`, or a file named `original-headers.txt` or `mail-headers.txt`), as Abusix sends one. XARF reports are read too: a JSON part (`xarf.json`) of XARF's first versions (`Report`, `ReportType`, `SmtpRcptToAddress`, `Samples`) or of version 4 (`category`, `type`, `smtp_to`, `evidence`), alone or beside a feedback report of type `xarf`, and XARF 0.2's `Report-Type:` fields in a report's text. An XARF report of spam is read as one of abuse, of phishing or fraud as one of fraud, and of malware as one of a virus; others are delivered. The message reported is read from its sample when the report has no other copy. A report with only the header of the message reported counts and blocks, but teaches the classifier nothing.

A message a user sent that a truth source rejects as spam (a permanent verdict about the message, not about our IP addresses) is learned too, within the same limits, by its recipient and the sender's account. Every server's classifier reads what was learned within a minute.

Our users report spam too. Report spam in our webmail sends the message, attached as `original.eml`, to `EMAIL_ABUSE` through our SMTP servers. Such a report is learned as spam, within the same limits, only if:

* our SMTP servers sent it, from one of the user's mailboxes, to `EMAIL_ABUSE` alone, in the last day
* the attached message is one that mailbox received through our MX servers: each copy stored in a mailbox carries an `X-Forward-Email-Report` field made for that mailbox, with a hash of its body, so no one can report another mailbox's mail, or a message they wrote (a mailbox at `WEB_HOST` can report mail any address at `WEB_HOST` received, e.g. a shared one)
* our SMTP servers did not send the attached message (such a report goes to `EMAIL_ABUSE`, whose team looks into our users' mail)

At most 50 are read a day from each account. A report counts against the sender (when DMARC passed with a DKIM signature of its From domain), who is denylisted once several paying accounts reported them (see `ARF_SENDER_BLOCK`). A report from a mailbox at `WEB_HOST` denylists its sender at once, for 7 days (as a sender several accounts reported): the address when its domain is on the allowlist or a truth source, otherwise its domain, and never anything on the allowlist or ours, nor mail sent on someone else's behalf (with a Reply-To at another domain than its From address, as such a platform sends), whose sender is the platform's user, not the platform. Our alerts address (`EMAIL_ALERTS_FROM_EMAIL`) is emailed about every sender put on the denylist, and about a report from a mailbox at `WEB_HOST` that could not be acted on, with why. A report read is not delivered; any other is, and why it was not read is written to the console (`[ARF] user report not read`, or `[ARF] report not read` for a feedback loop's). An error reading or acting on a report is stored as a code bug, which emails the admins. Moving a message to the Junk folder only marks it as junk.

Mail to `EMAIL_ABUSE` (and its plus-addressed forms) gets no vacation or Sieve auto-reply, nor a bounce.

Mail to `EMAIL_ABUSE` is scanned like other mail, with the messages attached to it, so its `X-Spam-Scanner-*` headers say what was found in them. It is never deferred or filed as spam, and it gets no standard `X-Spam-*` headers.

### Feedback loop headers

Mail sent through the SMTP servers (SMTP, the API, and resent emails) asks mailbox providers to send their users' spam complaints to `EMAIL_ABUSE` (`ARF_CFBL`, on unless set to `false`). Each message gets:

* `CFBL-Address: abuse@forwardemail.net; report=arf` ([RFC 9477](https://www.rfc-editor.org/rfc/rfc9477.html)), which names where complaints go.
* `CFBL-Feedback-ID`, which names the email: its ID and a code made with `HELPER_ENCRYPTION_KEY`, so no one else can make one. A provider may report this field alone (RFC 9477 Section 8.2), and the report still counts against the user who sent the email. Without `HELPER_ENCRYPTION_KEY` the field is not added.
* A second DKIM signature of `DKIM_DOMAIN_NAME`, after the sending domain's own. RFC 9477 Section 3.1.3 requires one from each domain when the address is at another domain than the From address. Both signatures cover both fields. Mail from `DKIM_DOMAIN_NAME` itself keeps its one signature.

What a sender set is handled as follows:

* A `CFBL-Address` at another domain is kept (a message may have several).
* A `CFBL-Address` at our domain or a subdomain of it is removed, and so is one that is not an address alone. Our signature would otherwise make it count.
* A `CFBL-Feedback-ID` is replaced by ours (a message has one), so a sender cannot keep a report from being matched, or name an email someone else sent. A sender still knows its message by its `Message-ID`.

The second signature is added whenever the DKIM key is set, and the headers only when `EMAIL_ABUSE` is also an address at `DKIM_DOMAIN_NAME`. The MX and SMTP servers must share `HELPER_ENCRYPTION_KEY`, or a report of `CFBL-Feedback-ID` alone is not matched.

Mail the MX servers forward gets the two headers too, on each copy that carries `X-Forward-Email-Report` (so from a sender that passes DMARC):

* `CFBL-Address` is the same. The copy is already signed by `DKIM_DOMAIN_NAME`, and that signature covers both headers. The sender's own signature does not, which RFC 9477 Section 3.1.3 allows for mail signed before we get it. A provider that asks for both signatures sends no report for these copies.
* `CFBL-Feedback-ID` holds the `X-Forward-Email-Report` value (its `.` written `:`). A report of that header and the `Message-ID` alone still blocks the sender for that recipient.
* Mail that already has a `CFBL-Address` or `CFBL-Feedback-ID`, or a DKIM signature that names either, is forwarded as it is. Adding one could break the sender's signature.

Reports that come back are read like any other (see [Abuse reports](#abuse-reports)), so only from addresses in `ARF_REPORTERS`. When a new provider starts sending reports, they are delivered to `EMAIL_ABUSE`. To have them read instead, add the provider's feedback loop address to `ARF_REPORTERS`.

### Feedback loop DNS record

Mailbox providers that support DKIM-FBL ([draft-brotman-dkim-fbl](https://datatracker.ietf.org/doc/draft-brotman-dkim-fbl/)) look up a TXT record under the domain of a passing DKIM signature to find where to send complaints. Publish this record once for `DKIM_DOMAIN_NAME`:

| Name                                    | Type | Value                                               |
| --------------------------------------- | ---- | --------------------------------------------------- |
| `_feedback._domainkey.forwardemail.net` | TXT  | `v=DKIMRFBLv1;ra=mailto:abuse@forwardemail.net;c=y` |

On a self-hosted instance, use your own `DKIM_DOMAIN_NAME` in the name and `EMAIL_ABUSE` after `mailto:`.

* `ra` is where reports go. It is at the signing domain, so no verification record is needed for it.
* `c=y` asks for the reported message with its content, which learning needs. The draft defines only `c=n` (headers only, the default) and uses `c=y` in its examples, and a provider may send only headers either way.
* There is no `h` tag. It names a header that must be signed on every message, and not every copy the MX servers forward has a `CFBL-Feedback-ID` of ours, so providers would stop reporting those.

The record covers every selector. It applies to mail the SMTP servers send (by the second signature) and to mail the MX servers forward, which `DKIM_DOMAIN_NAME` already signs. Customers add nothing to their own DNS.

Check it with:

```sh
dig +short TXT _feedback._domainkey.forwardemail.net
```

DKIM-FBL is an Internet-Draft, not an RFC. Its latest version (06, January 2026) has expired without a successor, so check the draft for changes to the record format before relying on it with a new provider.


## Language model

The language model is optional: Spam Scanner works the same without it. On each MX and SMTP server, `ansible/playbooks/spamscanner-llm.yml` (imported by `mx1.yml`, `mx2.yml` and `smtp.yml`) sets up a dedicated Ollama:

* It listens on `127.0.0.1:SPAM_SCANNER_LLM_PORT` (11436) and can reach only loopback, so nothing can have it download a model. The playbook lifts that only while it pulls the base model.
* It runs as its own user, with its own binary, a pinned version and a checksum, a memory limit (`SPAM_SCANNER_LLM_MEMORY_MAX`), a CPU quota of half the server's CPUs, and a low CPU and I/O weight, so mail comes first.
* It sees none of the server's files but its binary, its models, the system's libraries and a few files of `/etc` (to start, look up a name and verify a certificate): the app and its `.env`, the rest of `/var`, `/opt`, `/etc`, `/usr/local`, `/home` and `/root` are empty or hidden to it, and it has no devices, no capabilities, a user namespace of its own and only an ordinary service's system calls. Its warm-up job runs the same way. `systemd-analyze security ollama-spamscanner` shows what is set.
* The model `spamscanner` is made from `SPAM_SCANNER_LLM_BASE_MODEL` (`gemma4:e2b`) and is loaded whenever Ollama starts (`ollama-spamscanner-warmup.service`).
* A health check runs every 5 minutes (`ollama-spamscanner-health-check.timer`). It restarts Ollama when it does not answer, and loads the model when it is not loaded. Failures alert through `failure-notification@`.
* It is not set up, or is stopped, on a server with one CPU, or with less memory than `SPAM_SCANNER_LLM_MEMORY_MAX` plus 2 GB: free memory before it first starts, and all the server has once it runs, so a deploy while mail is busy does not stop it. It is also stopped when `SPAM_SCANNER_LLM_MODE=off`. Ollama or its model failing to install, start or load is a warning, never a failed MX or SMTP deploy.

The app checks in the background whether the model is ready (`GET /api/ps`). It checks every 15 seconds while the model is ready, and every minute while it is not. No scan asks the model until it is ready, so a server without it, or one still loading it, scans as fast as with it off. While the model cannot be reached, it is not asked for 30 seconds, doubling to 5 minutes.

The model is asked only about close calls (`SPAM_SCANNER_LLM_MODE=auto`): inbound mail whose score is near the threshold, and outbound mail as it is sent. It reads at most `SPAM_SCANNER_LLM_MAX_INPUT_CHARS` of a message and answers within `SPAM_SCANNER_LLM_TIMEOUT` (3 seconds), or is not waited for.

It is log-only unless `SPAM_SCANNER_LLM_LOG_ONLY=false`: the model is asked as above, and its verdict is in the `llm` field of the message's `[SPAM_SCANNER]` line (with `log_only`) and in the `X-Spam-Scanner-LLM` header, but counts toward no score. A message is logged for a verdict other than ham alone, so what the model would have caught can be read from the logs. Log-only, outbound mail is not scanned again with the model as it is sent.

The model is not asked about inbound mail from a sender on the allowlist that passes DMARC (`known_sender` in the log).


## Environment variables

All are in `.env.defaults` and `.env.schema`. A duration under 100 ms (such as `0`) keeps its default.

| Variable                                | Default                                                                         | Meaning                                                                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SPAM_SCANNER_ENABLED`                  | `true`                                                                          | `false`: no scans, except of outbound mail for what blocks it (see `SPAM_SCANNER_OUTBOUND_BLOCK`).                                                               |
| `SPAM_SCANNER_MONITOR_ONLY`             | `true`                                                                          | Only log what would be marked as spam or blocked. Off only when explicitly `false`.                                                                              |
| `SPAM_SCANNER_OUTBOUND_MONITOR_ONLY`    | `true`                                                                          | Out of monitor mode: `false` rejects outbound spam at the reject threshold as it is sent.                                                                        |
| `SPAM_SCANNER_OUTBOUND_BLOCK`           | `true`                                                                          | Refuse outbound mail for a virus, program attachment, blocked link or GTUBE, in monitor mode too. `false` only logs it in monitor mode.                          |
| `SPAM_SCANNER_OUTBOUND_FAIL_CLOSED`     | `true`                                                                          | Out of monitor mode: an outbound message that could not be checked gets a temporary error. `false` sends it unchecked.                                           |
| `SPAM_SCANNER_HEADERS`                  | `true`                                                                          | Add `X-Spam-Scanner-*` headers to inbound mail.                                                                                                                  |
| `SPAM_SCANNER_MX_PERCENT`               | `100` (`10` in monitor mode)                                                    | Percentage of inbound mail scanned (0 to 100). Read when the MX server starts.                                                                                   |
| `SPAM_SCANNER_MX_WAIT`                  | `1s`                                                                            | In monitor mode, the most the MX server waits for a scan before delivering without its headers.                                                                  |
| `SPAM_SCANNER_TIMEOUT`                  | `8s`                                                                            | Time limit of a scan that only logs (22s at most).                                                                                                               |
| `SPAM_SCANNER_NETWORK_TIMEOUT`          | `2s`                                                                            | Time limit of each network check (link lookups) of such a scan.                                                                                                  |
| `SPAM_SCANNER_OUTBOUND_TIMEOUT`         | `20s`                                                                           | Time limit of a scan that decides what is blocked (22s at most).                                                                                                 |
| `SPAM_SCANNER_OUTBOUND_NETWORK_TIMEOUT` | `5s`                                                                            | Time limit of each network check of such a scan.                                                                                                                 |
| `SPAM_SCANNER_THREADS`                  | `1`                                                                             | Worker threads per process (each loads the classifier, about 60 MB).                                                                                             |
| `SPAM_SCANNER_MAX_MEMORY`               | `512`                                                                           | Most memory each worker may use (MB).                                                                                                                            |
| `SPAM_SCANNER_SEND_THREADS`             | `2`                                                                             | Worker threads in `smtp-bree`, which scans outbound mail as it is sent.                                                                                          |
| `SPAM_SCANNER_MAX_QUEUE`                | `50`                                                                            | Scans waiting for a worker, beyond which mail goes unscanned (out of monitor mode, outbound mail is then held back with a temporary error).                      |
| `SPAM_SCANNER_MAX_SIZE`                 | `25MB`                                                                          | Larger messages are not scanned by scans that only log (`0`: no limit).                                                                                          |
| `SPAM_SCANNER_STATS_INTERVAL`           | `1m`                                                                            | How often each process writes a `[SPAM_SCANNER] stats` line (`0` or `off`: never).                                                                               |
| `SPAM_SCANNER_CLOUDFLARE`               | (empty: on, except tests)                                                       | Look link hosts up with Cloudflare's malware (1.1.1.2) and family (1.1.1.3) resolvers.                                                                           |
| `SPAM_SCANNER_CLAMAV`                   | `false`                                                                         | Scan attachments with clamd on its default socket (Ansible does not install ClamAV).                                                                             |
| `SPAM_SCANNER_LLM_MODE`                 | `auto`                                                                          | `auto` (close calls only), `always`, or `off` (also `false`, `0`, `no`).                                                                                         |
| `SPAM_SCANNER_LLM_LOG_ONLY`             | `true`                                                                          | The model's verdict is only logged; `false`: it counts toward the score.                                                                                         |
| `SPAM_SCANNER_LLM_PORT`                 | `11436`                                                                         | Port of the local Ollama.                                                                                                                                        |
| `SPAM_SCANNER_LLM_URL`                  | (empty: local Ollama)                                                           | Another model server. One on the server itself must be `127.0.0.1` or `localhost` on `SPAM_SCANNER_LLM_PORT`.                                                    |
| `SPAM_SCANNER_LLM_API_KEY`              | (empty)                                                                         | Only for a server that requires one.                                                                                                                             |
| `SPAM_SCANNER_LLM_PROVIDER`             | `ollama`                                                                        | See [Spam Scanner's LLM docs](https://spamscanner.net/docs/llm/).                                                                                                |
| `SPAM_SCANNER_LLM_MODEL`                | `spamscanner`                                                                   | The model asked for (made by Ansible).                                                                                                                           |
| `SPAM_SCANNER_LLM_BASE_MODEL`           | `gemma4:e2b`                                                                    | (Ansible) The model it is made from.                                                                                                                             |
| `SPAM_SCANNER_LLM_MEMORY_MAX`           | `8G`                                                                            | (Ansible) Most memory Ollama may use.                                                                                                                            |
| `SPAM_SCANNER_LLM_PULL`                 | `false`                                                                         | (Ansible) Pull the base model again (otherwise only when missing).                                                                                               |
| `SPAM_SCANNER_LLM_TIMEOUT`              | `3s`                                                                            | Most a model answer may take.                                                                                                                                    |
| `SPAM_SCANNER_LLM_MAX_INPUT_CHARS`      | `1500`                                                                          | Characters of a message the model reads.                                                                                                                         |
| `SPAM_SCANNER_LLM_REDACT`               | (empty: unless local)                                                           | Remove personal data before a message goes to the model.                                                                                                         |
| `SPAM_SCANNER_LLM_KEEP_ALIVE`           | `-1m`                                                                           | How long Ollama keeps the model loaded (`-1m`: always).                                                                                                          |
| `ARF_ENABLED`                           | `true`                                                                          | Read abuse reports. `false` delivers them as before.                                                                                                             |
| `ARF_REPORTERS`                         | Yahoo's, Microsoft's, Comcast's, SPFBL's, mailspamprotection.com's and Abusix's | Feedback loop addresses, comma-separated (`@domain` for any address at that domain).                                                                             |
| `ARF_LEARN`                             | `true`                                                                          | Learn messages reported as spam.                                                                                                                                 |
| `ARF_RECIPIENT_BLOCK`                   | `true`                                                                          | Block the sender of mail we forwarded that its recipient reported, for that forwarding address alone.                                                            |
| `ARF_SENDER_BLOCK`                      | `true`                                                                          | Denylist a sender once several account owners reported its mail.                                                                                                 |
| `ARF_SENDER_TRAPS`                      | `true`                                                                          | Denylist a sender that writes to many addresses no one has, at several accounts' catch-all domains.                                                              |
| `ARF_CFBL`                              | `true`                                                                          | Add `CFBL-Address` and `CFBL-Feedback-ID` to mail the SMTP servers send (with a second DKIM signature of `DKIM_DOMAIN_NAME`) and to mail the MX servers forward. |


## Logs and stats

Spam Scanner writes to the console (pm2's logs), not to the Logs collection:

* `[SPAM_SCANNER] <verdict> {…}`: a message it would mark as spam, reject or block, with the score and tests, the hosts of links that show one address and go to another, the hosts that imitate or name a brand, the brand a display name claims with the domain it came from, the MX server's authentication results (with the DMARC policy, and whether a trusted forwarder's ARC seal passed), blocking findings, the language model's verdict, the client, the envelope sender, the From address, the subject (codes and addresses redacted, links reduced to their host), the recipient domains, and where it was scanned (`received`, `submitted` or `sending`). The body is never logged. These lines are for the monitor-mode trial run.
* `[SPAM_SCANNER] stats {…}`: every minute per process. It shows, by where mail was scanned, how many scans were made, not picked, skipped, expired, timed out, stopped and failed, the spam and blocking verdicts, scan times (average, median, p95, p99, slowest; waiting, on the worker, the language model), and errors and warnings.
* Warnings (scans skipped or timed out, the language model, unchecked mail) and errors are written once a minute at most, with a count.
* `[ARF]`: abuse reports read.

To see the feedback loop headers, send a message through SMTP and view its source: it has `CFBL-Address`, `CFBL-Feedback-ID`, and two `DKIM-Signature` headers (the sending domain's, then `d=forwardemail.net`).


## Runbook

### Deploying

1. Nothing has to be set: the defaults are monitor mode, 10% of inbound mail, and no ClamAV. To deploy without the language model, set `SPAM_SCANNER_LLM_MODE=off`. Publish the [feedback loop DNS record](#feedback-loop-dns-record) once.
2. Run the MX and SMTP playbooks (`mx1.yml`, `mx2.yml`, `smtp.yml`). They set up Ollama before the mail servers, and its model loads in the background. A server with too little free memory, or one CPU, skips it with a warning.
3. Deploy the app as usual (`pm2 deploy`). On its first start, `bree` runs the settings reset once.

Until Ollama has loaded the model, scans go on without it and never wait for it.

### Checking it works

* `pm2 logs mx | grep '\[SPAM_SCANNER\] stats'`, and the same for `smtp-bree` and the SMTP and API processes. Look for scans made, few timed out or skipped, and p95 scan times well under the time limits.
* `curl -s http://127.0.0.1:11436/api/ps` on an MX or SMTP server lists `spamscanner` when the model is loaded.
* `systemctl status ollama-spamscanner ollama-spamscanner-health-check.timer`, and `journalctl -u ollama-spamscanner -u ollama-spamscanner-warmup -u ollama-spamscanner-health-check`.
* The app logs `spam scanner language model is not ready` (with the reason) once until the model is ready.

### Turning things off

Change the variable in `.env.production`, push it with `node ansible-playbook ansible/playbooks/env.yml --user deploy`, and reload the processes it applies to (for example `pm2 reload mx`).

| To stop                                               | Set                                                                                                   |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Inbound scanning (any load on the MX servers)         | `SPAM_SCANNER_MX_PERCENT=0`                                                                           |
| All scanning but outbound refusals                    | `SPAM_SCANNER_ENABLED=false`                                                                          |
| Outbound refusals in monitor mode                     | `SPAM_SCANNER_OUTBOUND_BLOCK=false`                                                                   |
| The language model                                    | `SPAM_SCANNER_LLM_MODE=off`, and run the playbooks to stop Ollama                                     |
| Reading abuse reports (they are delivered as before)  | `ARF_ENABLED=false`                                                                                   |
| Blocking senders after reports, or learning from them | `ARF_RECIPIENT_BLOCK=false`, `ARF_SENDER_BLOCK=false`, `ARF_SENDER_TRAPS=false`, or `ARF_LEARN=false` |
| Feedback loop headers and the second DKIM signature   | `ARF_CFBL=false` (reload `smtp-bree` and `mx`)                                                        |

### Workers busy, or mail unchecked

If the stats show many `skipped_busy` or `expired` scans, or warnings about unchecked mail:

* Give the processes more workers (`SPAM_SCANNER_THREADS`; each needs about 60 MB plus up to `SPAM_SCANNER_MAX_MEMORY`) or a longer queue (`SPAM_SCANNER_MAX_QUEUE`).
* For `smtp-bree`, raise `SPAM_SCANNER_SEND_THREADS`. With `SMTP_PISCINA_ENABLED=true`, each of its threads starts a worker of its own, so watch memory.
* Lower `SPAM_SCANNER_MX_PERCENT` to take inbound load off the MX servers.

In monitor mode, unchecked outbound mail is held at most an hour after it was queued, then sent.

### The language model

* **Not ready:** check the health check's journal. Common causes are too little memory (the playbook skipped it), the model not pulled yet (run the playbook again; a pull that stalled goes on from where it stopped), or Ollama stopped by its start limit (the health check starts it again within 30 minutes).
* **A new base model:** set `SPAM_SCANNER_LLM_BASE_MODEL` (or `SPAM_SCANNER_LLM_PULL=true` to pull the same tag again) and run the playbooks.
* **No verdicts in the logs:** a `[SPAM_SCANNER]` line with `"llm":null` and a stats line with `"llm_paused":false` mean the model is off (`SPAM_SCANNER_LLM_MODE`) or was not asked (the score was not close, or the sender is on the allowlist). `"llm_paused":true` means it is not ready or not answering.
* **Slow answers:** the model is asked for close calls only, with a 3-second limit. Answers that time out are not waited for; the stats show how long they took.

### Recipient blocks

An alias owner sees blocks on the alias's page in My Account and can lift them there. A block lasts 90 days. It applies only while the alias exists with that forwarding address on a paid plan, and a block that cannot be read counts as none.

### Leaving monitor mode

1. Set `SPAM_SCANNER_MX_PERCENT=100` and watch the `[SPAM_SCANNER]` lines and stats for false positives for a while (out of monitor mode it is 100 unless set).
2. Set `SPAM_SCANNER_MONITOR_ONLY=false` and restart every process. Inbound spam is then filed in the spam folder of IMAP mailboxes (ours too, but not our abuse address), and forwarded with the standard `X-Spam-*` headers. At the reject threshold it is still filed in the spam folder of IMAP mailboxes, but not forwarded: the sender gets a temporary error (421) for its forwarding recipients, and once it has retried for `partialDeliveryRetryWindow` (4 hours) with a mailbox among them, they get it too, marked as spam, rather than the message being accepted without them. Outbound mail that could not be checked gets a temporary error (`SPAM_SCANNER_OUTBOUND_FAIL_CLOSED`), and the MX server waits up to `SPAM_SCANNER_TIMEOUT` for a scan. Each recipient domain's own protection settings are then applied to inbound mail too.
3. To also reject outbound spam as it is sent, set `SPAM_SCANNER_OUTBOUND_MONITOR_ONLY=false`.
4. Before relying on what was learned from abuse reports, consider learning only reports about mail Spam Scanner itself scored as likely spam. Anyone with a paid domain and a Yahoo or Outlook mailbox can report mail they sent themselves, within the daily limits.


## Limits

* Workers are per process: each SMTP, API and MX process has its own, and so does each `smtp-bree` thread with `SMTP_PISCINA_ENABLED=true`.
* What is learned from abuse reports is shared by every server, through Redis.
* Monitor mode still refuses, at submission, what outbound mail was refused for before Spam Scanner 7. Header limits (`helpers/header-limits.js`) refuse malformed headers no parser reads the same way: 421 on the MX servers, 552 on SMTP, and 400 from the API.
