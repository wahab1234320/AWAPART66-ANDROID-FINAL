#!/usr/bin/env bash
set -Eeuo pipefail
B=${1:?backup path required}; W=/var/www/awapart66
[[ $B == /var/backups/awapart66-d43.* ]]
(cd "$B"; sha256sum -c SHA256SUMS)
put(){ cp -p "$1" "$2.d43-rollback"; mv -f "$2.d43-rollback" "$2"; }
for f in index portal customer; do put "$B/$f.html" "$W/$f.html"; done
for f in awapart66.apk version.json; do put "$B/$f" "$W/download/$f"; done
cat "$B/server.js" > /opt/awapart66/backend/src/server.js
docker restart backend-api-1 >/dev/null
echo 'SOURCE ROLLBACK COMPLETE; database not restored'
