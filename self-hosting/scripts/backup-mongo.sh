#!/bin/bash

set -e  # Exit script on any error

# (aws is a snap, whose directory cron does not have in PATH on every host)
export PATH="$PATH:/snap/bin"

TIMESTAMP=$(date +"%Y-%m-%d_%H-%M")
RETENTION_DAYS=7
CONTAINER_BACKUP_DIR="/backups"
BACKUP_DIR="$HOME/forwardemail.net/self-hosting/mongo-backups"
BACKUP_NAME="mongo-backup-$TIMESTAMP"
BACKUP_PATH="$BACKUP_DIR/$BACKUP_NAME"
TAR_FILE="$BACKUP_DIR/$BACKUP_NAME.tgz"

S3_BUCKET="forwardemail-selfhosted"
S3_PATH="s3://$S3_BUCKET/mongo-backups/"

# 0 0 * * * $HOME/forwardemail.net/self-hosting/scripts/backup-mongo.sh >> /var/log/mongo-backup.log 2>&1

# NOTE: restore
# aws s3 cp s3://forwardemail-selfhosted/mongo-backups/mongo-backup-YYYY-MM-DD_HH-MM.tgz /tmp/mongo-backup.tgz
# tar -xzf /tmp/mongo-backup.tgz -C /tmp
# docker exec -i mongodb mongorestore --drop --dir "/tmp/mongo-backup-YYYY-MM-DD_HH-MM"

echo "Starting MongoDB backup..."
docker exec mongodb mongodump --out "$CONTAINER_BACKUP_DIR/$BACKUP_NAME"

echo "Compressing backup..."
# (at a low CPU and disk priority, so mail is not slowed down)
nice -n 10 ionice -c2 -n7 tar -czf "$TAR_FILE" -C "$BACKUP_DIR" "$BACKUP_NAME"

echo "Cleaning up uncompressed backup..."
rm -rf "$BACKUP_PATH"

# Delete old backups
echo "Removing backups older than $RETENTION_DAYS days..."
find "$BACKUP_DIR" -name "mongo-backup-*.tgz" -mtime +$RETENTION_DAYS -exec rm -f {} \;

BACKUP_MAX_BANDWIDTH="${BACKUP_MAX_BANDWIDTH:-62.5MB/s}"

# Preserve endpoint_url and other existing settings while enforcing the cap.
aws configure set default.s3.preferred_transfer_client classic
aws configure set default.s3.max_bandwidth "$BACKUP_MAX_BANDWIDTH"
aws configure set default.s3.max_concurrent_requests 2

# Upload to S3 if enabled
echo "Uploading to S3..."

aws s3api create-bucket --bucket "$S3_BUCKET" 2>/dev/null || true
if aws s3 cp "$TAR_FILE" "$S3_PATH"; then
    echo "Backup successfully uploaded to S3: $S3_PATH"
else
    echo "Error uploading backup to S3." >&2
    exit 1
fi

echo "MongoDB backup process completed!"
