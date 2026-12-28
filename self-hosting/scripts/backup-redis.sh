#!/bin/bash

set -e  # Exit script on error

# (aws is a snap, whose directory cron does not have in PATH on every host)
export PATH="$PATH:/snap/bin"

# (not redis-data, which is where Redis itself keeps its dump.rdb)
BACKUP_DIR="$HOME/forwardemail.net/self-hosting/redis-backups"
TIMESTAMP=$(date +"%Y-%m-%d_%H-%M")
BACKUP_FILE="redis-$TIMESTAMP.rdb"
LOCAL_REDIS_DUMP="/data/dump.rdb"
RETENTION_DAYS=7

S3_BUCKET="forwardemail-selfhosted"
S3_PATH="s3://$S3_BUCKET/redis-backups/"

# 30 0 * * * $HOME/forwardemail.net/self-hosting/scripts/backup-redis.sh >> /var/log/redis-backup.log 2>&1

# NOTE: restore
# aws s3 cp s3://forwardemail-selfhosted/redis-backups/redis-YYYY-MM-DD_HH-MM.rdb /tmp/dump.rdb
# mv /tmp/dump.rdb $HOME/forwardemail.net/self-hosting/redis-data/dump.rdb
# restart services


echo "Triggering Redis backup..."
docker exec redis redis-cli bgsave

# Wait for Redis to complete the background save
echo "Waiting for Redis to complete BGSAVE..."
while true; do
    SAVE_STATUS=$(docker exec redis redis-cli info persistence | grep "rdb_bgsave_in_progress")
    if [[ "$SAVE_STATUS" == *"0"* ]]; then
        echo "Redis BGSAVE completed."
        break
    fi
    sleep 1
done

# Copy the dump file to backup directory
mkdir -p "$BACKUP_DIR"
if docker cp redis:"$LOCAL_REDIS_DUMP" "$BACKUP_DIR/$BACKUP_FILE"; then
    echo "Backup saved to: $BACKUP_DIR/$BACKUP_FILE"
else
    echo "Error: Redis backup failed. Dump file not found!" >&2
    exit 1
fi

BACKUP_MAX_BANDWIDTH="${BACKUP_MAX_BANDWIDTH:-62.5MB/s}"

# Preserve endpoint_url and other existing settings while enforcing the cap.
aws configure set default.s3.preferred_transfer_client classic
aws configure set default.s3.max_bandwidth "$BACKUP_MAX_BANDWIDTH"
aws configure set default.s3.max_concurrent_requests 2

# Upload to AWS S3 (if enabled)
echo "Uploading to S3..."

aws s3api create-bucket --bucket "$S3_BUCKET" 2>/dev/null || true
if aws s3 cp "$BACKUP_DIR/$BACKUP_FILE" "$S3_PATH"; then
    echo "Backup successfully uploaded to S3: $S3_PATH"
else
    echo "Error uploading backup to S3." >&2
    exit 1
fi

# Cleanup old backups
echo "Deleting backups older than $RETENTION_DAYS days..."
find "$BACKUP_DIR" -type f -name "redis-*.rdb" -mtime +$RETENTION_DAYS -exec rm -f {} \;
# (backups used to be kept in redis-data)
find "$HOME/forwardemail.net/self-hosting/redis-data" -type f -name "redis-*.rdb" -mtime +$RETENTION_DAYS -exec rm -f {} \; || true

echo "Redis backup process finished!"
