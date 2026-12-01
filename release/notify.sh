#!/usr/bin/env bash
set -Eeuo pipefail
curl -fsS https://awapart66.com/download/version.json | python3 -c 'import json,sys; assert json.load(sys.stdin)["versionCode"]==27470'
docker exec -i -w /app backend-api-1 node --input-type=module <<'JS'
import {initializeApp,applicationDefault} from 'firebase-admin/app';
import {getMessaging} from 'firebase-admin/messaging';
const m=getMessaging(initializeApp({credential:applicationDefault()}));
console.log(await m.send({topic:'aw66_release_updates',notification:{title:'AWAPART 66 PRO 2.7.47',body:'Pembaruan tersedia. Buka aplikasi untuk memperbarui.'},android:{ttl:86400000}}));
JS
