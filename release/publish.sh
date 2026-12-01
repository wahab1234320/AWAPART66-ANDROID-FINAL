#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
cd "$(dirname "$0")"
W=/var/www/awapart66; S=/opt/awapart66/backend/src/server.js; C=backend-api-1
exec 9>/var/lock/awapart66-release.lock; flock -n 9
sha256sum -c SHA256SUMS
[[ $(realpath "$W") == "$W" && $(realpath "$S") == "$S" ]]
docker exec "$C" cat /app/src/server.js | cmp - "$S"
docker exec -i "$C" node --input-type=module --check < backend/server.js
old="$W/download/awapart66.apk"
for apk in app-release.apk "$old"; do apksigner verify "$apk"; done
cert(){ apksigner verify --print-certs "$1" | grep 'certificate SHA-256 digest:'; }
[[ $(cert app-release.apk) == "$(cert "$old")" ]]
aapt dump badging app-release.apk | grep -F "package: name='id.co.awapart66.app' versionCode='27470' versionName='2.7.47'"
python3 - "$W/download/version.json" <<'PY2'
import json,sys
assert json.load(open(sys.argv[1]))['versionCode']==27460
PY2
B=$(mktemp -d /var/backups/awapart66-d43.XXXXXXXX)
cp -p "$W/"{index,portal,customer}.html "$B/"
cp -p "$W/download/"{awapart66.apk,version.json} "$B/"
cp -p "$S" "$B/server.js"
docker exec backend-db-1 sh -c 'pg_dumpall -U "${POSTGRES_USER:-postgres}"' > "$B/database.sql"
test -s "$B/database.sql"
(cd "$B"; sha256sum *.html *.apk *.json *.js *.sql > SHA256SUMS; sha256sum -c SHA256SUMS)
echo "BACKUP: $B"
trap 'rc=$?; bash rollback.sh "$B" || echo ROLLBACK_FAILED; exit "$rc"' ERR
put(){ local src=$1 dst=$2; cp -p "$dst" "$dst.d43-new"; cat "$src" > "$dst.d43-new"; mv -f "$dst.d43-new" "$dst"; }
cat backend/server.js > "$S"
docker restart "$C" >/dev/null
for i in {1..30}; do curl -fsS --max-time 3 http://127.0.0.1:8080/health >/dev/null && break; sleep 2; done
curl -fsS --max-time 5 http://127.0.0.1:8080/health >/dev/null
for f in index portal customer; do put "web/$f.html" "$W/$f.html"; done
put app-release.apk "$old"
printf '%s\n' '{"versionCode":27470,"versionName":"2.7.47"}' > "$B/new-version.tmp"
put "$B/new-version.tmp" "$W/download/version.json"
for f in index.html portal.html customer.html download/awapart66.apk download/version.json; do curl -fsS --max-time 90 -H 'Cache-Control: no-cache' "https://awapart66.com/$f?v=$(date +%s)" | cmp - "$W/$f"; done
trap - ERR
echo "PRODUCTION VERIFIED: $B"
