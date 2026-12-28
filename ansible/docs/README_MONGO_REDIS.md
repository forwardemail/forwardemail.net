# MongoDB and Valkey Deployment Guide

> \[!NOTE]
> This document describes the MongoDB (`mongo.yml`) and Valkey (`redis.yml`) Ansible playbooks for the Forward Email infrastructure.

> \[!NOTE]
> We use **custom installations** for both databases:
>
> * **MongoDB 6.0.27**: Installed directly from official MongoDB repository (no third-party Ansible roles)
> * **Valkey**: Compiled from source for maximum control
>
> This approach gives us full control over configuration and follows a consistent pattern across all database deployments.

> \[!IMPORTANT]
> These playbooks deploy production-grade database infrastructure with automated backups, security hardening, and email alerting.


## Overview

These playbooks provide complete automation for:

* **MongoDB v6** installation and configuration
* **Valkey** (Redis fork) installation and configuration
* **Dynamic swap configuration** (swap file size = system RAM)
* **TLS/SSL encryption** for both databases
* **UFW firewall** with dynamic IP whitelist management
* **DNS caching** with DNSSEC, DANE, and DNS-over-TLS support
* **Kernel optimizations** for database performance
* **Automated encrypted backups** to Cloudflare R2 once daily
* **Backup bandwidth limits** (62.5MB/s = 500Mbps per backup process by default)
* **Intelligent backup retention** (30-day retention with daily consolidation after 2 days)


## Architecture

### Inheritance Model

Both MongoDB and Redis playbooks inherit base configurations from `security.yml`:

```
security.yml (imported by mongo.yml and redis.yml)
├── Transparent Huge Pages (THP) disabled
├── ulimits configured (nofile: 65536, nproc: 65536)
├── Base sysctl settings (vm.swappiness: 0)
├── devops and deploy user creation
├── SSH hardening
└── Unbound DNS caching (via unbound.yml)

mongo.yml / redis.yml
├── Database-specific sysctl optimizations
├── TLS/SSL configuration
├── UFW firewall with IP whitelist
├── Automated encrypted backups to R2
└── Database installation and configuration
```

> \[!TIP]
> **Key point:** THP, ulimits, and base sysctl settings are configured once in `security.yml` and inherited by all hosts including `mongo` and `redis`. This avoids duplication and ensures consistency.

### User Model

> \[!IMPORTANT]
> **Security best practice:** Database services run as dedicated unprivileged users:

* **MongoDB** runs as `mongod` user (created by MongoDB package)
* **Redis** runs as `redis` user (created by Redis package)
* **deploy** user is for application code deployment
* **devops** user has sudo access for administration

This provides proper isolation and follows the principle of least privilege.


## Files

* **`mongo.yml`** - MongoDB deployment playbook
* **`redis.yml`** - Redis deployment playbook
* **`unbound.yml`** - DNS caching with DNSSEC/DANE support
* **`security.yml`** - Security hardening (updated to include mongo/redis hosts)
* **`requirements.yml`** - Ansible collections and roles (MongoDB and Valkey use custom installations)


## Prerequisites

### No External Dependencies

> \[!NOTE]
> **No Ansible Galaxy roles required!** Both MongoDB and Valkey use custom installations:
>
> * **MongoDB**: Installed directly from official MongoDB APT repository
> * **Valkey**: Compiled from source (GitHub release)
>
> This eliminates external dependencies and gives us full control over the installation process.

### Environment Variables

The following environment variables must be set before running the playbooks:

#### Common Variables

```bash
# SSL/TLS Certificates
export SSL_KEY_PATH="/path/to/ssl/key.pem"
export SSL_CERT_PATH="/path/to/ssl/cert.pem"
export SSL_CA_PATH="/path/to/ssl/ca.pem"

# Cloudflare R2 / S3-Compatible Storage
export AWS_ACCESS_KEY_ID="your-r2-access-key-id"
export AWS_SECRET_ACCESS_KEY="your-r2-secret-access-key"
export AWS_ENDPOINT_URL="https://your-account-id.r2.cloudflarestorage.com"

# Backup Encryption
export BACKUP_SECRET="your-strong-backup-encryption-password"

# Optional: maximum transfer rate per backup process (62.5MB/s = 500Mbps)
export BACKUP_MAX_BANDWIDTH="62.5MB/s"
```

#### MongoDB-Specific Variables

```bash
export MONGO_HOST="mongo.example.com"  # Hostname or IP address
export MONGO_PORT="27017"  # Default: 27017
export MONGO_USER="admin"  # Admin username (single user with all permissions)
export MONGO_PASS="your-strong-mongodb-password"  # Admin password
export MONGO_BACKUP_BUCKET="forwardemail-backups"

# Logs MongoDB
export LOGS_HOST="logs.example.com"
export LOGS_PORT="27017"
export LOGS_USER="admin"
export LOGS_PASS="your-strong-logs-mongodb-password"
export LOGS_NAME="forwardemail_logs"
export LOGS_BACKUP_BUCKET="forwardemail-backups"  # Optional, defaults to "forwardemail-backups"
```

> \[!NOTE]
> **Single Admin User:** We use one admin user (`MONGO_USER`/`MONGO_PASS`) with all necessary roles:
>
> * `root` - Full administrative access
> * `userAdminAnyDatabase` - User management
> * `dbAdminAnyDatabase` - Database administration
> * `readWriteAnyDatabase` - Read/write all databases
> * `clusterAdmin` - Cluster management
> * `backup` + `restore` - Backup operations
>
> This simplifies credential management while maintaining full functionality.

#### Redis-Specific Variables

```bash
export REDIS_HOST="redis.example.com"
export REDIS_PASSWORD="your-strong-redis-password"
export REDIS_BACKUP_BUCKET="forwardemail-backups"  # Optional, defaults to "forwardemail-backups"
export REDIS_DATA_DIR="/var/lib/valkey"  # Optional, defaults to "/var/lib/valkey"
```


## Features

### 1. Security & Access Control

#### Dynamic IP Whitelist

> \[!NOTE]
> Both playbooks automatically fetch and maintain an IP whitelist from:

```
https://forwardemail.net/ips/v4.txt?comments=false
```

* UFW rules are updated every 10 minutes via systemd timer
* Only whitelisted IPs can access MongoDB (port 27017) and Redis (port 6380)
* Automatic addition of new IPs and removal of old IPs
* Changes are applied without manual intervention

#### TLS/SSL Encryption

> \[!IMPORTANT]
> All database connections are encrypted with TLS/SSL.

**MongoDB:**

* Configured with `requireTLS` mode
* Uses combined PEM file (certificate + key)
* CA certificate for client verification
* All connections must use TLS

**Redis:**

* TLS enabled on port 6380 (standard port 6379 disabled)
* Password authentication required
* Separate certificate, key, and CA files
* Client authentication optional (`tls-auth-clients no`)

### 2. Automated Encrypted Backups

#### Backup Schedule

* MongoDB backups run daily at 02:00 via systemd timer
* Logs MongoDB backups run daily at 02:15 via systemd timer
* Redis backups run daily at 02:30 via systemd timer
* Each timer adds up to 10 minutes of randomized delay and catches up after downtime
* Uploads are capped at `BACKUP_MAX_BANDWIDTH` (default `62.5MB/s` = 500Mbps)

#### Encryption

> \[!IMPORTANT]
> All backups are encrypted using **GPG symmetric encryption** with AES256 cipher before uploading to R2:

```bash
# MongoDB backup encryption
mongodump --archive --gzip | \
  gpg --symmetric --cipher-algo AES256 --batch --yes --passphrase-file /etc/forwardemail-backups/backup.passphrase | \
  aws s3 cp - s3://bucket/path/backup.archive.gz.gpg

# Redis backup encryption
gpg --symmetric --cipher-algo AES256 --batch --yes --passphrase-file /etc/forwardemail-backups/backup.passphrase < dump.rdb | \
  aws s3 cp - s3://bucket/path/backup.rdb.gpg
```

#### Backup Strategy

**MongoDB:**

* Uses `mongodump` with `--archive` for a single streamed archive
* Compressed with gzip before encryption
* Streamed directly to R2 (no local storage required)

**Redis:**

* Uses `BGSAVE` command (non-blocking background save)
* Creates RDB snapshot without impacting production
* Waits for BGSAVE completion before uploading

#### Storage Structure

Backups are organized in a hierarchical folder structure for easy navigation:

```
s3://bucket-name/
  mongo/
    mongo-backup-2025-11-18T02:00:00Z.gz.gpg
    logs-mongo-backup-2025-11-18T02:15:00Z.gz.gpg
  redis/
    redis-backup-2025-11-18T02:30:00Z.rdb.gpg
```

### 3. Intelligent Backup Retention

Cleanup runs automatically after each backup with the following retention policy:

* **0-2 days**: Keep all daily backups
* **3-30 days**: Keep only the latest backup per day
* **30+ days**: Delete all backups

This provides:

* Fine-grained recovery for the past 2 days
* Daily recovery points for the past month
* Automatic cleanup to control storage costs

### 4. DNS Caching with DNSSEC and DANE

**Unbound DNS resolver** is automatically configured on all hosts via `unbound.yml` (imported by `security.yml`).

**Features:**

* **DNSSEC validation** - Cryptographic verification of DNS responses
* **DANE/TLSA support** - DNS-based authentication of TLS certificates
* **DNS-over-TLS (DoT)** - Encrypted DNS queries to Cloudflare (1.1.1.1)
* **Query minimization** - Enhanced privacy
* **Aggressive NSEC** - Faster negative responses
* **DNS rebinding protection** - Security hardening

**Cache TTLs optimized for fast failover:**

* Minimum TTL: 60 seconds
* Maximum TTL: 300 seconds (5 minutes)
* Negative cache TTL: 60 seconds

**Verification:**

```bash
# Test DNS resolution
dig @127.0.0.1 +short cloudflare.com

# Verify DNSSEC
dig @127.0.0.1 +dnssec cloudflare.com

# Check DANE/TLSA records
dig @127.0.0.1 +short TLSA _443._tcp.example.com

# Check Unbound status
sudo systemctl status unbound
```

### 5. Dynamic Swap Configuration

Both MongoDB and Redis playbooks automatically configure swap space per official recommendations.

**Redis Official Documentation:**

> "Ensured that swap is enabled and that your swap file size is equal to amount of memory on your system. If Linux does not have swap set up, and your Redis instance accidentally consumes too much memory, Redis can crash when it is out of memory, or the Linux kernel OOM killer can kill the Redis process."

Source: [Redis Administration - Memory](https://redis.io/docs/latest/operate/oss_and_stack/management/admin/)

**Implementation:**

* Automatically detects total system RAM using `free -m`
* Creates `/swapfile` with size equal to RAM
* Sets `vm.swappiness=1` (minimize swapping but allow for safety)
* Overrides `vm.swappiness=0` from security.yml
* Idempotent: only recreates swap if size doesn't match RAM
* Persists across reboots via `/etc/fstab`

**Verification:**

```bash
# Check swap status
sudo swapon --show

# Check swappiness setting
sysctl vm.swappiness

# View swap usage
free -h
```

**Why this matters:**

* **Without swap:** Database crashes or OOM killer terminates process
* **With swap:** Latency spikes are detectable, allowing intervention before crash
* **Swappiness=1:** Minimizes performance impact while providing safety net

### 6. Performance Optimizations

#### Kernel Parameters (Inherited from security.yml)

**Base settings for all hosts:**

* `vm.swappiness = 0` - Disable swapping (overridden to `1` for MongoDB/Redis)
* `nofile = 65536` - File descriptor limit
* `nproc = 65536` - Process limit
* THP disabled via systemd service

#### MongoDB-Specific Optimizations

```
vm.dirty_background_ratio = 10
vm.dirty_ratio = 20
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
net.ipv4.tcp_fin_timeout = 30
net.ipv4.tcp_keepalive_intvl = 30
net.ipv4.tcp_keepalive_time = 120
```

#### Redis-Specific Optimizations

```
vm.overcommit_memory = 1
net.core.somaxconn = 65536
net.ipv4.tcp_max_syn_backlog = 65536
```

**See:** `MONGODB_PERFORMANCE_TUNING.md` and `REDIS_PERFORMANCE_TUNING.md` for detailed explanations.

### 6. Restoring Encrypted Backups

Run these on the database server as root (`sudo -i`), with the credentials that the playbook wrote: `set -a; . /etc/forwardemail-backups/mongodb.env; set +a` (`redis.env` for Redis). See [DISASTER\_RECOVERY.md](DISASTER_RECOVERY.md) for the whole procedure.

#### MongoDB Restore

`mongod` must be running. `--drop` replaces each collection that is in the backup.

```bash
# Download and decrypt backup
aws s3 cp s3://bucket/mongo/mongo-backup-2025-11-18T02:00:00Z.gz.gpg - \
  --endpoint-url="$AWS_ENDPOINT_URL" | \
  gpg --decrypt --batch --yes --passphrase-file /etc/forwardemail-backups/backup.passphrase | \
  mongorestore --config /etc/forwardemail-backups/mongodump.yml --archive --gzip --drop

# Or save to file first
aws s3 cp s3://bucket/mongo/mongo-backup-2025-11-18T02:00:00Z.gz.gpg backup.gpg \
  --endpoint-url="$AWS_ENDPOINT_URL"
gpg --decrypt --output backup.archive.gz backup.gpg
mongorestore --config /etc/forwardemail-backups/mongodump.yml --archive=backup.archive.gz --gzip --drop
```

#### Redis Restore

```bash
# Stop Redis (Valkey), which writes its own data to dump.rdb when it stops
systemctl stop valkey-server

# Download, decrypt, and restore
aws s3 cp s3://bucket/redis/redis-backup-2025-11-18T02:30:00Z.rdb.gpg - \
  --endpoint-url="$AWS_ENDPOINT_URL" | \
  gpg --decrypt --batch --yes --passphrase-file /etc/forwardemail-backups/backup.passphrase > /var/lib/valkey/dump.rdb

# Set ownership
chown valkey:valkey /var/lib/valkey/dump.rdb

# Start Redis
systemctl start valkey-server
```


## Usage

### Running the Playbooks

#### MongoDB

```bash
# Set environment variables
export MONGO_HOST="mongo.example.com"
export SSL_KEY_PATH="/path/to/ssl/key.pem"
export SSL_CERT_PATH="/path/to/ssl/cert.pem"
export SSL_CA_PATH="/path/to/ssl/ca.pem"
export AWS_ACCESS_KEY_ID="your-r2-access-key-id"
export AWS_SECRET_ACCESS_KEY="your-r2-secret-access-key"
export AWS_ENDPOINT_URL="https://your-account-id.r2.cloudflarestorage.com"
export BACKUP_SECRET="your-backup-password"

# Run playbook
ansible-playbook ansible/playbooks/mongo.yml -i ansible/playbooks/templates/hosts.yml
```

#### Redis

```bash
# Set environment variables
export REDIS_HOST="redis.example.com"
export REDIS_PASSWORD="your-redis-password"
export SSL_KEY_PATH="/path/to/ssl/key.pem"
export SSL_CERT_PATH="/path/to/ssl/cert.pem"
export SSL_CA_PATH="/path/to/ssl/ca.pem"
export AWS_ACCESS_KEY_ID="your-r2-access-key-id"
export AWS_SECRET_ACCESS_KEY="your-r2-secret-access-key"
export AWS_ENDPOINT_URL="https://your-account-id.r2.cloudflarestorage.com"
export BACKUP_SECRET="your-backup-password"

# Run playbook
ansible-playbook ansible/playbooks/redis.yml -i ansible/playbooks/templates/hosts.yml
```


## Monitoring & Maintenance

### Check Backup Status

```bash
# MongoDB backup timer status
sudo systemctl status mongodb-backup.timer

# Redis backup timer status
sudo systemctl status redis-backup.timer

# View backup logs
sudo journalctl -u mongodb-backup.service -f
sudo journalctl -u redis-backup.service -f
```

### Check UFW Whitelist Updates

```bash
# MongoDB UFW whitelist timer status
sudo systemctl status mongo-ufw-whitelist-update.timer

# Redis UFW whitelist timer status
sudo systemctl status redis-ufw-whitelist-update.timer

# View UFW status
sudo ufw status numbered
```

### Manual Backup Trigger

```bash
# Trigger MongoDB backup manually
sudo systemctl start mongodb-backup.service

# Trigger Redis backup manually
sudo systemctl start redis-backup.service
```

### List Backups in R2

```bash
# List MongoDB backups
aws s3 ls s3://forwardemail-backups/mongo/ --recursive --endpoint-url="$AWS_ENDPOINT_URL"

# List Redis backups
aws s3 ls s3://forwardemail-backups/redis/ --recursive --endpoint-url="$AWS_ENDPOINT_URL"
```


## Security Considerations

1. **BACKUP\_SECRET**: Store securely (e.g., in a password manager or secrets management system)
2. **SSL Certificates**: Ensure certificates are properly secured with appropriate file permissions
3. **R2 Credentials**: Use dedicated R2 access keys with minimal permissions (read/write to backup bucket only)
4. **Redis Password**: Use a strong password (generate with `openssl rand -base64 32`)
5. **IP Whitelist**: Regularly verify the IP whitelist source is accurate and up-to-date


## Troubleshooting

### MongoDB won't start

```bash
# Check MongoDB logs
sudo journalctl -u mongod -n 50

# Verify TLS certificate permissions
ls -la /etc/mongodb/ssl/

# Test TLS certificate
openssl x509 -in /etc/mongodb/ssl/mongodb.pem -text -noout
```

### Redis won't start

```bash
# Check Redis logs
sudo journalctl -u valkey-server -n 50

# Verify Redis configuration
valkey-server --test-memory 1024

# Check TLS configuration
redis-cli --tls --cert "$SSL_CERT_PATH" --key "$SSL_KEY_PATH" --cacert "$SSL_CA_PATH" -p 6380 PING
```

### Backup failures

```bash
# Check backup service logs
sudo journalctl -u mongodb-backup.service -n 50
sudo journalctl -u redis-backup.service -n 50

# Verify R2 credentials
aws s3 ls --endpoint-url="$AWS_ENDPOINT_URL"

# Test GPG encryption
echo "test" | gpg --symmetric --cipher-algo AES256 --batch --yes --passphrase "test" | gpg --decrypt --batch --yes --passphrase "test"
```

### UFW whitelist not updating

```bash
# Check timer status
sudo systemctl status mongo-ufw-whitelist-update.timer

# Manually run update script
sudo /usr/local/bin/update-mongo-ufw-whitelist.sh

# Verify IP list is accessible
curl -s https://forwardemail.net/ips/v4.txt?comments=false
```


## Performance Considerations

### MongoDB

* Backups stream compressed archives without requiring a local dump file
* `mongodump` reads from the database but doesn't block writes
* Consider running backups during off-peak hours if performance is critical
* Monitor WiredTiger cache pressure during backups

### Redis

* `BGSAVE` uses fork() which requires free memory equal to dataset size
* No blocking of client operations during backup
* Monitor disk I/O during save operations
* RDB persistence configured with balanced save intervals


## Architecture

### MongoDB Configuration

* **Version**: MongoDB 6.0.27 (Community Edition)
* **Port**: 27017 (TLS required)
* **Authentication**: Enabled
* **Storage Engine**: WiredTiger
* **Replication**: Not configured (standalone)

> \[!WARNING]
> **MongoDB is LOCKED to v6.0.27** - Do not upgrade to v7 or v8 due to severe performance regressions (up to 3x slower queries, increased memory overhead, degraded concurrency). See [MONGODB\_OPERATIONS\_GUIDE.md](MONGODB_OPERATIONS_GUIDE.md) for details and references.

### Redis Configuration

* **Port**: 6380 (TLS), 6379 disabled
* **Authentication**: Password required
* **Persistence**: RDB + AOF
* **AOF Sync**: everysec
* **RDB Save**: 900s/1 change, 300s/10 changes, 60s/10000 changes


## License

[(BUSL-1.1 AND MPL-2.0)](LICENSE.md) © [Forward Email LLC](https://forwardemail.net)
