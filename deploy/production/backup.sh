#!/bin/sh
# Daily consistent SQLite backup of the Proofyr API database (task terms are not on-chain, so they
# must be backed up; everything else can be re-indexed). Keeps the last 14 days.
#   /etc/cron.d/proofyr-backup:  17 3 * * * root /opt/proofyr/src/deploy/production/backup.sh
set -eu
DEST=/opt/proofyr/backups
mkdir -p "$DEST" && chmod 700 "$DEST"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
docker exec proofyr-prod-api-1 node -e "
const { DatabaseSync, backup } = require('node:sqlite');
const db = new DatabaseSync('/data/proofyr.db', { readOnly: true });
backup(db, '/data/backup.tmp.db').then(() => { db.close(); }, (e) => { console.error(e); process.exit(1); });"
docker cp proofyr-prod-api-1:/data/backup.tmp.db "$DEST/proofyr-$STAMP.db"
docker exec proofyr-prod-api-1 node -e "require('node:fs').rmSync('/data/backup.tmp.db')"
chmod 600 "$DEST/proofyr-$STAMP.db"
find "$DEST" -name 'proofyr-*.db' -mtime +14 -delete
echo "backup ok: $DEST/proofyr-$STAMP.db"
