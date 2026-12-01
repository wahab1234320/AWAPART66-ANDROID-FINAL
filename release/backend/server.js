import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import 'dotenv/config';

const { Pool } = pg;
const app = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: true } : undefined });
const uploadDir = process.env.UPLOAD_DIR || './uploads';
fs.mkdirSync(uploadDir, { recursive: true, mode: 0o750 });

// Fail closed: never start with a placeholder JWT secret or an unrestricted/empty CORS policy.
const jwtSecret = String(process.env.JWT_SECRET || '');
if (jwtSecret.length < 32 || /CHANGE_ME|REPLACE|EXAMPLE|SECRET/i.test(jwtSecret)) {
  throw new Error('JWT_SECRET wajib diisi secret acak minimal 32 karakter; jangan gunakan nilai contoh.');
}
const allowedOrigins = String(process.env.CORS_ORIGIN || '').split(',').map(v => v.trim()).filter(Boolean);
if (!allowedOrigins.length || allowedOrigins.some(v => !/^https:\/\//i.test(v))) {
  throw new Error('CORS_ORIGIN wajib berisi minimal satu origin HTTPS yang benar.');
}
app.set('trust proxy', 1); // Nginx reverse proxy; review this value if proxy topology changes.
app.use(helmet());
app.use(cors({ origin: allowedOrigins, credentials: false }));
app.use(express.json({ limit: '200kb' }));
app.use(rateLimit({ windowMs: 15*60*1000, limit: 180 }));
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5*1024*1024, files: 1 },
  fileFilter: (_req,file,cb)=>cb(null, ['image/jpeg','image/png','image/webp','application/pdf'].includes(file.mimetype))
});
function detectProofType(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (buffer.length >= 3 && buffer[0]===0xff && buffer[1]===0xd8 && buffer[2]===0xff) return { ext:'.jpg', mime:'image/jpeg' };
  if (buffer.length >= 8 && buffer.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return { ext:'.png', mime:'image/png' };
  if (buffer.length >= 12 && buffer.toString('ascii',0,4)==='RIFF' && buffer.toString('ascii',8,12)==='WEBP') return { ext:'.webp', mime:'image/webp' };
  if (buffer.length >= 5 && buffer.subarray(0,5).toString('ascii')==='%PDF-') return { ext:'.pdf', mime:'application/pdf' };
  return null;
}

async function expireTransferHolds(db=pool){
 return db.query(`WITH expired AS (UPDATE bookings b SET status='DIBATALKAN' WHERE b.transfer_hold_until <= now() AND b.status='MENUNGGU_TRANSFER' AND b.payment_method='TRANSFER' AND COALESCE(b.proof_file,'')='' AND b.payment_verified_at IS NULL AND b.actual_check_in IS NULL AND b.actual_check_out IS NULL AND NOT EXISTS(SELECT 1 FROM finance_entries f WHERE f.booking_id=b.id) RETURNING b.id) INSERT INTO audit_logs(admin_email,action,booking_id) SELECT 'SYSTEM','OPS:TRANSFER_EXPIRED',id FROM expired`);
}
async function init(){
 await pool.query(`CREATE TABLE IF NOT EXISTS aw_promo_drafts(id bigserial PRIMARY KEY, title text NOT NULL, code text NOT NULL UNIQUE, kind text NOT NULL CHECK(kind IN ('percent','fixed')), amount integer NOT NULL CHECK(amount>0), starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, quota integer NOT NULL CHECK(quota>0), created_at timestamptz DEFAULT now(), CHECK(ends_at>starts_at), CHECK(kind<>'percent' OR amount<=100))`);

 await pool.query(`ALTER TABLE aw_promo_drafts ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT false; ALTER TABLE aw_promo_drafts ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false; ALTER TABLE aw_promo_drafts ADD COLUMN IF NOT EXISTS cycle_started_at timestamptz, ADD COLUMN IF NOT EXISTS funding text NOT NULL DEFAULT 'company', ADD COLUMN IF NOT EXISTS company_share integer NOT NULL DEFAULT 100; CREATE TABLE IF NOT EXISTS aw_promo_owner_approval(promo_id bigint REFERENCES aw_promo_drafts(id), owner_id text NOT NULL, PRIMARY KEY(promo_id,owner_id))`);

 await pool.query(`
 CREATE TABLE IF NOT EXISTS admins(id SERIAL PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,created_at TIMESTAMPTZ DEFAULT now());
 CREATE TABLE IF NOT EXISTS units(id SERIAL PRIMARY KEY,name TEXT NOT NULL,location TEXT NOT NULL,description TEXT DEFAULT '',price_daily BIGINT NOT NULL CHECK(price_daily>=0),active BOOLEAN DEFAULT true,created_at TIMESTAMPTZ DEFAULT now());
 CREATE TABLE IF NOT EXISTS bookings(id TEXT PRIMARY KEY,customer_name TEXT NOT NULL,phone TEXT NOT NULL,unit_id INT REFERENCES units(id),check_in DATE NOT NULL,days INT NOT NULL CHECK(days BETWEEN 1 AND 90),total BIGINT NOT NULL,status TEXT NOT NULL DEFAULT 'MENUNGGU_TRANSFER',proof_file TEXT,created_at TIMESTAMPTZ DEFAULT now());
 CREATE TABLE IF NOT EXISTS partners(id SERIAL PRIMARY KEY,owner_name TEXT NOT NULL,phone TEXT NOT NULL,property_name TEXT NOT NULL,property_type TEXT NOT NULL DEFAULT 'Apartemen',cooperation_type TEXT NOT NULL DEFAULT 'Pengelolaan sewa',status TEXT NOT NULL DEFAULT 'BARU',created_at TIMESTAMPTZ DEFAULT now());
 CREATE TABLE IF NOT EXISTS audit_logs(id BIGSERIAL PRIMARY KEY,admin_email TEXT,action TEXT,booking_id TEXT,created_at TIMESTAMPTZ DEFAULT now());
 `);
 await pool.query(`ALTER TABLE units ADD COLUMN IF NOT EXISTS price_weekly BIGINT CHECK(price_weekly>0); ALTER TABLE units ADD COLUMN IF NOT EXISTS price_monthly BIGINT CHECK(price_monthly>0); ALTER TABLE bookings ADD COLUMN IF NOT EXISTS rental_period TEXT NOT NULL DEFAULT 'daily';`);
 await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS scheduled_start timestamptz; ALTER TABLE bookings ADD COLUMN IF NOT EXISTS scheduled_end timestamptz; ALTER TABLE bookings ADD COLUMN IF NOT EXISTS time_package text; ALTER TABLE units ADD COLUMN IF NOT EXISTS package_enabled jsonb NOT NULL DEFAULT '{}'::jsonb; ALTER TABLE units ADD COLUMN IF NOT EXISTS time_rates jsonb NOT NULL DEFAULT '{}'::jsonb`);
 await pool.query(`ALTER TABLE units ADD COLUMN IF NOT EXISTS room_group text;`);
 // Additive, idempotent schema upgrade. Existing rows are preserved.
 const migration = fs.readFileSync(path.join(process.cwd(),'migrations/001_owner_finance_foundation.sql'),'utf8');
 await pool.query(migration);
 const financeMigration = fs.readFileSync(path.join(process.cwd(),'migrations/002_payment_finance_integration.sql'),'utf8');
 await pool.query(financeMigration);
 await pool.query(fs.readFileSync(path.join(process.cwd(),"migrations/003_owner_commission.sql"),"utf8"));
 await pool.query(`CREATE TABLE IF NOT EXISTS payment_accounts(id SERIAL PRIMARY KEY, bank TEXT NOT NULL, account_number TEXT NOT NULL, account_name TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT true)`);
 await pool.query(`ALTER TABLE units ADD COLUMN IF NOT EXISTS operational_state text NOT NULL DEFAULT 'READY'; ALTER TABLE bookings ADD COLUMN IF NOT EXISTS actual_check_in timestamptz; ALTER TABLE bookings ADD COLUMN IF NOT EXISTS actual_check_out timestamptz;`);
 await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS transfer_hold_until timestamptz`);
 await pool.query(`ALTER TABLE aw_promo_drafts ADD COLUMN IF NOT EXISTS min_total bigint NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS max_discount bigint, ADD COLUMN IF NOT EXISTS target_unit text NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS target_owner text NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS target_package text NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS target_day text NOT NULL DEFAULT ''`);
 await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS promo_cycle timestamptz, ADD COLUMN IF NOT EXISTS promo_id bigint REFERENCES aw_promo_drafts(id), ADD COLUMN IF NOT EXISTS promo_code_snapshot text, ADD COLUMN IF NOT EXISTS normal_total bigint, ADD COLUMN IF NOT EXISTS promo_discount bigint, ADD COLUMN IF NOT EXISTS promo_commission bigint, ADD COLUMN IF NOT EXISTS promo_owner_net bigint; CREATE INDEX IF NOT EXISTS aw_booking_promo_idx ON bookings(promo_id)`);
 await pool.query(`CREATE TABLE IF NOT EXISTS customer_accounts(id BIGSERIAL PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,created_at TIMESTAMPTZ DEFAULT now()); ALTER TABLE bookings ADD COLUMN IF NOT EXISTS customer_account_id BIGINT REFERENCES customer_accounts(id);`);
 await pool.query(fs.readFileSync(path.join(process.cwd(),'migrations/006_email_recovery.sql'),'utf8'));
 await pool.query(fs.readFileSync(path.join(process.cwd(),'migrations/007_google.sql'),'utf8'));
 await pool.query(fs.readFileSync(path.join(process.cwd(),'migrations/008_session_recovery.sql'),'utf8'));
 await pool.query(fs.readFileSync(path.join(process.cwd(),'migrations/009_account_management.sql'),'utf8'));
 await pool.query(fs.readFileSync(path.join(process.cwd(),'migrations/010_owner_signup.sql'),'utf8'));
 await pool.query(fs.readFileSync(path.join(process.cwd(),'migrations/011_owner_dashboard.sql'),'utf8'));
 await pool.query(fs.readFileSync(path.join(process.cwd(),'migrations/012_unit_lifecycle.sql'),'utf8'));
 await pool.query(fs.readFileSync(path.join(process.cwd(),'migrations/013_admin_profiles.sql'),'utf8'));
 await pool.query(fs.readFileSync(path.join(process.cwd(),'migrations/014_admin_permissions.sql'),'utf8'));
 await pool.query(`ALTER TABLE units ADD COLUMN IF NOT EXISTS facilities jsonb NOT NULL DEFAULT '[]'::jsonb; ALTER TABLE units ADD COLUMN IF NOT EXISTS building_facilities jsonb NOT NULL DEFAULT '[]'::jsonb`);
 await pool.query(`CREATE TABLE IF NOT EXISTS unit_gallery(unit_id INT NOT NULL REFERENCES units(id) ON DELETE CASCADE, position INT NOT NULL CHECK(position BETWEEN 1 AND 9), mime TEXT NOT NULL, data BYTEA NOT NULL, PRIMARY KEY(unit_id,position))`);
 await pool.query(`CREATE TABLE IF NOT EXISTS unit_photos(unit_id INT PRIMARY KEY REFERENCES units(id) ON DELETE CASCADE, mime TEXT NOT NULL, data BYTEA NOT NULL, version UUID NOT NULL)`);
 const email=process.env.ADMIN_EMAIL, password=process.env.ADMIN_PASSWORD;
 if(email && password && password!=='CHANGE_THIS_BEFORE_DEPLOY' && !(await pool.query('SELECT 1 FROM admins LIMIT 1')).rowCount){
   if(String(password).length < 12) throw new Error('ADMIN_PASSWORD minimal 12 karakter sebelum membuat akun admin.');
   const hash=await bcrypt.hash(password,12);
   await pool.query('INSERT INTO admins(email,password_hash) VALUES($1,$2) ON CONFLICT(email) DO NOTHING',[email,hash]);
 }
}
const accountTables={admin:'admins',owner:'owner_accounts',customer:'customer_accounts'};
function sessionAuth(role){return async(req,res,next)=>{try{
 const p=jwt.verify((req.headers.authorization||'').replace(/^Bearer\s+/,''),jwtSecret,{algorithms:['HS256']});
 if(p.role!==role)return res.sendStatus(403);
 if(typeof p.jti!=='string'||typeof p.pv!=='string'||!p.id)return res.sendStatus(401);
 const q=await pool.query(`SELECT password_hash FROM ${accountTables[role]} WHERE id=$1${role==='owner'||role==='admin'?' AND active=true':''}`,[p.id]);
 if(!q.rowCount||p.pv!==passwordVersion(q.rows[0].password_hash))return res.sendStatus(401);
 const revoked=await pool.query('SELECT 1 FROM revoked_sessions WHERE jti=$1',[p.jti]);if(revoked.rowCount)return res.sendStatus(401);
 req[role]=p;next();}catch{return res.sendStatus(401);}};}
const auth=sessionAuth('admin'),ownerAuth=sessionAuth('owner'),customerAuth=sessionAuth('customer');
function issueSession(a,role){return jwt.sign({id:a.id,email:a.email,role,pv:passwordVersion(a.password_hash)},jwtSecret,{expiresIn:role==='customer'?'2h':'8h',jwtid:crypto.randomUUID()});}
const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const superOnly=asyncRoute(async(req,res,next)=>{const q=await pool.query('SELECT 1 FROM admins WHERE id=$1 AND active AND super_admin',[req.admin.id]);if(!q.rowCount)return res.sendStatus(403);next();});
const permissionKeys=['units','bookings','operations','finance','partners','reports'];
const validPermissions=v=>Array.isArray(v)&&v.every(k=>permissionKeys.includes(k));
const permit=k=>asyncRoute(async(req,res,next)=>{const q=await pool.query('SELECT super_admin,permissions FROM admins WHERE id=$1 AND active',[req.admin.id]);const a=q.rows[0];if(!a||(!a.super_admin&&!(a.permissions||[]).includes(k)))return res.sendStatus(403);next();});
app.get('/api/admin/me',auth,asyncRoute(async(req,res)=>{const q=await pool.query('SELECT id,email,full_name,job_title,super_admin,permissions FROM admins WHERE id=$1 AND active',[req.admin.id]);res.json(q.rows[0]);}));
app.get('/health',(_req,res)=>res.json({ok:true,service:'AWAPART 66 API'}));
app.post('/api/owner/login',rateLimit({windowMs:15*60*1000,limit:8}),asyncRoute(async(req,res)=>{
 const {email,password}=req.body||{};
 const q=await pool.query('SELECT id,email,password_hash,active FROM owner_accounts WHERE email=$1',[String(email||'').toLowerCase().trim()]);
 if(!q.rowCount||!q.rows[0].active||!await bcrypt.compare(password||'',q.rows[0].password_hash))return res.status(401).json({error:'Email atau password salah'});
 const token=issueSession(q.rows[0],'owner');
 res.json({token,expiresIn:28800,role:'owner'});
}));

app.post('/api/admin/login',rateLimit({windowMs:15*60*1000,limit:8}),asyncRoute(async(req,res)=>{
 const {email,password}=req.body||{};
 const q=await pool.query('SELECT * FROM admins WHERE lower(trim(email))=lower(trim($1))',[email||'']);
 if(q.rowCount!==1 || !q.rows[0].active || typeof password!=='string' || !await bcrypt.compare(password,q.rows[0].password_hash)) return res.status(401).json({error:'Email atau password salah'});
 const token=issueSession(q.rows[0],'admin');
 res.json({token,expiresIn:28800});
}));
const customerLimit=rateLimit({windowMs:15*60*1000,limit:8});
const passwordVersion=h=>crypto.createHmac('sha256',jwtSecret).update(h).digest('hex');
function customerCredentials(body){const email=typeof body?.email==='string'?body.email.trim().toLowerCase():'';const password=typeof body?.password==='string'?body.password:'';return {email,password,valid:email.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)&&password.length>=12&&Buffer.byteLength(password)<=72};}
app.post('/api/customer/register',customerLimit,asyncRoute(async(req,res)=>{const {email,password,valid}=customerCredentials(req.body);if(!valid)return res.status(400).json({error:'Email valid dan kata sandi minimal 12 karakter, maksimal 72 byte diperlukan'});const hash=await bcrypt.hash(password,12);const created=await pool.query('INSERT INTO customer_accounts(email,password_hash) VALUES($1,$2) ON CONFLICT(email) DO NOTHING RETURNING id',[email,hash]);if(created.rowCount){try{await sendCustomerLink(created.rows[0].id,email,'verify');}catch{console.error('[RECOVERY] registration verification delivery failed');}}res.status(201).json({message:'Jika akun baru berhasil dibuat, periksa email untuk verifikasi. Jika belum menerima, gunakan tombol verifikasi email dengan kata sandi akun.'});}));
app.post('/api/customer/login',customerLimit,asyncRoute(async(req,res)=>{const {email,password,valid}=customerCredentials(req.body);if(!valid)return res.status(401).json({error:'Email atau password salah'});const q=await pool.query('SELECT id,password_hash FROM customer_accounts WHERE email=$1',[email]);if(!q.rowCount||!await bcrypt.compare(password,q.rows[0].password_hash))return res.status(401).json({error:'Email atau password salah'});res.json({token:issueSession(q.rows[0],'customer'),role:'customer'});}));

const emailLimit=rateLimit({windowMs:15*60*1000,limit:5});
const digestEmailToken=t=>crypto.createHash('sha256').update(t).digest('hex');
async function sendCustomerLink(id,email,purpose){
 const key=process.env.BREVO_API_KEY;
 if(!key)throw new Error('Email service not configured');
 const raw=crypto.randomBytes(32).toString('hex');
 await pool.query('DELETE FROM customer_email_tokens WHERE expires_at<now()');
 await pool.query("INSERT INTO customer_email_tokens(digest,customer_id,purpose,expires_at) VALUES($1,$2,$3,now()+interval '20 minutes')",[digestEmailToken(raw),id,purpose]);
 const link=publicOrigin+'/recovery.html#'+purpose+':'+raw;
 try { await sendManagementMail(email,purpose==='verify'?'Verifikasi email AWAPART 66':'Reset kata sandi AWAPART 66','Buka tautan ini dalam 20 menit: '+link+' . Abaikan jika Anda tidak meminta ini.'); }
 catch(e){await pool.query('DELETE FROM customer_email_tokens WHERE digest=$1',[digestEmailToken(raw)]);throw e;}
}
app.post('/api/customer/email/request',emailLimit,asyncRoute(async(req,res)=>{
 const {email,password,valid}=customerCredentials(req.body); const purpose=req.body?.purpose;
 if(!['verify','reset'].includes(purpose))return res.status(400).json({error:'Permintaan tidak valid'});
 if(!process.env.BREVO_API_KEY)return res.status(503).json({error:'Layanan email belum tersedia'});
 const q=await pool.query('SELECT id,email,password_hash,email_verified_at FROM customer_accounts WHERE email=$1',[email]); const a=q.rows[0];
 if(a && (purpose==='reset'?!!a.email_verified_at:valid&&await bcrypt.compare(password,a.password_hash))){try{await sendCustomerLink(a.id,a.email,purpose)}catch{console.error('Customer email delivery failed');}}
 res.json({message:'Jika akun terdaftar dan email telah diverifikasi, tautan akan dikirim. Periksa juga folder spam.'});
}));
app.post('/api/customer/email/confirm',emailLimit,asyncRoute(async(req,res)=>{
 const {token,purpose,password}=req.body||{};
 if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token)||!['verify','reset'].includes(purpose))return res.status(400).json({error:'Tautan tidak valid'});
 if(purpose==='reset'&&(typeof password!=='string'||password.length<12||Buffer.byteLength(password)>72))return res.status(400).json({error:'Kata sandi minimal 12 karakter, maksimal 72 byte'});
 const hash=purpose==='reset'?await bcrypt.hash(password,12):null;
 const c=await pool.connect();try{await c.query('BEGIN');const q=await c.query('DELETE FROM customer_email_tokens WHERE digest=$1 AND purpose=$2 AND expires_at>now() RETURNING customer_id',[digestEmailToken(token),purpose]);if(!q.rowCount){await c.query('ROLLBACK');return res.status(400).json({error:'Tautan kedaluwarsa atau sudah digunakan'});}const id=q.rows[0].customer_id;
 if(purpose==='verify')await c.query('UPDATE customer_accounts SET email_verified_at=now() WHERE id=$1',[id]);else await c.query('UPDATE customer_accounts SET password_hash=$1 WHERE id=$2 AND email_verified_at IS NOT NULL',[hash,id]);
 await c.query('DELETE FROM customer_email_tokens WHERE customer_id=$1 AND purpose=$2',[id,purpose]);await c.query('COMMIT');res.json({message:'Berhasil. Silakan masuk kembali.'});}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));


for(const role of ['admin','owner','customer']){
 app.post('/api/'+role+'/logout',sessionAuth(role),asyncRoute(async(req,res)=>{
 const p=req[role];await pool.query('DELETE FROM revoked_sessions WHERE expires_at<now()');
 await pool.query('INSERT INTO revoked_sessions(jti,expires_at) VALUES($1,to_timestamp($2)) ON CONFLICT DO NOTHING',[p.jti,p.exp]);res.json({ok:true});}));
}
app.post('/api/account/recovery/request',emailLimit,asyncRoute(async(req,res)=>{
 const {role,email}=req.body||{};if(!['admin','owner'].includes(role)||typeof email!=='string'||email.length>254)return res.sendStatus(400);
 if(!process.env.BREVO_API_KEY)return res.sendStatus(503);
 const q=await pool.query(`SELECT id,email FROM ${accountTables[role]} WHERE lower(trim(email))=$1 AND recovery_enabled=true${role==='owner'||role==='admin'?' AND active=true':''}`,[email.trim().toLowerCase()]);
 if(q.rowCount===1){const a=q.rows[0],raw=randomHex();try{
 await pool.query('DELETE FROM privileged_recovery WHERE expires_at<now()');
 await pool.query("INSERT INTO privileged_recovery(digest,role,account_id,email,expires_at) VALUES($1,$2,$3,$4,now()+interval '20 minutes')",[digestEmailToken(raw),role,a.id,a.email]);
 await sendManagementMail(a.email,'Pemulihan akun AWAPART 66','Buka dalam 20 menit: '+publicOrigin+'/recovery.html#'+role+':'+raw+' . Abaikan jika tidak meminta.');}catch{await pool.query('DELETE FROM privileged_recovery WHERE digest=$1',[digestEmailToken(raw)]);console.error('Privileged recovery delivery failed');}}
 res.json({message:'Jika akun terdaftar dan email telah diverifikasi, tautan akan dikirim. Periksa juga folder spam.'});
}));
app.post('/api/account/recovery/confirm',emailLimit,asyncRoute(async(req,res)=>{
 const {role,token,password}=req.body||{};if(!['admin','owner'].includes(role)||typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token)||typeof password!=='string'||password.length<12||Buffer.byteLength(password)>72)return res.sendStatus(400);
 const hash=await bcrypt.hash(password,12),c=await pool.connect();try{await c.query('BEGIN');
 const q=await c.query('SELECT account_id,email FROM privileged_recovery WHERE digest=$1 AND role=$2 AND expires_at>now()',[digestEmailToken(token),role]);if(!q.rowCount){await c.query('ROLLBACK');return res.status(400).json({error:'Tautan tidak valid'});}
 const a=q.rows[0];const locked=await c.query(`SELECT id FROM ${accountTables[role]} WHERE id=$1 AND email=$2 AND recovery_enabled=true${role==='owner'||role==='admin'?' AND active=true':''} FOR UPDATE`,[a.account_id,a.email]);
 const used=await c.query('DELETE FROM privileged_recovery WHERE digest=$1 AND role=$2 AND expires_at>now() RETURNING account_id',[digestEmailToken(token),role]);
 if(!locked.rowCount||!used.rowCount){await c.query('ROLLBACK');return res.status(400).json({error:'Tautan tidak valid'});}
 await c.query(`UPDATE ${accountTables[role]} SET password_hash=$1 WHERE id=$2`,[hash,a.account_id]);await c.query('DELETE FROM privileged_recovery WHERE role=$1 AND account_id=$2',[role,a.account_id]);await c.query('COMMIT');res.json({message:'Kata sandi diperbarui. Silakan masuk kembali.'});
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));
const publicOrigin=String(process.env.PUBLIC_ORIGIN||'').trim();
if(!['https://staging.awapart66.com','https://awapart66.com'].includes(publicOrigin))throw Error('PUBLIC_ORIGIN invalid');
const googleReady=()=>!!(process.env.GOOGLE_CLIENT_ID&&process.env.GOOGLE_CLIENT_SECRET);
const randomHex=()=>crypto.randomBytes(32).toString('hex');
app.post('/api/auth/google/start',customerLimit,asyncRoute(async(req,res)=>{
 if(!googleReady())return res.status(503).json({error:'Google Login belum dikonfigurasi'});
 const state=randomHex(), poll=randomHex(), verifier=randomHex();
 await pool.query('DELETE FROM google_attempts WHERE expires_at<now()');
 await pool.query("INSERT INTO google_attempts(state,poll_digest,verifier,expires_at) VALUES($1,$2,$3,now()+interval '5 minutes')",[state,digestEmailToken(poll),verifier]);
 const u=new URL('https://accounts.google.com/o/oauth2/v2/auth');
 u.search=new URLSearchParams({client_id:process.env.GOOGLE_CLIENT_ID,redirect_uri:publicOrigin+'/api/auth/google/callback',response_type:'code',scope:'openid email',state,code_challenge:crypto.createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',prompt:'select_account'}).toString();
 res.set('Cache-Control','no-store').json({url:u.href,poll});
}));
app.get('/api/auth/google/callback',asyncRoute(async(req,res)=>{
 res.set('Cache-Control','no-store');
 const {state,code}=req.query;if(typeof state!=='string'||typeof code!=='string'||!googleReady())return res.status(400).send('Login Google tidak selesai. Kembali ke aplikasi.');
 const a=await pool.query('UPDATE google_attempts SET used=true WHERE state=$1 AND used=false AND expires_at>now() RETURNING verifier',[state]);if(!a.rowCount)return res.status(400).send('Permintaan kedaluwarsa.');
 try{
 const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({code,client_id:process.env.GOOGLE_CLIENT_ID,client_secret:process.env.GOOGLE_CLIENT_SECRET,redirect_uri:publicOrigin+'/api/auth/google/callback',grant_type:'authorization_code',code_verifier:a.rows[0].verifier}),signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error('exchange');const d=await r.json();
 // Userinfo is obtained directly from Google using the access token issued to this client.
 const ur=await fetch('https://openidconnect.googleapis.com/v1/userinfo',{headers:{Authorization:'Bearer '+d.access_token},signal:AbortSignal.timeout(10000)});if(!ur.ok)throw Error('userinfo');const u=await ur.json();if(u.email_verified!==true||typeof u.sub!=='string'||typeof u.email!=='string')throw Error('identity');
 const email=u.email.trim().toLowerCase();let q=await pool.query('SELECT id,password_hash FROM customer_accounts WHERE google_sub=$1',[u.sub]);
 if(!q.rowCount){const hash=await bcrypt.hash(randomHex(),12);q=await pool.query('INSERT INTO customer_accounts(email,password_hash,email_verified_at,google_sub) VALUES($1,$2,now(),$3) ON CONFLICT DO NOTHING RETURNING id,password_hash',[email,hash,u.sub]);}
 if(!q.rowCount)throw Error('existing account');
 await pool.query('UPDATE google_attempts SET customer_id=$1 WHERE state=$2',[q.rows[0].id,state]);res.send('Login Google berhasil. Kembali ke aplikasi AWAPART 66.');
 }catch{await pool.query('UPDATE google_attempts SET failed=true WHERE state=$1',[state]);res.status(400).send('Login Google gagal. Jika email sudah terdaftar, gunakan login biasa.');}
}));
app.post('/api/auth/google/poll',asyncRoute(async(req,res)=>{
 const poll=req.body?.poll;if(typeof poll!=='string'||! /^[a-f0-9]{64}$/.test(poll))return res.sendStatus(400);
 const key=digestEmailToken(poll);const q=await pool.query('DELETE FROM google_attempts WHERE poll_digest=$1 AND expires_at>now() AND (customer_id IS NOT NULL OR failed) RETURNING customer_id,failed',[key]);res.set('Cache-Control','no-store');if(!q.rowCount)return res.json({pending:true});if(q.rows[0].failed)return res.status(400).json({error:'Login Google gagal. Gunakan login biasa jika email sudah terdaftar.'});
 const a=await pool.query('SELECT id,password_hash FROM customer_accounts WHERE id=$1',[q.rows[0].customer_id]);if(!a.rowCount)return res.sendStatus(401);res.json({token:issueSession(a.rows[0],'customer')});
}));

app.get('/api/customer/me',customerAuth,asyncRoute(async(req,res)=>{const q=await pool.query('SELECT email FROM customer_accounts WHERE id=$1',[req.customer.id]);if(!q.rowCount)return res.status(401).json({error:'Akun tidak tersedia'});res.json(q.rows[0]);}));
app.get('/api/customer/bookings',customerAuth,asyncRoute(async(req,res)=>{const q=await pool.query('SELECT id,check_in,days,total,status,payment_method,scheduled_start,scheduled_end,time_package FROM bookings WHERE customer_account_id=$1 ORDER BY created_at DESC LIMIT 100',[req.customer.id]);res.json(q.rows);}));
async function roomAvailabilityRows(rows,from,days,window=timeWindow({check_in:from,days})){
 await expireTransferHolds();
 const q=await pool.query(`SELECT u.id,u.active,u.operational_state, EXISTS(SELECT 1 FROM bookings b WHERE b.unit_id=u.id AND b.status NOT IN ('DITOLAK','DIBATALKAN') AND b.actual_check_out IS NULL AND ((COALESCE(b.scheduled_start,b.check_in::timestamp AT TIME ZONE 'Asia/Jakarta') < $3::timestamptz AND COALESCE(b.scheduled_end,(b.check_in+b.days)::timestamp AT TIME ZONE 'Asia/Jakarta') > $2::timestamptz) OR (b.actual_check_in IS NOT NULL AND b.actual_check_out IS NULL AND $2::timestamptz <= now()))) AS booked FROM units u WHERE u.id=ANY($1::int[])`,[rows.map(r=>r.id),window.start,window.end]);
 const byId=new Map(q.rows.map(r=>[String(r.id),r]));
 return rows.map(r=>{const a=byId.get(String(r.id));return {...r,active:a?.active,room_status:!a||!a.active?'NONAKTIF':a.booked?'TERBOOKING':a.operational_state!=='READY'?'BELUM READY':'READY',operational_state:a?.operational_state,availability_from:from,availability_days:days};});
}
async function roomAvailability(req,res,rows){
 const from=String(req.query.from||new Date(Date.now()+7*3600000).toISOString().slice(0,10));
 const days=Number(req.query.days||1);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!Number.isFinite(Date.parse(from))||new Date(from).toISOString().slice(0,10)!==from||!Number.isInteger(days)||days<1||days>90)return res.status(400).json({error:'Periode tidak valid'});
 let window;try{window=timeWindow({check_in:from,days,rental_period:req.query.rental_period,time_package:req.query.time_package,start_time:req.query.start_time,hours:req.query.hours});}catch(e){return res.status(400).json({error:e.message});}
 const period=String(req.query.rental_period||'daily');if(!['daily','weekly','monthly'].includes(period))return res.status(400).json({error:'Periode tidak valid'});
 const availability=(await roomAvailabilityRows(rows.filter(u=>window.mode?(packageAllowed(u,window.mode==='short'?window.key:window.mode)&&Number(u.time_rates?.[window.key])>0):packageAllowed(u,period)),from,days,window)).map(({time_rates,...r})=>({...r,available_packages:availablePackages({...r,time_rates}),selected_price:window.key?(packageAllowed(r,window.mode==='short'?window.key:window.mode)?Number(time_rates?.[window.key]||0):0):null,scheduled_start:window.start,scheduled_end:window.end}));
 res.set('Cache-Control','no-store');res.json(availability);
}
app.get('/api/units',customerAuth,asyncRoute(async(req,res)=>{
 const q=await pool.query('SELECT id,name,location,room_group,description,facilities,building_facilities,time_rates,package_enabled,price_daily,price_weekly,price_monthly,(SELECT version FROM unit_photos WHERE unit_id=units.id) AS photo_version FROM units WHERE active=true ORDER BY id');
 return roomAvailability(req,res,q.rows);
}));
app.post('/api/partners',customerAuth,asyncRoute(async(req,res)=>{
 const {owner_name,phone,property_name,property_type='Apartemen',cooperation_type='Pengelolaan sewa'}=req.body||{};
 if(!owner_name?.trim()||!/^\+?[0-9]{8,16}$/.test(String(phone||'').replace(/[\s-]/g,''))||!property_name?.trim()) return res.status(400).json({error:'Data pengajuan kerja sama tidak valid'});
 const q=await pool.query('INSERT INTO partners(owner_name,phone,property_name,property_type,cooperation_type) VALUES($1,$2,$3,$4,$5) RETURNING id,status,created_at',[owner_name.trim(),String(phone).replace(/[\s-]/g,''),property_name.trim(),property_type,cooperation_type]);
 res.status(201).json(q.rows[0]);
}));
app.get('/api/admin/partners',auth,permit('partners'),asyncRoute(async(_req,res)=>{
 const q=await pool.query('SELECT id,owner_name,phone,property_name,property_type,cooperation_type,status,created_at FROM partners ORDER BY created_at DESC');res.json(q.rows);
}));
app.patch('/api/admin/partners/:id/status',auth,permit('partners'),asyncRoute(async(req,res)=>{
 const allowed=['BARU','DIHUBUNGI','DISETUJUI','DITOLAK'];if(!allowed.includes(req.body?.status))return res.status(400).json({error:'Status tidak valid'});
 const q=await pool.query('UPDATE partners SET status=$1 WHERE id=$2 RETURNING id,status',[req.body.status,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'Pengajuan tidak ditemukan'});res.json(q.rows[0]);
}));
app.get('/api/bookings/lookup',customerAuth,asyncRoute(async(req,res)=>{
 const phone=String(req.query.phone||'').replace(/[\s-]/g,'');const id=String(req.query.id||'');
 if(!/^\+?[0-9]{8,16}$/.test(phone)||!id) return res.status(400).json({error:'Nomor WhatsApp dan kode booking wajib diisi'});
 const q=await pool.query(`SELECT b.id,b.check_in,b.days,b.scheduled_start,b.scheduled_end,b.time_package,b.total,b.status,b.payment_method,u.name AS unit_name FROM bookings b JOIN units u ON u.id=b.unit_id WHERE b.id=$1 AND b.phone=$2 AND b.customer_account_id=$3`,[id,phone,req.customer.id]);
 if(!q.rowCount)return res.status(404).json({error:'Booking tidak ditemukan'});res.json(q.rows[0]);
}));
app.get('/api/admin/units',auth,permit('units'),asyncRoute(async(req,res)=>{
 const q=await pool.query(`SELECT u.id,u.name,u.location,u.room_group,u.description,u.facilities,u.building_facilities,u.price_daily,u.price_weekly,u.price_monthly,u.active,u.owner_id,u.application_id,u.commission_bps,(SELECT version FROM unit_photos WHERE unit_id=u.id) AS photo_version,o.full_name AS owner_name FROM units u LEFT JOIN owner_accounts o ON o.id=u.owner_id ORDER BY u.id`);
 return roomAvailability(req,res,q.rows);
}));
function optionalRate(v){if(v===null||v==='')return null; if(!Number.isSafeInteger(Number(v))||Number(v)<=0)throw new Error('Tarif harus bilangan rupiah positif');return Number(v);}
app.put('/api/admin/units/:id/room-group',auth,permit('units'),asyncRoute(async(req,res)=>{
 const raw=req.body?.room_group;
 if(typeof raw!=='string'||raw.length>120||!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Kelompok tidak valid'});
 const name=raw.trim().replace(/\s+/g,' ');
 const q=await pool.query('UPDATE units SET room_group=$1 WHERE id=$2 RETURNING id,room_group',[name||null,req.params.id]);
 if(!q.rowCount)return res.status(404).json({error:'Unit tidak ditemukan'});
 res.json(q.rows[0]);
}));
app.post('/api/admin/units',auth,permit('units'),asyncRoute(async(req,res)=>{
 const {name,location,description='',price_daily,price_weekly=null,price_monthly=null}=req.body||{};
 if(!name||!location||!Number.isSafeInteger(Number(price_daily))||Number(price_daily)<0)return res.status(400).json({error:'Data unit tidak valid'});
 let w,m;try{w=optionalRate(price_weekly);m=optionalRate(price_monthly)}catch(e){return res.status(400).json({error:e.message})}
 if(Number(price_daily)===0&&!w&&!m)return res.status(400).json({error:'Pilih minimal satu tarif sewa positif'});
 const q=await pool.query('INSERT INTO units(name,location,description,price_daily,price_weekly,price_monthly) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[name,location,description,price_daily,w,m]);res.status(201).json(q.rows[0]);
}));
app.patch('/api/admin/units/:id',auth,permit('units'),asyncRoute(async(req,res)=>{
 const {name,location,description='',price_daily,active=true,price_weekly,price_monthly}=req.body||{};
 if(!name?.trim()||!location?.trim()||!Number.isSafeInteger(Number(price_daily))||Number(price_daily)<0)return res.status(400).json({error:'Data unit tidak valid'});
 let w,m;try{w=price_weekly===undefined?null:optionalRate(price_weekly);m=price_monthly===undefined?null:optionalRate(price_monthly)}catch(e){return res.status(400).json({error:e.message})}
 const q=await pool.query('UPDATE units SET name=$1,location=$2,description=$3,price_daily=$4,active=$5,price_weekly=CASE WHEN $7::boolean THEN $8::bigint ELSE price_weekly END,price_monthly=CASE WHEN $9::boolean THEN $10::bigint ELSE price_monthly END WHERE id=$6 RETURNING *',[name.trim(),location.trim(),description,price_daily,!!active,req.params.id,price_weekly!==undefined,w,price_monthly!==undefined,m]);if(!q.rowCount)return res.status(404).json({error:'Unit tidak ditemukan'});res.json(q.rows[0]);
}));
function timeWindow(body){
 const date=String(body.check_in||''); const mode=String(body.time_package||'');
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)throw Error('Tanggal tidak valid');
 const days=Number(body.days); if(!Number.isInteger(days)||days<1||days>90)throw Error('Durasi tidak valid');
 let clock='00:00',hours=days*24,key=null;
 if(!mode && body.start_time != null && body.start_time !== '') { clock=String(body.start_time); if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(clock))throw Error('Jam mulai tidak valid'); }
 if(mode){if(days!==1||body.rental_period!=='daily')throw Error('Paket jam hanya untuk satu paket harian');
 if(mode==='standard'){clock='16:00';hours=20;}else if(mode==='early'){clock='07:00';hours=10;}else if(mode==='full'||mode==='short'){clock=String(body.start_time||'');hours=mode==='full'?24:Number(body.hours);if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)||!Number.isInteger(hours)||hours<2||(mode==='short'&&hours>7))throw Error('Jam atau durasi tidak valid');}else throw Error('Paket jam tidak valid');
 const weekend=[0,6].includes(new Date(date+'T00:00:00Z').getUTCDay());key=mode==='short'?'short'+hours:mode+(weekend?'_weekend':'_weekday');}
 const start=new Date(date+'T'+clock+':00+07:00');return {start:start.toISOString(),end:new Date(+start+hours*3600000).toISOString(),key,mode};
}
function packageAllowed(u,key){return u.package_enabled?.[key]!==false;}
function availablePackages(u){const r=u.time_rates||{};return ['standard','early','full',...Array.from({length:6},(_,i)=>'short'+(i+2))].filter(k=>packageAllowed(u,k)&&(k.startsWith('short')?Number(r[k])>0:Number(r[k+'_weekday'])>0||Number(r[k+'_weekend'])>0));}
app.get('/api/admin/time-rates',auth,permit('units'),asyncRoute(async(req,res)=>{res.json((await pool.query('SELECT id,name,location,room_group,time_rates,package_enabled FROM units ORDER BY id')).rows)}));
app.put('/api/admin/time-rates/:id',auth,permit('units'),asyncRoute(async(req,res)=>{const rates=req.body?.rates;const enabled=req.body?.enabled??{};if(typeof enabled!=='object'||Array.isArray(enabled)||Object.keys(enabled).some(k=>!/^((standard|early|full)|short[2-7]|daily|weekly|monthly)$/.test(k)||typeof enabled[k]!=='boolean'))return res.status(400).json({error:"Status paket tidak valid"});const keys=['standard_weekday','standard_weekend','early_weekday','early_weekend','full_weekday','full_weekend',...Array.from({length:6},(_,i)=>'short'+(i+2))];if(!rates||typeof rates!=='object'||Array.isArray(rates)||Object.keys(rates).some(k=>!keys.includes(k)||!Number.isSafeInteger(rates[k])||rates[k]<0||rates[k]>100000000))return res.status(400).json({error:'Tarif tidak valid'});const q=await pool.query(`UPDATE units SET time_rates=$1::jsonb,package_enabled=package_enabled||$3::jsonb WHERE id=$2 OR ($4::boolean AND EXISTS (SELECT 1 FROM units ref WHERE ref.id=$2 AND nullif(btrim(ref.room_group),'') IS NOT NULL AND lower(btrim(ref.room_group))=lower(btrim(units.room_group)) AND lower(btrim(ref.location))=lower(btrim(units.location)))) RETURNING id`,[JSON.stringify(rates),req.params.id,JSON.stringify(enabled),req.body?.apply_group===true]);res.status(q.rowCount?200:404).json({ok:!!q.rowCount});}));
function promoRules(b){
 const min=Number(b.min_total||0),max=b.max_discount==null||b.max_discount===''?null:Number(b.max_discount);
 const unit=String(b.target_unit||'').trim(),owner=String(b.target_owner||'').trim(),pack=String(b.target_package||''),day=String(b.target_day||'');
 if(!Number.isSafeInteger(min)||min<0||min>1000000000||(max!==null&&(!Number.isSafeInteger(max)||max<1||max>1000000000))||unit.length>80||owner.length>80||!['','daily','weekly','monthly','standard','early','full','short'].includes(pack)||!['','weekday','weekend'].includes(day))throw Error('Aturan promo tidak valid');
 return [min,max,unit,owner,pack,day];
}
function checkPromoRules(p,u,total,w,period){
 if(total<Number(p.min_total||0))throw Error('Minimal transaksi belum terpenuhi');
 if(p.target_unit&&String(u.id)!==p.target_unit)throw Error('Voucher tidak berlaku untuk unit ini');
 if(p.target_owner&&String(u.owner_id)!==p.target_owner)throw Error('Voucher tidak berlaku untuk owner ini');
 if(p.target_package&&p.target_package!==(w.mode||period))throw Error('Voucher tidak berlaku untuk paket ini');
 const day=new Date(Date.parse(w.start)+7*3600000).getUTCDay(),weekend=day===0||day===6;
 if(p.target_day&&(p.target_day==='weekend')!==weekend)throw Error('Voucher tidak berlaku pada hari check-in ini');
}
function voucherAmounts(total,promo,unit){
 const discount=Math.min(total,promo.max_discount==null?Infinity:Number(promo.max_discount),promo.kind==='percent'?Math.round(total*Number(promo.amount)/100):Number(promo.amount));
 if(!Number.isSafeInteger(discount)||discount<=0||discount>=total)throw Error('Diskon harus lebih kecil dari harga normal');
 let commission=null,net=null;
 if(unit.owner_id!=null){const bps=Number(unit.commission_bps);if(unit.commission_bps==null||!Number.isInteger(bps)||bps<0||bps>10000)throw Error('Komisi owner belum valid');const base=Number((BigInt(total)*BigInt(bps)+5000n)/10000n);const share=promo.funding==='shared'?bps/100:promo.funding==='owner'?0:promo.funding==='custom'?Number(promo.company_share):100;const company=Math.round(discount*share/100),owner=discount-company;if(company>base||owner>total-base)throw Error('Diskon melebihi pendapatan salah satu pihak');commission=base-company;net=total-base-owner;}
 return {normal:total,discount,total:total-discount,commission,net};
}
async function checkPromoApproval(db,promo,unit){
 if(unit.owner_id==null||promo.funding==='company'||(promo.funding==='custom'&&Number(promo.company_share)===100))return;
 const q=await db.query('SELECT 1 FROM aw_promo_owner_approval WHERE promo_id=$1 AND owner_id=$2',[promo.id,String(unit.owner_id)]);if(!q.rowCount)throw Error('Promo belum disetujui pemilik unit');
}
const createBooking=asyncRoute(async(req,res)=>{
 const {customer_name,phone,check_in,days}=req.body||{};
 let unit_id=req.body?.unit_id;
 const payment_method=String(req.body?.payment_method||'TRANSFER').toUpperCase();
 if(!customer_name||!phone||!unit_id||!['CASH','TRANSFER'].includes(payment_method)||!/^\d{4}-\d{2}-\d{2}$/.test(check_in||'')||!Number.isInteger(Number(days))||days<1||days>90) return res.status(400).json({error:'Data booking tidak valid'});
 let window;try{window=timeWindow(req.body);}catch(e){return res.status(400).json({error:e.message});}
 if(window.mode&&Date.parse(window.start)<Date.now())return res.status(400).json({error:"Jam check-in sudah lewat"});
 await expireTransferHolds();
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const period=req.body?.rental_period||'daily';const span={daily:1,weekly:7,monthly:30}[period];
  if(!span||Number(days)%span!==0){await client.query('ROLLBACK');return res.status(400).json({error:'Durasi tidak sesuai'});}
  const auto=req.body?.allocation==='auto';
  const ref=(await client.query('SELECT * FROM units WHERE id=$1 AND active=true',[unit_id])).rows[0];
  if(!ref){await client.query('ROLLBACK');return res.sendStatus(404);}
  const rate=x=>window.key?Number(x.time_rates?.[window.key]):Number(x['price_'+period])*Number(days)/span;
  const allowed=x=>Number(x['price_'+period])>0&&packageAllowed(x,window.key?(window.mode==='short'?window.key:window.mode):period)&&Number.isSafeInteger(rate(x))&&rate(x)>0;
  if(!allowed(ref)){await client.query('ROLLBACK');return res.status(400).json({error:'Paket tidak aktif'});}
  const candidates=auto&&ref.room_group?.trim()?await client.query(`SELECT * FROM units WHERE active AND lower(btrim(location))=lower(btrim($1)) AND lower(btrim(room_group))=lower(btrim($2)) ORDER BY id FOR UPDATE`,[ref.location,ref.room_group]):await client.query('SELECT * FROM units WHERE id=$1 AND active=true FOR UPDATE',[unit_id]);
  let selected=null;
  for(const candidate of candidates.rows){
   if(candidate.operational_state!=='READY'||!allowed(candidate)||rate(candidate)!==rate(ref))continue;
  const conflict=await client.query(`SELECT id FROM bookings
    WHERE unit_id=$1
      AND status NOT IN ('DITOLAK','DIBATALKAN')
      AND actual_check_out IS NULL
      AND ((COALESCE(scheduled_start,check_in::timestamp AT TIME ZONE 'Asia/Jakarta') < $3::timestamptz AND COALESCE(scheduled_end,(check_in+days)::timestamp AT TIME ZONE 'Asia/Jakarta') > $2::timestamptz) OR (actual_check_in IS NOT NULL AND actual_check_out IS NULL AND $2::timestamptz <= now()))
    LIMIT 1`,[candidate.id,window.start,window.end]);
   if(!conflict.rowCount){selected=candidate;break;}
  }
  if(!selected){await client.query('ROLLBACK');return res.status(409).json({error:'Tidak ada kamar tersedia dengan paket dan tarif yang sama'});}
  unit_id=selected.id;const u={rows:[selected]};let total=rate(selected);let promo=null,amounts=null;
  const code=String(req.body?.voucher_code||'').trim().toUpperCase();
  if(code){try{
   if(!/^[A-Z0-9_-]{3,32}$/.test(code))throw Error('Kode voucher tidak valid');
   promo=(await client.query('SELECT * FROM aw_promo_drafts WHERE code=$1 AND enabled AND NOT archived AND starts_at<=now() AND ends_at>now() FOR UPDATE',[code])).rows[0];
   if(!promo)throw Error('Voucher tidak aktif');
   const used=Number((await client.query('SELECT count(*) AS n FROM bookings WHERE promo_id=$1 AND promo_cycle IS NOT DISTINCT FROM $2 AND NOT (status IN (\'DITOLAK\',\'DIBATALKAN\') AND payment_verified_at IS NULL AND actual_check_in IS NULL AND actual_check_out IS NULL)',[promo.id,promo.cycle_started_at])).rows[0].n);
   if(used>=promo.quota)throw Error('Kuota voucher habis');
   checkPromoRules(promo,selected,total,window,period);await checkPromoApproval(client,promo,selected);amounts=voucherAmounts(total,promo,selected);
   if(req.body.expected_total!==amounts.total)throw Error('Harga berubah. Cek voucher kembali.');
   total=amounts.total;
  }catch(e){await client.query('ROLLBACK');return res.status(400).json({error:e.message});}}
  const id='AW66-'+crypto.randomBytes(4).toString('hex').toUpperCase();
  const initialStatus=payment_method==='CASH'?'MENUNGGU_PEMBAYARAN':'MENUNGGU_TRANSFER';
  const b=await client.query(`INSERT INTO bookings(id,customer_name,phone,unit_id,check_in,days,total,payment_method,status,commission_bps_snapshot,owner_id_snapshot,customer_account_id,rental_period,transfer_hold_until,scheduled_start,scheduled_end,time_package,promo_id,promo_code_snapshot,normal_total,promo_discount,promo_commission,promo_owner_net,promo_cycle) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,CASE WHEN $8='TRANSFER' THEN now()+interval '30 minutes' END,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING id,total,normal_total,promo_discount,status,payment_method,rental_period,transfer_hold_until,scheduled_start,scheduled_end,time_package`,[id,customer_name,phone,unit_id,check_in,days,total,payment_method,initialStatus,u.rows[0].commission_bps,u.rows[0].owner_id,req.customer.id,period,window.start,window.end,window.mode||null,promo?.id??null,promo?.code??null,amounts?.normal??null,amounts?.discount??null,amounts?.commission??null,amounts?.net??null,promo?.cycle_started_at??null]);
  await client.query('COMMIT');res.status(201).json({...b.rows[0],unit_id,unit_name:selected.name,payment_instruction:payment_method==='CASH'?'Pembayaran tunai dicatat oleh Admin dan baru sah setelah diverifikasi.':'Silakan hubungi admin resmi untuk memperoleh instruksi transfer. Pembayaran dinyatakan sah setelah diverifikasi.'});
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
});
// C1.2A: read-only voucher simulation, no redemption or financial mutation.
app.post('/api/customer/promo-preview',customerAuth,asyncRoute(async(req,res)=>{
 const b=req.body||{};let w;try{w=timeWindow(b)}catch(e){return res.status(400).json({error:e.message})}
 const period=b.rental_period||'daily',span={daily:1,weekly:7,monthly:30}[period];
 if(!span||Number(b.days)%span!==0)return res.status(400).json({error:'Durasi tidak sesuai'});
 const u=(await pool.query('SELECT * FROM units WHERE id=$1 AND active=true',[b.unit_id])).rows[0];
 if(!u)return res.status(404).json({error:'Unit tidak ditemukan'});
 const total=w.key?Number(u.time_rates?.[w.key]):Number(u['price_'+period])*Number(b.days)/span;
 if(!(Number(u['price_'+period])>0)||!packageAllowed(u,w.key?(w.mode==='short'?w.key:w.mode):period)||!Number.isSafeInteger(total)||total<=0)return res.status(400).json({error:'Paket tidak aktif'});
 const code=String(b.code||'').trim().toUpperCase();
 if(!/^[A-Z0-9_-]{3,32}$/.test(code))return res.status(400).json({error:'Kode voucher tidak valid'});
 const promo=(await pool.query('SELECT * FROM aw_promo_drafts WHERE code=$1 AND enabled AND NOT archived AND starts_at<=now() AND ends_at>now() AND quota>0',[code])).rows[0];
 if(!promo)return res.status(400).json({error:'Voucher tidak aktif, tidak ditemukan, atau di luar masa berlaku'});
 const used=Number((await pool.query('SELECT count(*) AS n FROM bookings WHERE promo_id=$1 AND promo_cycle IS NOT DISTINCT FROM $2 AND NOT (status IN (\'DITOLAK\',\'DIBATALKAN\') AND payment_verified_at IS NULL AND actual_check_in IS NULL AND actual_check_out IS NULL)',[promo.id,promo.cycle_started_at])).rows[0].n);
 if(used>=promo.quota)return res.status(400).json({error:'Kuota voucher habis'});
 try{checkPromoRules(promo,u,total,w,period);await checkPromoApproval(pool,promo,u);const a=voucherAmounts(total,promo,u);res.json({title:promo.title,normal:a.normal,discount:a.discount,total:a.total,preview:true});}catch(e){res.status(400).json({error:e.message});}
}));
app.post('/api/bookings',customerAuth,createBooking);
app.post('/api/admin/bookings/manual',auth,permit('bookings'),asyncRoute(async(req,res,next)=>{const email=String(req.body?.customer_email||'').trim().toLowerCase();const q=await pool.query('SELECT id FROM customer_accounts WHERE email=$1 AND email_verified_at IS NOT NULL',[email]);if(!q.rowCount)return res.status(404).json({error:'Akun customer terverifikasi tidak ditemukan'});req.customer={id:q.rows[0].id};req.body.allocation='manual';return createBooking(req,res,next);}));
app.post('/api/bookings/:id/proof',customerAuth,upload.single('proof'),asyncRoute(async(req,res)=>{
 if(!req.file)return res.status(400).json({error:'Lampirkan JPG, PNG, WEBP, atau PDF maksimal 5 MB'});
 const detected=detectProofType(req.file.buffer);
 if(!detected || detected.mime!==req.file.mimetype) return res.status(400).json({error:'Isi file tidak sesuai dengan format JPG, PNG, WEBP, atau PDF'});
 if(!/^AW66-[A-F0-9]{8}$/.test(String(req.params.id))) return res.status(400).json({error:'Kode booking tidak valid'});
 const phone=String(req.body?.phone||'').replace(/[^0-9]/g,'');
 if(phone.length<8||phone.length>16)return res.status(400).json({error:'Masukkan nomor telepon yang digunakan saat booking'});
 const booking=await pool.query("SELECT id,proof_file FROM bookings WHERE id=$1 AND regexp_replace(phone,'[^0-9]','','g')=$2 AND payment_method='TRANSFER' AND status IN ('MENUNGGU_TRANSFER','MENUNGGU_VERIFIKASI') AND customer_account_id=$3 AND (status='MENUNGGU_VERIFIKASI' OR transfer_hold_until IS NULL OR transfer_hold_until>now())",[req.params.id,phone,req.customer.id]);
 if(!booking.rowCount)return res.status(404).json({error:'Booking transfer tidak ditemukan, nomor telepon tidak cocok, atau status tidak mengizinkan upload'});
 const filename=crypto.randomUUID()+detected.ext;
 const destination=path.join(uploadDir,filename);
 await fs.promises.writeFile(destination,req.file.buffer,{flag:'wx',mode:0o640});
 try {
  const q=await pool.query("UPDATE bookings SET proof_file=$1,status='MENUNGGU_VERIFIKASI' WHERE id=$2 AND regexp_replace(phone,'[^0-9]','','g')=$3 AND payment_method='TRANSFER' AND status IN ('MENUNGGU_TRANSFER','MENUNGGU_VERIFIKASI') AND customer_account_id=$4 AND (status='MENUNGGU_VERIFIKASI' OR transfer_hold_until IS NULL OR transfer_hold_until>now()) RETURNING id,status",[filename,req.params.id,phone,req.customer.id]);
  if(!q.rowCount){await fs.promises.unlink(destination);return res.status(409).json({error:'Status booking berubah. Muat ulang status booking dan coba lagi.'});}
  const old=booking.rows[0].proof_file;
  if(old && old!==filename && path.basename(old)===old) await fs.promises.unlink(path.join(uploadDir,old)).catch(()=>{});
  res.json(q.rows[0]);
 } catch(e) { await fs.promises.unlink(destination).catch(()=>{}); throw e; }
}));
// Read-only calendar; owner scope follows existing ownership snapshots.
async function calendarData(res,ownerId=null){
 const scoped=ownerId!==null;
 const args=scoped?[ownerId]:[];
 const bookings=(await pool.query(`SELECT b.id,b.unit_id,u.name AS unit_name,b.check_in,b.days,b.scheduled_start,b.scheduled_end,b.status,b.actual_check_in,b.actual_check_out FROM bookings b JOIN units u ON u.id=b.unit_id ${scoped?'WHERE b.owner_id_snapshot=$1':''} ORDER BY b.check_in`,args)).rows;
 const units=(await pool.query(`SELECT id,name,location,room_group,active,operational_state FROM units ${scoped?'WHERE owner_id=$1':''} ORDER BY id`,args)).rows;
 // Former owner bookings remain visible without exposing current room operational data.
 if(scoped){const ids=new Set(units.map(u=>String(u.id)));for(const b of bookings)if(!ids.has(String(b.unit_id))){units.push({id:b.unit_id,name:b.unit_name,active:false,operational_state:'RIWAYAT'});ids.add(String(b.unit_id));}}
 res.set('Cache-Control','no-store');res.json({units,bookings});
}
app.get('/api/admin/calendar',auth,permit('bookings'),asyncRoute(async(req,res)=>calendarData(res)));
app.get('/api/owner/calendar',ownerAuth,asyncRoute(async(req,res)=>calendarData(res,req.owner.id)));
app.get('/api/admin/bookings',auth,permit('bookings'),asyncRoute(async(_req,res)=>{
 const q=await pool.query(`SELECT b.id,b.customer_name,b.phone,b.check_in,b.days,b.scheduled_start,b.scheduled_end,b.time_package,b.total,b.status,b.payment_method,b.payment_verified_at,b.proof_file,u.id AS unit_id,u.name AS unit_name FROM bookings b JOIN units u ON u.id=b.unit_id ORDER BY b.created_at DESC`);
 res.json(q.rows);
}));
// Bukti pembayaran hanya dapat dibaca oleh Admin terautentikasi; file tidak diekspos sebagai folder publik.
app.get('/api/admin/bookings/:id/proof',auth,permit('bookings'),asyncRoute(async(req,res)=>{
 const q=await pool.query('SELECT proof_file FROM bookings WHERE id=$1',[req.params.id]);
 if(!q.rowCount||!q.rows[0].proof_file)return res.status(404).json({error:'Bukti pembayaran belum tersedia'});
 const filename=String(q.rows[0].proof_file);
 if(path.basename(filename)!==filename)return res.status(400).json({error:'Referensi berkas tidak valid'});
 const filePath=path.resolve(uploadDir,filename);
 const basePath=path.resolve(uploadDir)+path.sep;
 if(!filePath.startsWith(basePath))return res.status(400).json({error:'Lokasi berkas tidak valid'});
 let buffer;
 try{buffer=await fs.promises.readFile(filePath)}catch(e){if(e.code==='ENOENT')return res.status(404).json({error:'File bukti tidak ditemukan di penyimpanan'});throw e;}
 const ext=path.extname(filename).toLowerCase();
 const mime={'.jpg':'image/jpeg','.png':'image/png','.webp':'image/webp','.pdf':'application/pdf'}[ext];
 if(!mime)return res.status(415).json({error:'Format bukti tidak didukung'});
 res.setHeader('Content-Type',mime);
 res.setHeader('Content-Length',buffer.length);
 res.setHeader('Content-Disposition','inline; filename="bukti-pembayaran'+ext+'"');
 res.setHeader('Cache-Control','private, no-store');
 res.setHeader('X-Content-Type-Options','nosniff');
 res.send(buffer);
}));
app.patch('/api/admin/bookings/:id/status',auth,permit('bookings'),asyncRoute(async(req,res)=>{
 const allowed=['PEMBAYARAN_DIVERIFIKASI','DITOLAK','DIBATALKAN'];
 if(!allowed.includes(req.body?.status))return res.status(400).json({error:'Status tidak valid'});
 const reason=String(req.body?.reason||'').trim().slice(0,300);
 const c=await pool.connect();try{await c.query('BEGIN');
 const q=await c.query(`UPDATE bookings b SET status=$1, payment_verified_at=CASE WHEN $1='PEMBAYARAN_DIVERIFIKASI' THEN now() ELSE payment_verified_at END, payment_verified_by=CASE WHEN $1='PEMBAYARAN_DIVERIFIKASI' THEN $2 ELSE payment_verified_by END WHERE id=$3 AND actual_check_in IS NULL AND actual_check_out IS NULL AND payment_verified_at IS NULL AND status IN ('MENUNGGU_TRANSFER','MENUNGGU_VERIFIKASI','MENUNGGU_PEMBAYARAN') AND ($1<>'DIBATALKAN' OR ($4<>'' AND COALESCE(proof_file,'')='' AND status<>'MENUNGGU_VERIFIKASI')) AND ($1<>'PEMBAYARAN_DIVERIFIKASI' OR status<>'MENUNGGU_TRANSFER' OR transfer_hold_until IS NULL OR transfer_hold_until>now()) AND NOT EXISTS(SELECT 1 FROM finance_entries f WHERE f.booking_id=b.id) RETURNING id,status`,[req.body.status,req.admin.email,req.params.id,reason]);
 if(!q.rowCount){await c.query('ROLLBACK');return res.status(409).json({error:'Status tidak mengizinkan tindakan ini. Periksa pembayaran dan bukti transfer.'});}
 await c.query('INSERT INTO audit_logs(admin_email,action,booking_id) VALUES($1,$2,$3)',[req.admin.email,'OPS:'+req.body.status+(reason?' '+reason:''),req.params.id]);await c.query('COMMIT');res.json(q.rows[0]);
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));
app.get('/api/admin/summary',auth,permit('reports'),asyncRoute(async(_req,res)=>{
 const q=await pool.query(`SELECT COUNT(*)::int AS bookings,COALESCE(SUM(total) FILTER(WHERE status='PEMBAYARAN_DIVERIFIKASI'),0)::bigint AS verified_revenue FROM bookings`);
 res.json(q.rows[0]);
}));

// Admin: owner account management. Owner accounts are created by an admin only.
app.get('/api/admin/owners',auth,superOnly,asyncRoute(async(_req,res)=>{
 const q=await pool.query(`SELECT o.id,o.full_name,o.email,o.phone,o.active,o.created_at,COUNT(u.id)::int AS unit_count FROM owner_accounts o LEFT JOIN units u ON u.owner_id=o.id GROUP BY o.id ORDER BY o.created_at DESC`);res.json(q.rows);
}));
app.post('/api/admin/owners',auth,superOnly,asyncRoute(async(req,res)=>{
 const {full_name,email,phone,password}=req.body||{};
 const normalizedEmail=String(email||'').trim().toLowerCase();
 if(!String(full_name||'').trim()||!/^\S+@\S+\.\S+$/.test(normalizedEmail)||!/^\+?[0-9]{8,16}$/.test(String(phone||'').replace(/[\s-]/g,''))||String(password||'').length<10)return res.status(400).json({error:'Nama, email, nomor telepon, dan kata sandi minimal 10 karakter wajib valid'});
 const hash=await bcrypt.hash(password,12);
 try{const q=await pool.query('INSERT INTO owner_accounts(full_name,email,phone,password_hash) VALUES($1,$2,$3,$4) RETURNING id,full_name,email,phone,active,created_at',[String(full_name).trim(),normalizedEmail,String(phone).replace(/[\s-]/g,''),hash]);res.status(201).json(q.rows[0]);}
 catch(e){if(e.code==='23505')return res.status(409).json({error:'Email pemilik sudah terdaftar'});throw e;}
}));
app.patch('/api/admin/owners/:id',auth,superOnly,asyncRoute(async(req,res)=>{
 const {active}=req.body||{};if(typeof active!=='boolean')return res.status(400).json({error:'Status aktif harus true atau false'});
 const q=await pool.query('UPDATE owner_accounts SET active=$1,updated_at=now() WHERE id=$2 RETURNING id,full_name,email,phone,active',[active,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'Pemilik tidak ditemukan'});res.json(q.rows[0]);
}));
app.get('/api/admin/unit-applications',auth,superOnly,asyncRoute(async(req,res)=>{
 const q=await pool.query("SELECT id,approved_owner_id,property_name,property_location,unit_count FROM owner_applications WHERE status='APPROVED' AND approved_owner_id IS NOT NULL AND unit_count>0 ORDER BY id");res.json(q.rows);
}));
app.get('/api/admin/dashboard-summary',auth,permit('reports'),asyncRoute(async(req,res)=>{
 const q=await pool.query("SELECT (SELECT count(*) FROM units) AS units,(SELECT count(*) FROM units WHERE active) AS active_units,(SELECT count(*) FROM owner_accounts) AS owners,(SELECT count(*) FROM owner_applications WHERE status='PENDING') AS pending,(SELECT count(*) FROM bookings) AS bookings,(SELECT count(*) FROM bookings WHERE (created_at AT TIME ZONE 'Asia/Jakarta')::date=(now() AT TIME ZONE 'Asia/Jakarta')::date) AS daily_bookings,(SELECT count(*) FROM bookings WHERE (actual_check_in AT TIME ZONE 'Asia/Jakarta')::date=(now() AT TIME ZONE 'Asia/Jakarta')::date) AS daily_in,(SELECT count(*) FROM bookings WHERE (actual_check_out AT TIME ZONE 'Asia/Jakarta')::date=(now() AT TIME ZONE 'Asia/Jakarta')::date) AS daily_out");res.json(q.rows[0]);
}));
app.patch('/api/admin/units/:id/owner',auth,superOnly,asyncRoute(async(req,res)=>{
 const ownerId=req.body?.owner_id, appId=req.body?.application_id??null;
 if(ownerId!==null&&(!Number.isSafeInteger(Number(ownerId))||Number(ownerId)<=0))return res.status(400).json({error:'ID pemilik tidak valid'});
 if(appId!==null&&(!ownerId||!Number.isSafeInteger(Number(appId))||Number(appId)<=0))return res.status(400).json({error:'Pengajuan tidak valid'});
 const c=await pool.connect();try{await c.query('BEGIN');
 const u=await c.query('SELECT id,owner_id,application_id FROM units WHERE id=$1 FOR UPDATE',[req.params.id]);if(!u.rowCount){await c.query('ROLLBACK');return res.sendStatus(404);}
 if(ownerId!==null){const o=await c.query('SELECT id FROM owner_accounts WHERE id=$1 AND active=true',[ownerId]);if(!o.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Pemilik aktif tidak ditemukan'});}}
 const selected=req.body.application_id===undefined&&String(u.rows[0].owner_id)===String(ownerId)?u.rows[0].application_id:appId;
 if(selected!==null){const a=await c.query("SELECT unit_count FROM owner_applications WHERE id=$1 AND approved_owner_id=$2 AND status='APPROVED' FOR UPDATE",[selected,ownerId]);if(!a.rowCount){await c.query('ROLLBACK');return res.status(400).json({error:'Pengajuan bukan milik akun ini'});}const n=await c.query('SELECT count(*)::int AS n FROM units WHERE application_id=$1 AND id<>$2',[selected,req.params.id]);if(n.rows[0].n>=a.rows[0].unit_count){await c.query('ROLLBACK');return res.status(409).json({error:'Jumlah unit pengajuan sudah terpenuhi'});}}
 const q=await c.query('UPDATE units SET owner_id=$1,application_id=$2 WHERE id=$3 RETURNING id,name,owner_id,application_id',[ownerId,selected,req.params.id]);
 await c.query('INSERT INTO audit_logs(admin_email,action) VALUES($1,$2)',[req.admin.email,'UNIT_ASSIGN '+req.params.id+' APPLICATION '+(selected??'NONE')]);await c.query('COMMIT');res.json(q.rows[0]);
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));
// Owner portal: only units and bookings assigned to the authenticated owner.
app.get('/api/owner/profile',ownerAuth,asyncRoute(async(req,res)=>{
 const q=await pool.query('SELECT id,full_name,email,phone FROM owner_accounts WHERE id=$1 AND active=true',[req.owner.id]);if(!q.rowCount)return res.status(401).json({error:'Akun pemilik tidak aktif'});const applications=await pool.query("SELECT a.id,a.property_name,a.property_location,a.unit_count,(SELECT count(*)::int FROM units u WHERE u.application_id=a.id AND u.owner_id=a.approved_owner_id) AS registered_count,(SELECT count(*)::int FROM units u WHERE u.application_id=a.id AND u.owner_id=a.approved_owner_id AND u.active) AS active_count FROM owner_applications a WHERE a.approved_owner_id=$1 AND a.status='APPROVED' ORDER BY a.id",[req.owner.id]);res.json({...q.rows[0],applications:applications.rows});
}));
app.get('/api/owner/units',ownerAuth,asyncRoute(async(req,res)=>{
 const q=await pool.query('SELECT id,name,location,description,price_daily,price_weekly,price_monthly,active FROM units WHERE owner_id=$1 ORDER BY id',[req.owner.id]);return roomAvailability(req,res,q.rows);
}));
app.get('/api/owner/bookings',ownerAuth,asyncRoute(async(req,res)=>{
 const q=await pool.query(`SELECT b.id,b.customer_name,b.check_in,b.days,b.scheduled_start,b.scheduled_end,b.time_package,b.total,b.status,u.id AS unit_id,u.name AS unit_name FROM bookings b JOIN units u ON u.id=b.unit_id WHERE b.owner_id_snapshot=$1 ORDER BY b.created_at DESC`,[req.owner.id]);res.json(q.rows);
}));
app.patch('/api/admin/units/:id/commission',auth,superOnly,asyncRoute(async(req,res)=>{
 const bps=req.body?.commission_bps;
 if(!Number.isInteger(bps)||bps<0||bps>10000)return res.status(400).json({error:'Komisi harus 0–100%'});
 const q=await pool.query('UPDATE units SET commission_bps=$1 WHERE id=$2 RETURNING id,commission_bps',[bps,req.params.id]);
 if(!q.rowCount)return res.status(404).json({error:'Unit tidak ditemukan'});res.json(q.rows[0]);
}));
app.get('/api/owner/finance',ownerAuth,asyncRoute(async(req,res)=>{
 const from=String(req.query.from||''),to=String(req.query.to||'');
 const valid=d=>!d||(/^\d{4}-\d{2}-\d{2}$/.test(d)&&!isNaN(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d);
 if(!valid(from)||!valid(to)||(from&&to&&from>to))return res.status(400).json({error:'Periode tidak valid'});
 const q=await pool.query(`SELECT b.id,u.name AS unit_name,b.payment_method,b.payment_verified_at,b.total::text AS gross,b.commission_bps_snapshot AS commission_bps,CASE WHEN b.commission_bps_snapshot IS NOT NULL THEN COALESCE(b.promo_commission,round(b.total::numeric*b.commission_bps_snapshot/10000))::text END AS commission,CASE WHEN b.commission_bps_snapshot IS NOT NULL THEN COALESCE(b.promo_owner_net,b.total-round(b.total::numeric*b.commission_bps_snapshot/10000))::text END AS net FROM bookings b JOIN units u ON u.id=b.unit_id WHERE b.owner_id_snapshot=$1 AND b.status='PEMBAYARAN_DIVERIFIKASI' AND (NULLIF($2,'')::date IS NULL OR (b.payment_verified_at AT TIME ZONE 'Asia/Jakarta')::date>=NULLIF($2,'')::date) AND (NULLIF($3,'')::date IS NULL OR (b.payment_verified_at AT TIME ZONE 'Asia/Jakarta')::date<=NULLIF($3,'')::date) ORDER BY b.payment_verified_at DESC`,[req.owner.id,from,to]);
 res.json(q.rows);
}));
// Admin finance ledger: manual cashbook + verified bookings, with duplicate protection.
app.get('/api/admin/finance',auth,permit('finance'),asyncRoute(async(req,res)=>{
 const from=String(req.query.from||'');const to=String(req.query.to||'');
 if((from&&!/^\d{4}-\d{2}-\d{2}$/.test(from))||(to&&!/^\d{4}-\d{2}-\d{2}$/.test(to))||(from&&to&&from>to))return res.status(400).json({error:'Rentang tanggal tidak valid'});
 const q=await pool.query(`
  SELECT * FROM (
   SELECT f.id::text AS id,f.entry_date,f.entry_type,f.category,f.description,f.amount,f.payment_method,f.booking_id,f.unit_id,f.created_by,u.name AS unit_name,'MANUAL' AS source
   FROM finance_entries f LEFT JOIN units u ON u.id=f.unit_id
   WHERE ($1='' OR f.entry_date >= $1::date) AND ($2='' OR f.entry_date <= $2::date)
   UNION ALL
   SELECT ('BOOKING-'||b.id)::text AS id,COALESCE(b.payment_verified_at::date,b.created_at::date) AS entry_date,'INCOME'::text AS entry_type,'Sewa booking'::text AS category,('Pembayaran booking '||b.id||' • '||b.customer_name)::text AS description,b.total AS amount,b.payment_method,b.id AS booking_id,b.unit_id,b.payment_verified_by AS created_by,u.name AS unit_name,'BOOKING' AS source
   FROM bookings b JOIN units u ON u.id=b.unit_id
   WHERE b.status='PEMBAYARAN_DIVERIFIKASI'
    AND ($1='' OR COALESCE(b.payment_verified_at::date,b.created_at::date) >= $1::date)
    AND ($2='' OR COALESCE(b.payment_verified_at::date,b.created_at::date) <= $2::date)
    AND NOT EXISTS (SELECT 1 FROM finance_entries f WHERE f.booking_id=b.id)
  ) ledger ORDER BY entry_date DESC,id DESC`,[from,to]);
 const totals=await pool.query(`SELECT
  COALESCE(SUM(amount) FILTER(WHERE entry_type='INCOME'),0)::bigint AS income,
  COALESCE(SUM(amount) FILTER(WHERE entry_type='EXPENSE'),0)::bigint AS expense,
  COALESCE(SUM(amount) FILTER(WHERE entry_type='INCOME' AND payment_method='CASH'),0)::bigint AS cash_income,
  COALESCE(SUM(amount) FILTER(WHERE entry_type='INCOME' AND payment_method='TRANSFER'),0)::bigint AS transfer_income,
  COALESCE(SUM(amount) FILTER(WHERE entry_type='EXPENSE' AND payment_method='CASH'),0)::bigint AS cash_expense,
  COALESCE(SUM(amount) FILTER(WHERE entry_type='EXPENSE' AND payment_method='TRANSFER'),0)::bigint AS transfer_expense,
  (COALESCE(SUM(amount) FILTER(WHERE entry_type='INCOME'),0)-COALESCE(SUM(amount) FILTER(WHERE entry_type='EXPENSE'),0))::bigint AS balance
 FROM (
  SELECT f.entry_type,f.amount,f.payment_method FROM finance_entries f WHERE ($1='' OR f.entry_date >= $1::date) AND ($2='' OR f.entry_date <= $2::date)
  UNION ALL
  SELECT 'INCOME',b.total,b.payment_method FROM bookings b WHERE b.status='PEMBAYARAN_DIVERIFIKASI'
   AND ($1='' OR COALESCE(b.payment_verified_at::date,b.created_at::date) >= $1::date)
   AND ($2='' OR COALESCE(b.payment_verified_at::date,b.created_at::date) <= $2::date)
   AND NOT EXISTS (SELECT 1 FROM finance_entries f WHERE f.booking_id=b.id)
 ) x`,[from,to]);
 res.json({entries:q.rows,totals:totals.rows[0]});
}));
app.post('/api/admin/finance',auth,permit('finance'),asyncRoute(async(req,res)=>{
 const {entry_date,entry_type,category,description,amount,booking_id=null,unit_id=null}=req.body||{};
 const payment_method=String(req.body?.payment_method||'CASH').toUpperCase();
 if(!['INCOME','EXPENSE'].includes(entry_type)||!['CASH','TRANSFER'].includes(payment_method)||!String(category||'').trim()||!String(description||'').trim()||!Number.isSafeInteger(Number(amount))||Number(amount)<=0||(entry_date&&!/^\d{4}-\d{2}-\d{2}$/.test(entry_date)))return res.status(400).json({error:'Data transaksi tidak valid'});
 const q=await pool.query(`INSERT INTO finance_entries(entry_date,entry_type,category,description,amount,payment_method,booking_id,unit_id,created_by) VALUES(COALESCE($1::date,CURRENT_DATE),$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,[entry_date||null,entry_type,String(category).trim(),String(description).trim(),amount,payment_method,booking_id,unit_id,req.admin.email]);res.status(201).json(q.rows[0]);
}));
app.get('/api/admin/finance/summary',auth,permit('finance'),asyncRoute(async(req,res)=>{
 const from=String(req.query.from||'');const to=String(req.query.to||'');
 const q=await pool.query(`SELECT COALESCE(SUM(amount) FILTER(WHERE entry_type='INCOME'),0)::bigint AS income,COALESCE(SUM(amount) FILTER(WHERE entry_type='EXPENSE'),0)::bigint AS expense,(COALESCE(SUM(amount) FILTER(WHERE entry_type='INCOME'),0)-COALESCE(SUM(amount) FILTER(WHERE entry_type='EXPENSE'),0))::bigint AS balance FROM (SELECT entry_type,amount FROM finance_entries WHERE (NULLIF($1,'') IS NULL OR entry_date >= NULLIF($1,'')::date) AND (NULLIF($2,'') IS NULL OR entry_date <= NULLIF($2,'')::date) UNION ALL SELECT 'INCOME',b.total FROM bookings b WHERE b.status='PEMBAYARAN_DIVERIFIKASI' AND (NULLIF($1,'') IS NULL OR COALESCE(b.payment_verified_at::date,b.created_at::date)>=NULLIF($1,'')::date) AND (NULLIF($2,'') IS NULL OR COALESCE(b.payment_verified_at::date,b.created_at::date)<=NULLIF($2,'')::date) AND NOT EXISTS(SELECT 1 FROM finance_entries f WHERE f.booking_id=b.id)) ledger`,[from,to]);res.json(q.rows[0]);
}));
app.get('/api/payment-accounts',customerAuth,asyncRoute(async(_req,res)=>{
 res.set('Cache-Control','no-store'); res.json((await pool.query('SELECT id,bank,account_number,account_name FROM payment_accounts WHERE active ORDER BY id')).rows);
}));
app.get('/api/admin/payment-accounts',auth,superOnly,asyncRoute(async(_req,res)=>res.json((await pool.query('SELECT * FROM payment_accounts ORDER BY id')).rows)));
function accountInput(body){const bank=String(body?.bank||'').trim(),number=String(body?.account_number||'').trim(),name=String(body?.account_name||'').trim();return bank.length>0&&bank.length<=80&&/^[0-9]{5,30}$/.test(number)&&name.length>0&&name.length<=120&&typeof body.active==='boolean'?[bank,number,name,body.active]:null;}
app.post('/api/admin/payment-accounts',auth,superOnly,asyncRoute(async(req,res)=>{const v=accountInput(req.body);if(!v)return res.status(400).json({error:'Data rekening tidak valid'});res.status(201).json((await pool.query('INSERT INTO payment_accounts(bank,account_number,account_name,active) VALUES($1,$2,$3,$4) RETURNING *',v)).rows[0]);}));
app.patch('/api/admin/payment-accounts/:id',auth,superOnly,asyncRoute(async(req,res)=>{const v=accountInput(req.body);if(!v||!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Data rekening tidak valid'});const q=await pool.query('UPDATE payment_accounts SET bank=$1,account_number=$2,account_name=$3,active=$4 WHERE id=$5 RETURNING *',[...v,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'Rekening tidak ditemukan'});res.json(q.rows[0]);}));
app.get('/api/admin/commission-report',auth,permit('reports'),asyncRoute(async(req,res)=>{const from=String(req.query.from||''),to=String(req.query.to||'');if([from,to].some(x=>x&&!/^\d{4}-\d{2}-\d{2}$/.test(x)))return res.status(400).json({error:'Tanggal tidak valid'});res.json((await pool.query(`SELECT b.id,u.name AS unit_name,b.payment_method,b.total::text AS gross,b.owner_id_snapshot,CASE WHEN b.owner_id_snapshot IS NOT NULL THEN COALESCE(b.promo_commission,round(b.total::numeric*b.commission_bps_snapshot/10000))::text END AS commission,CASE WHEN b.owner_id_snapshot IS NOT NULL THEN COALESCE(b.promo_owner_net,b.total-round(b.total::numeric*b.commission_bps_snapshot/10000))::text END AS net FROM bookings b JOIN units u ON u.id=b.unit_id WHERE b.status='PEMBAYARAN_DIVERIFIKASI' AND (NULLIF($1,'')::date IS NULL OR b.payment_verified_at::date>=NULLIF($1,'')::date) AND (NULLIF($2,'')::date IS NULL OR b.payment_verified_at::date<=NULLIF($2,'')::date) ORDER BY b.payment_verified_at DESC`,[from,to])).rows);}));


app.get('/api/admin/operations',auth,permit('operations'),asyncRoute(async(_req,res)=>{
 const today=new Date(Date.now()+7*3600000).toISOString().slice(0,10);
 const units=await roomAvailabilityRows((await pool.query(`SELECT id,name,active,operational_state FROM units ORDER BY id`)).rows,today,1);
 const bookings=(await pool.query(`SELECT id,unit_id,check_in,days,scheduled_start,scheduled_end,time_package,status,payment_method,transfer_hold_until,actual_check_in,actual_check_out, CASE WHEN actual_check_out IS NOT NULL OR status IN ('DITOLAK','DIBATALKAN') THEN 'HISTORY' WHEN actual_check_in IS NOT NULL THEN 'OCCUPIED' WHEN COALESCE(scheduled_end,(check_in+days)::timestamp AT TIME ZONE 'Asia/Jakarta') <= now() THEN 'HISTORY' WHEN COALESCE(scheduled_start,check_in::timestamp AT TIME ZONE 'Asia/Jakarta') > now() THEN 'FUTURE' ELSE 'TODAY' END AS ops_period FROM bookings ORDER BY check_in`)).rows;
 const history=(await pool.query(`SELECT action,booking_id,created_at FROM audit_logs WHERE action LIKE 'OPS:%' ORDER BY id DESC LIMIT 100`)).rows;
 res.set('Cache-Control','no-store');res.json({units,bookings,history,today});
}));
app.post('/api/admin/operations/ready-all',auth,permit('operations'),asyncRoute(async(req,res)=>{
 const c=await pool.connect();try{await c.query('BEGIN');
 const candidates=(await c.query("SELECT id FROM units WHERE active AND operational_state='CLEANING' ORDER BY id FOR UPDATE")).rows;
 let count=0;for(const u of candidates){
 const occupied=await c.query('SELECT 1 FROM bookings WHERE unit_id=$1 AND actual_check_in IS NOT NULL AND actual_check_out IS NULL',[u.id]);
 if(occupied.rowCount)continue;
 await c.query("UPDATE units SET operational_state='READY' WHERE id=$1",[u.id]);
 await c.query('INSERT INTO audit_logs(admin_email,action,booking_id) VALUES($1,$2,NULL)',[req.admin.email,'OPS:READY:UNIT:'+u.id]);count++;
 }await c.query('COMMIT');res.json({ok:true,count});
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));
app.post('/api/admin/operations',auth,permit('operations'),asyncRoute(async(req,res)=>{
 const {unit_id,booking_id,action}=req.body||{};
 if(!/^\d+$/.test(String(unit_id))||!['CHECK_IN','CHECK_OUT','READY','CLEANING','MAINTENANCE'].includes(action))return res.status(400).json({error:'Data tidak valid'});
 const c=await pool.connect();try{await c.query('BEGIN');
 const u=(await c.query('SELECT * FROM units WHERE id=$1 FOR UPDATE',[unit_id])).rows[0];
 const fail=async(message)=>{await c.query('ROLLBACK');return res.status(409).json({error:message});};
 if(!u)return await fail('Unit tidak ditemukan');
 const occupied=(await c.query('SELECT id FROM bookings WHERE unit_id=$1 AND actual_check_in IS NOT NULL AND actual_check_out IS NULL',[unit_id])).rows;
 if(action==='CHECK_IN'||action==='CHECK_OUT'){
 const b=(await c.query(`SELECT *, (COALESCE(scheduled_start,check_in::timestamp AT TIME ZONE 'Asia/Jakarta') <= now() AND COALESCE(scheduled_end,(check_in+days)::timestamp AT TIME ZONE 'Asia/Jakarta') > now()) AS in_window FROM bookings WHERE id=$1 AND unit_id=$2 FOR UPDATE`,[booking_id,unit_id])).rows[0];
 if(!b||b.status!=='PEMBAYARAN_DIVERIFIKASI')return await fail('Booking belum terverifikasi');
 if(action==='CHECK_IN'){if(!u.active||u.operational_state!=='READY'||occupied.length||b.actual_check_in||b.actual_check_out||!b.in_window)return await fail('Unit atau tanggal belum siap untuk check-in');await c.query('UPDATE bookings SET actual_check_in=now() WHERE id=$1',[booking_id]);}
 else {if(!b.actual_check_in||b.actual_check_out)return await fail('Booking belum check-in atau sudah selesai');await c.query('UPDATE bookings SET actual_check_out=now() WHERE id=$1',[booking_id]);await c.query("UPDATE units SET operational_state='CLEANING' WHERE id=$1",[unit_id]);}
 }else{if(!u.active)return await fail('Unit nonaktif');if(occupied.length)return await fail('Unit masih terisi');await c.query('UPDATE units SET operational_state=$1 WHERE id=$2',[action,unit_id]);}
 await c.query('INSERT INTO audit_logs(admin_email,action,booking_id) VALUES($1,$2,$3)',[req.admin.email,'OPS:'+action+':UNIT:'+unit_id,booking_id||null]);await c.query('COMMIT');res.json({ok:true});
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));

app.get('/api/admin/final-reports',auth,permit('reports'),asyncRoute(async(req,res)=>{
 const {from='',to='',unit=''}=req.query; if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||from>to||!/^\d*$/.test(unit))return res.status(400).json({error:'Filter tidak valid'});
 const c=await pool.connect();try{await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const args=[from,to,unit];
 const entries=(await c.query(`SELECT f.entry_date::text, u.name AS unit_name,f.entry_type,f.payment_method,f.amount::text FROM finance_entries f LEFT JOIN units u ON u.id=f.unit_id WHERE f.entry_date BETWEEN $1::date AND $2::date AND ($3='' OR f.unit_id::text=$3) UNION ALL SELECT COALESCE((b.payment_verified_at AT TIME ZONE 'Asia/Jakarta')::date,(b.created_at AT TIME ZONE 'Asia/Jakarta')::date)::text,u.name,'INCOME',b.payment_method,b.total::text FROM bookings b JOIN units u ON u.id=b.unit_id WHERE b.status='PEMBAYARAN_DIVERIFIKASI' AND COALESCE((b.payment_verified_at AT TIME ZONE 'Asia/Jakarta')::date,(b.created_at AT TIME ZONE 'Asia/Jakarta')::date) BETWEEN $1::date AND $2::date AND ($3='' OR b.unit_id::text=$3) AND NOT EXISTS(SELECT 1 FROM finance_entries f WHERE f.booking_id=b.id) ORDER BY 1 DESC`,args)).rows;
 const rows=(await c.query(`SELECT owner_id_snapshot::text AS id,COALESCE(sum(COALESCE(promo_commission,round(total::numeric*commission_bps_snapshot/10000))),0)::text AS commission,COALESCE(sum(COALESCE(promo_owner_net,total-round(total::numeric*commission_bps_snapshot/10000))),0)::text AS net,count(*) FILTER(WHERE commission_bps_snapshot IS NULL)::int AS unknown FROM bookings WHERE status='PEMBAYARAN_DIVERIFIKASI' AND owner_id_snapshot IS NOT NULL AND (payment_verified_at AT TIME ZONE 'Asia/Jakarta')::date BETWEEN $1::date AND $2::date AND ($3='' OR unit_id::text=$3) GROUP BY owner_id_snapshot`,args)).rows;
 const o=(await c.query(`SELECT count(*)::int AS total,count(*) FILTER(WHERE EXISTS(SELECT 1 FROM bookings b WHERE b.unit_id=u.id AND b.actual_check_in IS NOT NULL AND b.actual_check_out IS NULL))::int AS occupied FROM units u WHERE active AND ($1='' OR u.id::text=$1)`,[unit])).rows[0];
 const t={income:0n,expense:0n,cash_income:0n,transfer_income:0n,cash_expense:0n,transfer_expense:0n,commission:0n,owner_net:0n};for(const e of entries){const k=e.entry_type==='INCOME'?'income':'expense';t[k]+=BigInt(e.amount);const m=String(e.payment_method).toLowerCase()+'_'+k;if(m in t)t[m]+=BigInt(e.amount);}for(const r of rows){t.commission+=BigInt(r.commission);t.owner_net+=BigInt(r.net);}t.balance=t.income-t.expense;await c.query('COMMIT');res.json({...Object.fromEntries(Object.entries(t).map(([k,v])=>[k,String(v)])),entries,owners:rows,unknown:rows.reduce((a,r)=>a+r.unknown,0),occupancy:o.total?Math.round(o.occupied/o.total*10000)/100:null});}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));


const managementLimit=rateLimit({windowMs:15*60*1000,limit:10});
const validAddress=e=>typeof e==='string'&&e.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const normAddress=e=>typeof e==='string'?e.trim().toLowerCase():'';
async function sendManagementMail(email,subject,textContent){
 const key=String(process.env.BREVO_API_KEY||'').trim();
 if(!key){console.error('[BREVO] missing API key');throw Error('Email service not configured');}
 let r;
 try {r=await fetch('https://api.brevo.com/v3/smtp/email',{method:'POST',headers:{'api-key':key,'Content-Type':'application/json'},body:JSON.stringify({sender:{name:'AWAPART 66',email:'noreply@awapart66.com'},to:[{email}],subject,textContent}),signal:AbortSignal.timeout(10000)});}
 catch(e){console.error('[BREVO] network failure');throw Error('Email delivery failed');}
 if(!r.ok){console.error('[BREVO] rejected HTTP '+r.status);throw Error('Email delivery failed');}
 console.info('[BREVO] accepted HTTP '+r.status);

}
async function sendAdminActivation(id,email){const raw=randomHex();await pool.query("INSERT INTO privileged_recovery(digest,role,account_id,email,expires_at) VALUES($1,'admin',$2,$3,now()+interval '20 minutes')",[digestEmailToken(raw),id,email]);try{await sendManagementMail(email,'Aktivasi / reset AWAPART 66',publicOrigin+'/recovery.html#admin:'+raw);}catch(e){await pool.query('DELETE FROM privileged_recovery WHERE digest=$1',[digestEmailToken(raw)]);throw e;}}
app.post('/api/admin/account-management/admins/:id/activation',auth,superOnly,managementLimit,asyncRoute(async(req,res)=>{const q=await pool.query('SELECT id,email FROM admins WHERE id=$1 AND active AND NOT super_admin AND recovery_enabled',[req.params.id]);if(!q.rowCount)return res.status(409).json({error:'Akun tidak aktif atau pemulihan belum diaktifkan.'});try{await sendAdminActivation(q.rows[0].id,q.rows[0].email);}catch{return res.status(503).json({error:'Email gagal dikirim. Coba lagi.'});}res.json({message:'Tautan dikirim ke email admin.'});}));
app.get('/api/admin/account-management',auth,superOnly,asyncRoute(async(req,res)=>{const q=await pool.query('SELECT super_admin FROM admins WHERE id=$1',[req.admin.id]);const applications=await pool.query("SELECT id,full_name,email,phone,status,created_at,property_name,property_location,unit_count,email_verified_at,decided_at FROM owner_applications ORDER BY (status='PENDING') DESC,id DESC LIMIT 200");const admins=q.rows[0]?.super_admin?(await pool.query('SELECT id,email,active,super_admin,full_name,job_title,phone,permissions FROM admins ORDER BY id')).rows:[];res.json({super_admin:!!q.rows[0]?.super_admin,admins,applications:applications.rows});}));
app.post('/api/admin/account-management/admins',auth,superOnly,managementLimit,asyncRoute(async(req,res)=>{const email=normAddress(req.body?.email),name=String(req.body?.full_name||'').trim(),title=String(req.body?.job_title||'Operasional').trim();const phone=String(req.body?.phone||'').trim(),permissions=req.body?.permissions;if(!validPermissions(permissions)||!/^\+?[0-9]{8,16}$/.test(phone))return res.sendStatus(400);if(!validAddress(email)||!name||name.length>120||!title||title.length>80)return res.status(400).json({error:'Nama, email dan jabatan wajib valid'});const hash=await bcrypt.hash(randomHex(),12);try{await pool.query('INSERT INTO admins(email,password_hash,recovery_enabled,full_name,job_title,phone,permissions) VALUES($1,$2,true,$3,$4,$5,$6::jsonb)',[email,hash,name,title,phone,JSON.stringify(permissions)]);}catch(e){if(e.code==='23505')return res.status(409).json({error:'Email sudah terdaftar. Gunakan edit profil atau kirim tautan aktivasi.'});throw e;}await pool.query('INSERT INTO audit_logs(admin_email,action) VALUES($1,$2)',[req.admin.email,'ADMIN_INVITED']);let message='Akun dibuat. Tautan aktivasi dikirim.';try{const q=await pool.query('SELECT id FROM admins WHERE email=$1',[email]);await sendAdminActivation(q.rows[0].id,email);}catch{message='Akun dibuat, tetapi email gagal dikirim. Gunakan tombol Kirim tautan aktivasi.';}res.status(201).json({message});}));
app.patch('/api/admin/account-management/admins/:id/profile',auth,superOnly,managementLimit,asyncRoute(async(req,res)=>{const {full_name,job_title,phone,permissions}=req.body||{};if(typeof full_name!=='string'||!full_name.trim()||full_name.length>120||typeof job_title!=='string'||!job_title.trim()||job_title.length>80||typeof phone!=='string'||!/^\+?[0-9]{8,16}$/.test(phone)||!validPermissions(permissions))return res.sendStatus(400);const q=await pool.query('UPDATE admins SET full_name=$1,job_title=$2,phone=$3,permissions=$4::jsonb WHERE id=$5 AND NOT super_admin RETURNING id',[full_name.trim(),job_title.trim(),phone,JSON.stringify(permissions),req.params.id]);if(!q.rowCount)return res.sendStatus(404);await pool.query('INSERT INTO audit_logs(admin_email,action) VALUES($1,$2)',[req.admin.email,'ADMIN_PROFILE_CHANGED']);res.json({ok:true});}));
app.patch('/api/admin/account-management/admins/:id',auth,superOnly,asyncRoute(async(req,res)=>{if(typeof req.body?.active!=='boolean')return res.sendStatus(400);const q=await pool.query('UPDATE admins SET active=$1 WHERE id=$2 AND NOT super_admin RETURNING id',[req.body.active,req.params.id]);if(!q.rowCount)return res.sendStatus(403);await pool.query('INSERT INTO audit_logs(admin_email,action) VALUES($1,$2)',[req.admin.email,'ADMIN_STATUS_CHANGED']);res.json({ok:true});}));
app.post('/api/owner/applications',managementLimit,asyncRoute(async(req,res)=>{
 const b=req.body||{},email=normAddress(b.email),name=String(b.full_name||'').trim(),phone=String(b.phone||'').trim(),property=String(b.property_name||'').trim(),location=String(b.property_location||'').trim(),units=Number(b.unit_count);
 if(!validAddress(email)||!name||name.length>120||!/^\+?[0-9]{8,16}$/.test(phone)||!property||property.length>160||!location||location.length>200||!Number.isInteger(units)||units<1||units>10000)return res.status(400).json({error:'Data pengajuan tidak valid'});
 const raw=randomHex();await pool.query('DELETE FROM owner_signup_tokens WHERE expires_at<now()');
 await pool.query("INSERT INTO owner_signup_tokens VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '30 minutes')",[digestEmailToken(raw),email,name,phone,property,location,units]);
 try{await sendManagementMail(email,'Verifikasi pendaftaran pemilik AWAPART 66','Buka tautan dalam 30 menit untuk membuat kata sandi: '+publicOrigin+'/owner-verify.html#'+raw);}catch{console.error('Owner signup email delivery failed');return res.status(503).json({error:'Email belum dapat dikirim. Coba lagi nanti.'});}
 res.status(202).json({message:'Periksa email untuk membuat kata sandi dan menyelesaikan pengajuan.'});
}));
app.post('/api/owner/applications/confirm',managementLimit,asyncRoute(async(req,res)=>{
 const {token,password}=req.body||{};if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token)||typeof password!=='string'||password.length<12||Buffer.byteLength(password)>72)return res.status(400).json({error:'Tautan atau kata sandi tidak valid'});
 const hash=await bcrypt.hash(password,12),c=await pool.connect();try{await c.query('BEGIN');const q=await c.query('DELETE FROM owner_signup_tokens WHERE digest=$1 AND expires_at>now() RETURNING *',[digestEmailToken(token)]);const a=q.rows[0];if(!a){await c.query('ROLLBACK');return res.status(400).json({error:'Tautan tidak valid atau kedaluwarsa'});}
 const existing=await c.query('SELECT 1 FROM owner_accounts WHERE lower(email)=$1',[a.email]);if(existing.rowCount){await c.query('ROLLBACK');return res.status(409).json({error:'Gunakan login atau pemulihan akun yang sudah ada'});}
 const added=await c.query("INSERT INTO owner_applications(full_name,email,phone,property_name,property_location,unit_count,pending_password_hash,email_verified_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT DO NOTHING RETURNING id",[a.full_name,a.email,a.phone,a.property_name,a.property_location,a.unit_count,hash]);if(!added.rowCount){await c.query('ROLLBACK');return res.status(409).json({error:'Sudah ada pengajuan menunggu keputusan'});}
 await c.query('COMMIT');res.json({message:'Email terverifikasi. Pengajuan menunggu persetujuan Admin.'});}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));
app.post('/api/admin/account-management/applications/:id',auth,superOnly,managementLimit,asyncRoute(async(req,res)=>{if(!['approve','reject'].includes(req.body?.action))return res.sendStatus(400);const c=await pool.connect();try{await c.query('BEGIN');const q=await c.query("SELECT * FROM owner_applications WHERE id=$1 AND status='PENDING' FOR UPDATE",[req.params.id]);if(!q.rowCount){await c.query('ROLLBACK');return res.sendStatus(404);}const a=q.rows[0];if(req.body.action==='approve'){const hash=a.email_verified_at&&a.pending_password_hash?a.pending_password_hash:await bcrypt.hash(randomHex(),12);const created=await c.query('INSERT INTO owner_accounts(full_name,email,phone,password_hash,recovery_enabled) VALUES($1,$2,$3,$4,true) RETURNING id',[a.full_name,a.email,a.phone,hash]);await c.query('UPDATE owner_applications SET approved_owner_id=$1 WHERE id=$2',[created.rows[0].id,a.id]);}await c.query('UPDATE owner_applications SET status=$1,pending_password_hash=NULL,decided_at=now() WHERE id=$2',[req.body.action==='approve'?'APPROVED':'REJECTED',a.id]);await c.query('INSERT INTO audit_logs(admin_email,action) VALUES($1,$2)',[req.admin.email,'OWNER_APPLICATION_'+req.body.action.toUpperCase()]);await c.query('COMMIT');try{await sendManagementMail(a.email,'Status pengajuan AWAPART 66',req.body.action==='approve'?(a.email_verified_at?'Pengajuan disetujui. Silakan login dengan kata sandi Anda.':'Pengajuan disetujui. Gunakan Lupa kata sandi untuk aktivasi.'):'Pengajuan belum disetujui. Hubungi pengelola untuk informasi.');}catch{console.error('Owner decision email failed');}res.json({message:'Keputusan tersimpan.'});}catch(e){await c.query('ROLLBACK');if(e.code==='23505')return res.sendStatus(409);throw e;}finally{c.release();}}));
for(const r of ['admin','owner'])app.post('/api/'+r+'/account-email',sessionAuth(r),managementLimit,asyncRoute(async(req,res)=>{const email=normAddress(req.body?.email),password=req.body?.password;if(!validAddress(email)||typeof password!=='string'||Buffer.byteLength(password)>72)return res.sendStatus(400);const q=await pool.query(`SELECT email,password_hash FROM ${accountTables[r]} WHERE id=$1`,[req[r].id]);const a=q.rows[0];if(!a||!await bcrypt.compare(password,a.password_hash))return res.sendStatus(403);const raw=randomHex(),hash=await bcrypt.hash(password,12);await pool.query('DELETE FROM account_email_changes WHERE expires_at<now() OR (role=$1 AND account_id=$2)',[r,req[r].id]);await pool.query("INSERT INTO account_email_changes VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '20 minutes')",[digestEmailToken(raw),r,req[r].id,a.email,email,a.password_hash,hash]);await sendManagementMail(email,'Konfirmasi email AWAPART 66',publicOrigin+'/account-email.html#'+raw);res.json({message:'Periksa email baru untuk konfirmasi. Email lama masih berlaku.'});}));
app.post('/api/account-email/confirm',managementLimit,asyncRoute(async(req,res)=>{const raw=req.body?.token;if(typeof raw!=='string'||!/^[a-f0-9]{64}$/.test(raw))return res.sendStatus(400);const c=await pool.connect();try{await c.query('BEGIN');const q=await c.query('DELETE FROM account_email_changes WHERE digest=$1 AND expires_at>now() RETURNING *',[digestEmailToken(raw)]);const a=q.rows[0];if(!a||!['admin','owner'].includes(a.role)){await c.query('ROLLBACK');return res.sendStatus(400);}const changed=await c.query(`UPDATE ${accountTables[a.role]} SET email=$1,password_hash=$2,recovery_enabled=true WHERE id=$3 AND email=$4 AND password_hash=$5 AND active=true RETURNING id`,[a.new_email,a.new_hash,a.account_id,a.old_email,a.old_hash]);if(!changed.rowCount){await c.query('ROLLBACK');return res.sendStatus(409);}await c.query('DELETE FROM privileged_recovery WHERE role=$1 AND account_id=$2',[a.role,a.account_id]);await c.query('DELETE FROM account_email_changes WHERE role=$1 AND account_id=$2',[a.role,a.account_id]);await c.query('COMMIT');res.json({message:'Email diperbarui. Masuk kembali.'});}catch(e){await c.query('ROLLBACK');if(e.code==='23505')return res.sendStatus(409);throw e;}finally{c.release();}}));


app.post('/api/admin/units/:id/photo',auth,permit('units'),upload.single('photo'),asyncRoute(async(req,res)=>{
 const f=req.file,d=detectProofType(f?.buffer);if(!d||d.mime==='application/pdf'||d.mime!==f.mimetype)return res.status(400).json({error:'Pilih JPG, PNG atau WEBP maksimal 5 MB'});
 if(!/^\d+$/.test(req.params.id))return res.sendStatus(400);
 const q=await pool.query('INSERT INTO unit_photos(unit_id,mime,data,version) SELECT id,$2,$3,$4 FROM units WHERE id=$1 ON CONFLICT(unit_id) DO UPDATE SET mime=EXCLUDED.mime,data=EXCLUDED.data,version=EXCLUDED.version RETURNING version',[req.params.id,d.mime,f.buffer,crypto.randomUUID()]);if(!q.rowCount)return res.sendStatus(404);res.json(q.rows[0]);
}));
app.delete('/api/admin/units/:id/photo',auth,permit('units'),asyncRoute(async(req,res)=>{if(!/^\d+$/.test(req.params.id))return res.sendStatus(400);await pool.query('DELETE FROM unit_photos WHERE unit_id=$1',[req.params.id]);res.json({ok:true});}));
app.get('/api/units/:id/photo',asyncRoute(async(req,res)=>{if(!/^\d+$/.test(req.params.id))return res.sendStatus(400);const q=await pool.query('SELECT p.mime,p.data FROM unit_photos p JOIN units u ON u.id=p.unit_id WHERE u.id=$1 AND u.active',[req.params.id]);if(!q.rowCount)return res.sendStatus(404);res.set('Cache-Control','no-store').type(q.rows[0].mime).send(q.rows[0].data);}));
app.get('/api/admin/units/:id/photo',auth,permit('units'),asyncRoute(async(req,res)=>{if(!/^\d+$/.test(req.params.id))return res.sendStatus(400);const q=await pool.query('SELECT mime,data FROM unit_photos WHERE unit_id=$1',[req.params.id]);if(!q.rowCount)return res.sendStatus(404);res.set('Cache-Control','no-store').type(q.rows[0].mime).send(q.rows[0].data);}));


const galleryBase='/api/admin/units/:id/gallery';
const validSlot=v=>/^[0-9]$/.test(v);
async function galleryTx(id,fn){const c=await pool.connect();try{await c.query('BEGIN');const u=await c.query('SELECT id FROM units WHERE id=$1 FOR UPDATE',[id]);if(!u.rowCount){await c.query('ROLLBACK');return null}const out=await fn(c);await c.query('COMMIT');return out}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}
app.get(galleryBase,auth,permit('units'),asyncRoute(async(req,res)=>{const q=await pool.query('SELECT 0 AS position FROM unit_photos WHERE unit_id=$1 UNION ALL SELECT position FROM unit_gallery WHERE unit_id=$1 ORDER BY position',[req.params.id]);res.json(q.rows)}));
app.get('/api/units/:id/gallery',asyncRoute(async(req,res)=>{const q=await pool.query("SELECT p.position FROM unit_gallery p JOIN units u ON u.id=p.unit_id WHERE u.id=$1 AND u.active ORDER BY p.position",[req.params.id]);res.json(q.rows)}));
app.get(galleryBase+'/:slot',auth,permit('units'),asyncRoute(async(req,res)=>{if(!validSlot(req.params.slot))return res.sendStatus(400);const q=await pool.query(req.params.slot==='0'?'SELECT mime,data FROM unit_photos WHERE unit_id=$1':'SELECT mime,data FROM unit_gallery WHERE unit_id=$1 AND position=$2',req.params.slot==='0'?[req.params.id]:[req.params.id,req.params.slot]);if(!q.rowCount)return res.sendStatus(404);res.set('Cache-Control','no-store').type(q.rows[0].mime).send(q.rows[0].data)}));
app.get('/api/units/:id/gallery/:slot',asyncRoute(async(req,res)=>{if(!validSlot(req.params.slot)||req.params.slot==='0')return res.sendStatus(400);const q=await pool.query("SELECT p.mime,p.data FROM unit_gallery p JOIN units u ON u.id=p.unit_id WHERE u.id=$1 AND p.position=$2 AND u.active",[req.params.id,req.params.slot]);if(!q.rowCount)return res.sendStatus(404);res.set('Cache-Control','no-store').type(q.rows[0].mime).send(q.rows[0].data)}));
async function putSlot(c,id,slot,mime,data){if(slot===0)await c.query('INSERT INTO unit_photos(unit_id,mime,data,version) VALUES($1,$2,$3,$4) ON CONFLICT(unit_id) DO UPDATE SET mime=EXCLUDED.mime,data=EXCLUDED.data,version=EXCLUDED.version',[id,mime,data,crypto.randomUUID()]);else await c.query('INSERT INTO unit_gallery(unit_id,position,mime,data) VALUES($1,$2,$3,$4) ON CONFLICT(unit_id,position) DO UPDATE SET mime=EXCLUDED.mime,data=EXCLUDED.data',[id,slot,mime,data])}
async function delSlot(c,id,slot){await c.query(slot===0?'DELETE FROM unit_photos WHERE unit_id=$1':'DELETE FROM unit_gallery WHERE unit_id=$1 AND position=$2',slot===0?[id]:[id,slot])}
async function getSlot(c,id,slot){return (await c.query(slot===0?'SELECT mime,data FROM unit_photos WHERE unit_id=$1':'SELECT mime,data FROM unit_gallery WHERE unit_id=$1 AND position=$2',slot===0?[id]:[id,slot])).rows[0]}
app.post(galleryBase,auth,permit('units'),upload.single('photo'),asyncRoute(async(req,res)=>{const f=req.file,d=detectProofType(f?.buffer);if(!d||d.mime==='application/pdf'||d.mime!==f.mimetype)return res.sendStatus(400);const result=await galleryTx(req.params.id,async c=>{const used=new Set((await c.query('SELECT 0 AS position FROM unit_photos WHERE unit_id=$1 UNION ALL SELECT position FROM unit_gallery WHERE unit_id=$1',[req.params.id])).rows.map(x=>x.position));const slot=Array.from({length:10},(_,i)=>i).find(i=>!used.has(i));if(slot===undefined)return {full:true};await putSlot(c,req.params.id,slot,d.mime,f.buffer);return {position:slot}});if(!result)return res.sendStatus(404);if(result.full)return res.status(409).json({error:'Galeri penuh'});res.json(result)}));
app.delete(galleryBase+'/:slot',auth,permit('units'),asyncRoute(async(req,res)=>{if(!validSlot(req.params.slot))return res.sendStatus(400);const slot=Number(req.params.slot),id=req.params.id;const result=await galleryTx(id,async c=>{await delSlot(c,id,slot);if(slot===0){const next=(await c.query('SELECT position,mime,data FROM unit_gallery WHERE unit_id=$1 ORDER BY position LIMIT 1',[id])).rows[0];if(next){await putSlot(c,id,0,next.mime,next.data);await delSlot(c,id,next.position)}}return true});if(!result)return res.sendStatus(404);res.json({ok:true})}));
app.patch(galleryBase+'/:slot',auth,permit('units'),asyncRoute(async(req,res)=>{if(!validSlot(req.params.slot)||!validSlot(String(req.body.to)))return res.sendStatus(400);const a=Number(req.params.slot),b=Number(req.body.to),id=req.params.id;const result=await galleryTx(id,async c=>{const x=await getSlot(c,id,a),y=await getSlot(c,id,b);if(!x||!y)return false;if(a!==b){await putSlot(c,id,b,x.mime,x.data);await putSlot(c,id,a,y.mime,y.data)}return true});if(!result)return res.sendStatus(404);res.json({ok:true})}));
app.put(galleryBase+'/:slot',auth,permit('units'),upload.single('photo'),asyncRoute(async(req,res)=>{const f=req.file,d=detectProofType(f?.buffer);if(!validSlot(req.params.slot)||!d||d.mime==='application/pdf'||d.mime!==f.mimetype)return res.sendStatus(400);const id=req.params.id,slot=Number(req.params.slot);const result=await galleryTx(id,async c=>{if(!await getSlot(c,id,slot))return false;await putSlot(c,id,slot,d.mime,f.buffer);return true});if(!result)return res.sendStatus(404);res.json({ok:true})}));


// V274.1: authenticated notification inbox; no private payment or guest details.
const noticeScope={admin:`(e.kind IN ('BOOKING','PROOF','PEMBAYARAN_DIVERIFIKASI','DIBATALKAN','DITOLAK') AND EXISTS(SELECT 1 FROM admins a WHERE a.id=$1 AND a.active AND (a.super_admin OR a.permissions ? 'bookings'))) OR (e.kind IN ('CHECK_IN','CHECK_OUT','REMIND_IN','REMIND_OUT') AND EXISTS(SELECT 1 FROM admins a WHERE a.id=$1 AND a.active AND (a.super_admin OR a.permissions ? 'operations')))`,owner:`e.owner_id=$1 AND e.kind IN ('BOOKING','PEMBAYARAN_DIVERIFIKASI','DIBATALKAN','DITOLAK','CHECK_IN','CHECK_OUT','REMIND_IN','REMIND_OUT')`,customer:`e.customer_id=$1 AND e.kind IN ('PEMBAYARAN_DIVERIFIKASI','DIBATALKAN','DITOLAK','REMINDER','REMIND_CASH','REMIND_IN','REMIND_OUT')`};
noticeScope.admin += ` OR (e.kind IN ('CRM_DUE','CRM_LATE') AND EXISTS(SELECT 1 FROM admins a WHERE a.id=$1 AND a.active AND a.super_admin)) OR (e.kind='REMIND_CASH' AND EXISTS(SELECT 1 FROM admins a WHERE a.id=$1 AND a.active AND (a.super_admin OR a.permissions ? 'bookings')))`;
for(const [r,guard] of Object.entries({admin:auth,owner:ownerAuth,customer:customerAuth})){
 app.get('/api/'+r+'/notifications',guard,asyncRoute(async(req,res)=>{const q=await pool.query(`SELECT e.id,e.booking_id,e.kind,e.created_at,CASE WHEN e.kind='CRM_MESSAGE' THEN e.crm_message ELSE NULL END AS message,(n.event_id IS NOT NULL) AS read FROM aw_notification_events e LEFT JOIN aw_notification_reads n ON n.event_id=e.id AND n.role=$2 AND n.account_id=$1 WHERE (${noticeScope[r]}) ORDER BY e.id DESC LIMIT 100`,[req[r].id,r]);res.set('Cache-Control','no-store').json(q.rows);}));
 app.post('/api/'+r+'/notifications/read-all',guard,asyncRoute(async(req,res)=>{const q=await pool.query(`INSERT INTO aw_notification_reads(event_id,role,account_id) SELECT e.id,$2::text,$1::bigint FROM aw_notification_events e WHERE (${noticeScope[r]}) ON CONFLICT DO NOTHING`,[req[r].id,r]);res.json({ok:true,count:q.rowCount});}));
 app.post('/api/'+r+'/notifications/read',guard,asyncRoute(async(req,res)=>{await pool.query(`INSERT INTO aw_notification_reads(event_id,role,account_id) SELECT e.id,$2::text,$1::bigint FROM aw_notification_events e WHERE (${noticeScope[r]}) AND e.id=$3 ON CONFLICT DO NOTHING`,[req[r].id,r,String(req.body?.id||'0').match(/^\d{1,18}$/)?.[0]||'0']);res.json({ok:true});}));
}
// C3.2: settings and schedule-specific deduplication.
const reminderDefaults={REMINDER:[10,['customer']],REMIND_CASH:[60,['admin','customer']],REMIND_IN:[60,['admin','owner','customer']],REMIND_OUT:[60,['admin','owner','customer']],CRM_DUE:[0,['admin']],CRM_LATE:[60,['admin']]};
async function initReminder31(){await pool.query(`
CREATE TABLE IF NOT EXISTS aw_reminder_settings(kind text PRIMARY KEY, enabled boolean NOT NULL DEFAULT true, minutes integer NOT NULL CHECK(minutes BETWEEN 0 AND 10080), roles text[] NOT NULL);
ALTER TABLE aw_notification_events ADD COLUMN IF NOT EXISTS reminder_schedule timestamptz;
ALTER TABLE aw_notification_events ADD COLUMN IF NOT EXISTS reminder_roles text[];
CREATE TABLE IF NOT EXISTS aw_reminder_delivery(event_id bigint NOT NULL, role text NOT NULL, status text NOT NULL, created_at timestamptz DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS aw_c32_once ON aw_notification_events(booking_id,kind,reminder_schedule) WHERE reminder_schedule IS NOT NULL;
`);for(const [kind,[minutes,roles]] of Object.entries(reminderDefaults))await pool.query('INSERT INTO aw_reminder_settings(kind,minutes,roles) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[kind,minutes,roles]);
if((await pool.query("SELECT to_regclass('aw_c31_once') IS NOT NULL AS legacy")).rows[0].legacy)await pool.query(`UPDATE aw_notification_events e SET reminder_schedule=CASE WHEN e.kind='REMINDER' THEN b.transfer_hold_until WHEN e.kind='REMIND_OUT' THEN b.scheduled_end ELSE b.scheduled_start END FROM bookings b WHERE e.booking_id=b.id AND e.reminder_schedule IS NULL AND e.kind IN ('REMINDER','REMIND_CASH','REMIND_IN','REMIND_OUT');
UPDATE aw_notification_events e SET reminder_schedule=t.due_at FROM aw_crm_tasks t WHERE e.booking_id='CRM:'||t.id::text AND e.reminder_schedule IS NULL AND e.kind IN ('CRM_DUE','CRM_LATE');
DROP INDEX IF EXISTS aw_c31_once;`);}
noticeScope.customer += ` OR (e.customer_id=$1 AND e.kind='CRM_MESSAGE')`;
for(const r of Object.keys(noticeScope))noticeScope[r]=`(${noticeScope[r]}) AND (e.reminder_roles IS NULL OR '${r}'=ANY(e.reminder_roles))`;
app.get('/api/admin/reminder-settings',auth,superOnly,asyncRoute(async(req,res)=>{res.json((await pool.query('SELECT * FROM aw_reminder_settings ORDER BY kind')).rows)}));
app.put('/api/admin/reminder-settings/:kind',auth,superOnly,asyncRoute(async(req,res)=>{const k=req.params.kind,v=req.body||{},d=Object.hasOwn(reminderDefaults,k)?reminderDefaults[k]:null;if(!d||typeof v.enabled!=='boolean'||!Number.isInteger(v.minutes)||v.minutes<(k==='CRM_DUE'?0:1)||v.minutes>10080||!Array.isArray(v.roles)||!v.roles.length||new Set(v.roles).size!==v.roles.length||!v.roles.every(r=>d[1].includes(r)))return res.status(400).json({error:'Pengaturan tidak valid'});await pool.query('UPDATE aw_reminder_settings SET enabled=$2,minutes=$3,roles=$4 WHERE kind=$1',[k,v.enabled,v.minutes,v.roles]);res.json({ok:true})}));
app.get('/api/admin/reminder-delivery',auth,superOnly,asyncRoute(async(req,res)=>{res.json((await pool.query(`SELECT e.id,e.kind,e.booking_id,e.created_at,e.reminder_schedule, (SELECT count(*) FROM aw_reminder_delivery d WHERE d.event_id=e.id AND d.status='accepted') AS accepted,(SELECT count(*) FROM aw_reminder_delivery d WHERE d.event_id=e.id AND d.status='failed') AS failed FROM aw_notification_events e WHERE e.kind IN ('REMINDER','REMIND_CASH','REMIND_IN','REMIND_OUT','CRM_DUE','CRM_LATE') ORDER BY e.id DESC LIMIT 100`)).rows)}));
async function reminder31(){await pool.query(`WITH candidates AS (
SELECT id AS booking_id,'REMINDER' AS kind,owner_id_snapshot AS owner_id,customer_account_id AS customer_id,transfer_hold_until AS due FROM bookings WHERE customer_account_id IS NOT NULL AND status='MENUNGGU_TRANSFER' AND payment_method='TRANSFER' AND COALESCE(proof_file,'')='' AND payment_verified_at IS NULL
UNION ALL SELECT id,'REMIND_CASH',NULL,customer_account_id,scheduled_start FROM bookings WHERE status='MENUNGGU_PEMBAYARAN' AND payment_method='CASH' AND payment_verified_at IS NULL AND actual_check_in IS NULL AND actual_check_out IS NULL
UNION ALL SELECT id,'REMIND_IN',owner_id_snapshot,customer_account_id,scheduled_start FROM bookings WHERE status='PEMBAYARAN_DIVERIFIKASI' AND actual_check_in IS NULL AND actual_check_out IS NULL
UNION ALL SELECT id,'REMIND_OUT',owner_id_snapshot,customer_account_id,scheduled_end FROM bookings WHERE status='PEMBAYARAN_DIVERIFIKASI' AND actual_check_in IS NOT NULL AND actual_check_out IS NULL
UNION ALL SELECT 'CRM:'||id::text,'CRM_DUE',NULL,NULL,due_at FROM aw_crm_tasks WHERE status='pending'
UNION ALL SELECT 'CRM:'||id::text,'CRM_LATE',NULL,NULL,due_at FROM aw_crm_tasks WHERE status='pending')
INSERT INTO aw_notification_events(booking_id,kind,owner_id,customer_id,reminder_schedule,reminder_roles)
SELECT c.booking_id,c.kind,c.owner_id,c.customer_id,c.due,s.roles FROM candidates c JOIN aw_reminder_settings s ON s.kind=c.kind WHERE s.enabled AND ((c.kind NOT IN ('CRM_DUE','CRM_LATE') AND c.due>now() AND c.due<=now()+s.minutes*interval '1 minute') OR (c.kind='CRM_DUE' AND c.due<=now()+s.minutes*interval '1 minute' AND c.due>now()-interval '1 hour') OR (c.kind='CRM_LATE' AND c.due<=now()-s.minutes*interval '1 minute')) ON CONFLICT DO NOTHING`);}

// V274.2 staging-only push transport. Session-bound registration.
const pushEnabled=['https://staging.awapart66.com','https://awapart66.com'].includes(publicOrigin) && !!process.env.GOOGLE_APPLICATION_CREDENTIALS;
let pushMessaging, pushBusy=false;
async function initPush(){
 if(!pushEnabled){console.warn('FCM disabled: credentials not configured');return;}
 await pool.query(`CREATE TABLE IF NOT EXISTS aw_push_devices(token text PRIMARY KEY, role text NOT NULL, account_id bigint NOT NULL, jti text NOT NULL, pv text NOT NULL, expires_at timestamptz NOT NULL, registered_at timestamptz NOT NULL DEFAULT now()); CREATE TABLE IF NOT EXISTS aw_push_attempts(event_id bigint NOT NULL, token text NOT NULL, PRIMARY KEY(event_id,token));`);
 const {initializeApp,applicationDefault}=await import('firebase-admin/app');
 const {getMessaging}=await import('firebase-admin/messaging');
 pushMessaging=getMessaging(initializeApp({credential:applicationDefault()}));
 console.info('FCM initialized');
 setInterval(()=>pushTick().catch(()=>console.error('Push worker failed')),5000).unref();
}
for(const [r,guard] of Object.entries({admin:auth,owner:ownerAuth,customer:customerAuth})){
 app.post('/api/'+r+'/push/register',guard,asyncRoute(async(req,res)=>{
 if(!pushMessaging)return res.sendStatus(503);
 const t=req.body?.token,p=req[r];if(typeof t!=='string'||t.length<20||t.length>4096||!/^[A-Za-z0-9:_-]+$/.test(t))return res.sendStatus(400);
 await pool.query(`INSERT INTO aw_push_devices(token,role,account_id,jti,pv,expires_at) VALUES($1,$2,$3,$4,$5,to_timestamp($6)) ON CONFLICT(token) DO UPDATE SET role=EXCLUDED.role,account_id=EXCLUDED.account_id,jti=EXCLUDED.jti,pv=EXCLUDED.pv,expires_at=EXCLUDED.expires_at,registered_at=now()`,[t,r,p.id,p.jti,p.pv,p.exp]);res.json({ok:true});}));
 app.post('/api/'+r+'/push/unregister',guard,asyncRoute(async(req,res)=>{if(!pushMessaging)return res.sendStatus(503);await pool.query('DELETE FROM aw_push_devices WHERE token=$1 AND role=$2 AND account_id=$3 AND jti=$4',[String(req.body?.token||''),r,req[r].id,req[r].jti]);res.json({ok:true});}));
}
async function pushTick(){
 if(pushBusy||!pushMessaging)return;pushBusy=true;
 try{
 await pool.query('DELETE FROM aw_push_devices WHERE expires_at<=now() OR EXISTS(SELECT 1 FROM revoked_sessions r WHERE r.jti=aw_push_devices.jti)');
 for(const r of Object.keys(accountTables)){
 const devices=(await pool.query('SELECT * FROM aw_push_devices WHERE role=$1',[r])).rows;
 for(const d of devices){
 const a=(await pool.query(`SELECT password_hash FROM ${accountTables[r]} WHERE id=$1${r==='customer'?'':' AND active=true'}`,[d.account_id])).rows[0];
 if(!a||passwordVersion(a.password_hash)!==d.pv){await pool.query('DELETE FROM aw_push_devices WHERE token=$1 AND jti=$2',[d.token,d.jti]);continue;}
 const events=(await pool.query(`SELECT e.id FROM aw_notification_events e WHERE (${noticeScope[r]}) AND e.created_at>=$2 AND e.created_at>now()-interval '15 minutes' AND NOT EXISTS(SELECT 1 FROM aw_push_attempts x WHERE x.event_id=e.id AND x.token=$3) ORDER BY e.id LIMIT 20`,[d.account_id,d.registered_at,d.token])).rows;
 for(const e of events){
 const claim=await pool.query(`INSERT INTO aw_push_attempts(event_id,token) SELECT $1,token FROM aw_push_devices WHERE token=$2 AND jti=$3 AND expires_at>now() AND NOT EXISTS(SELECT 1 FROM revoked_sessions WHERE jti=$3) ON CONFLICT DO NOTHING RETURNING event_id`,[e.id,d.token,d.jti]);if(!claim.rowCount)continue;
 let delivery='accepted';try{await pushMessaging.send({token:d.token,notification:{title:publicOrigin.includes('staging.')?'AWAPART 66 • STAGING':'AWAPART 66 PRO',body:'Ada pembaruan. Buka aplikasi untuk melihat notifikasi.'},android:{ttl:60000}});}catch(err){delivery='failed';if(['messaging/registration-token-not-registered','messaging/invalid-registration-token'].includes(err.code))await pool.query('DELETE FROM aw_push_devices WHERE token=$1 AND jti=$2',[d.token,d.jti]);console.error('FCM delivery failed:',err.code||'unknown');}await pool.query("INSERT INTO aw_reminder_delivery(event_id,role,status) SELECT id,$2,$3 FROM aw_notification_events WHERE id=$1 AND kind IN ('REMINDER','REMIND_CASH','REMIND_IN','REMIND_OUT','CRM_DUE','CRM_LATE')",[e.id,r,delivery]);
 }
 }
 }
 }finally{pushBusy=false;}
}

app.put('/api/admin/units/:id/facilities',auth,permit('units'),asyncRoute(async(req,res)=>{
 const valid=a=>Array.isArray(a)&&a.length<=40&&a.every(x=>x&&typeof x.name==='string'&&x.name.trim().length>0&&x.name.trim().length<=80&&typeof x.paid==='boolean');
 const {facilities,building_facilities}=req.body||{};
 if(!/^\d+$/.test(req.params.id)||!valid(facilities)||!valid(building_facilities))return res.status(400).json({error:'Fasilitas tidak valid'});
 const clean=a=>a.map(x=>({name:x.name.trim(),paid:x.paid}));
 const q=await pool.query('UPDATE units SET facilities=$1::jsonb,building_facilities=$2::jsonb WHERE id=$3 RETURNING id',[JSON.stringify(clean(facilities)),JSON.stringify(clean(building_facilities)),req.params.id]);
 if(!q.rowCount)return res.sendStatus(404);res.json({ok:true});
}));

// C1 foundation: drafts only; never affect booking totals.
app.get('/api/owner/promo-approvals',ownerAuth,asyncRoute(async(req,res)=>{res.json((await pool.query(`SELECT p.id,p.title,p.code,p.kind,p.amount,p.funding,p.company_share,p.starts_at,p.ends_at,p.quota, EXISTS(SELECT 1 FROM aw_promo_owner_approval a WHERE a.promo_id=p.id AND a.owner_id=$1) AS approved FROM aw_promo_drafts p WHERE NOT archived AND ends_at>now() AND funding<>'company' ORDER BY id DESC LIMIT 200`,[String(req.owner.id)])).rows)}));
app.post('/api/owner/promo-approvals/:id',ownerAuth,asyncRoute(async(req,res)=>{if(!/^[1-9][0-9]{0,17}$/.test(req.params.id)||typeof req.body?.approved!=='boolean')return res.sendStatus(400);const c=await pool.connect();try{await c.query('BEGIN');const q=await c.query('SELECT id FROM aw_promo_drafts WHERE id=$1 AND NOT archived FOR UPDATE',[req.params.id]);if(!q.rowCount){await c.query('ROLLBACK');return res.sendStatus(404)}if(req.body.approved)await c.query('INSERT INTO aw_promo_owner_approval(promo_id,owner_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[req.params.id,String(req.owner.id)]);else await c.query('DELETE FROM aw_promo_owner_approval WHERE promo_id=$1 AND owner_id=$2',[req.params.id,String(req.owner.id)]);await c.query('COMMIT');res.json({ok:true})}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}));
app.get('/api/admin/promo-drafts',auth,superOnly,asyncRoute(async(req,res)=>{res.json((await pool.query('SELECT p.*, (SELECT count(*) FROM bookings b WHERE b.promo_id=p.id AND b.promo_cycle IS NOT DISTINCT FROM p.cycle_started_at AND NOT (b.status IN (\'DITOLAK\',\'DIBATALKAN\') AND b.payment_verified_at IS NULL AND b.actual_check_in IS NULL AND b.actual_check_out IS NULL)) AS used FROM aw_promo_drafts p ORDER BY id DESC LIMIT 200')).rows);}));
app.post('/api/admin/promo-drafts',auth,superOnly,asyncRoute(async(req,res)=>{const b=req.body||{};const title=String(b.title||'').trim(),code=String(b.code||'').trim().toUpperCase(),kind=b.kind,amount=Number(b.amount),quota=Number(b.quota);const start=Date.parse(b.starts_at),end=Date.parse(b.ends_at);if(!title||title.length>100||!/^[A-Z0-9_-]{3,32}$/.test(code)||!['percent','fixed'].includes(kind)||!Number.isSafeInteger(amount)||amount<1||amount>(kind==='percent'?100:100000000)||!Number.isSafeInteger(quota)||quota<1||quota>1000000||!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return res.status(400).json({error:'Data promo tidak valid'});const funding=b.funding||'company',share=Number(b.company_share??100);if(!['company','owner','shared','custom'].includes(funding)||!Number.isInteger(share)||share<0||share>100)return res.status(400).json({error:'Pembagian diskon tidak valid'});let rules;try{rules=promoRules(b)}catch(e){return res.status(400).json({error:e.message})}const q=await pool.query('INSERT INTO aw_promo_drafts(title,code,kind,amount,starts_at,ends_at,quota,funding,company_share,min_total,max_discount,target_unit,target_owner,target_package,target_day) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(code) DO NOTHING RETURNING *',[title,code,kind,amount,new Date(start),new Date(end),quota,funding,share,...rules]);if(!q.rowCount)return res.status(409).json({error:'Kode sudah digunakan'});res.status(201).json(q.rows[0]);}));
app.put('/api/admin/promo-drafts/:id',auth,superOnly,asyncRoute(async(req,res)=>{const b=req.body||{};const title=String(b.title||'').trim(),code=String(b.code||'').trim().toUpperCase(),kind=b.kind,amount=Number(b.amount),quota=Number(b.quota);const start=Date.parse(b.starts_at),end=Date.parse(b.ends_at);if(!title||title.length>100||!/^[A-Z0-9_-]{3,32}$/.test(code)||!['percent','fixed'].includes(kind)||!Number.isSafeInteger(amount)||amount<1||amount>(kind==='percent'?100:100000000)||!Number.isSafeInteger(quota)||quota<1||quota>1000000||!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return res.status(400).json({error:'Data promo tidak valid'});const funding=b.funding||'company',share=Number(b.company_share??100);if(!['company','owner','shared','custom'].includes(funding)||!Number.isInteger(share)||share<0||share>100)return res.status(400).json({error:'Pembagian diskon tidak valid'});let rules;try{rules=promoRules(b)}catch(e){return res.status(400).json({error:e.message})}const id=req.params.id;if(!/^[1-9][0-9]{0,17}$/.test(id))return res.sendStatus(400);const c=await pool.connect();try{await c.query('BEGIN');const old=await c.query('SELECT * FROM aw_promo_drafts WHERE id=$1 AND NOT archived FOR UPDATE',[id]);if(!old.rowCount){await c.query('ROLLBACK');return res.sendStatus(404)}const q=await c.query('UPDATE aw_promo_drafts SET title=$2,code=$3,kind=$4,amount=$5,starts_at=$6,ends_at=$7,quota=$8,funding=$9,company_share=$10,min_total=$11,max_discount=$12,target_unit=$13,target_owner=$14,target_package=$15,target_day=$16,enabled=false WHERE id=$1 RETURNING *',[id,title,code,kind,amount,new Date(start),new Date(end),quota,funding,share,...rules]);await c.query('DELETE FROM aw_promo_owner_approval WHERE promo_id=$1',[id]);await c.query('COMMIT');res.json(q.rows[0])}catch(e){await c.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'Kode sudah digunakan'});throw e}finally{c.release()}}));
app.get('/api/admin/promo-history',auth,superOnly,asyncRoute(async(req,res)=>{res.json((await pool.query('SELECT id,promo_id,promo_code_snapshot,normal_total,promo_discount,total,promo_commission,promo_owner_net,status,check_in,promo_cycle FROM bookings WHERE promo_id IS NOT NULL ORDER BY check_in DESC,id DESC LIMIT 200')).rows)}));
app.get('/api/customer/promotions',customerAuth,asyncRoute(async(req,res)=>{res.json((await pool.query(`SELECT p.title,p.code,p.kind,p.amount,p.ends_at,p.min_total,p.max_discount,p.target_package,p.target_day FROM aw_promo_drafts p WHERE p.enabled AND NOT p.archived AND p.funding='company' AND p.starts_at<=now() AND p.ends_at>now() AND coalesce(p.target_unit,'')='' AND coalesce(p.target_owner,'')='' AND (SELECT count(*) FROM bookings b WHERE b.promo_id=p.id AND b.promo_cycle IS NOT DISTINCT FROM p.cycle_started_at AND NOT (b.status IN ('DITOLAK','DIBATALKAN') AND b.payment_verified_at IS NULL AND b.actual_check_in IS NULL AND b.actual_check_out IS NULL))<p.quota ORDER BY p.ends_at LIMIT 12`)).rows)}));
app.patch('/api/admin/promo-drafts/:id',auth,superOnly,asyncRoute(async(req,res)=>{
 const id=req.params.id,b=req.body||{};if(!/^[1-9][0-9]{0,17}$/.test(id)||typeof b.enabled!=='boolean')return res.status(400).json({error:'Status tidak valid'});
 const q=await pool.query('UPDATE aw_promo_drafts SET enabled=$1 WHERE id=$2 AND NOT archived RETURNING *',[b.enabled,id]);if(!q.rowCount)return res.sendStatus(404);res.json(q.rows[0]);
}));
app.patch('/api/admin/promo-drafts/:id/rules',auth,superOnly,asyncRoute(async(req,res)=>{
 let rules;try{rules=promoRules(req.body||{})}catch(e){return res.status(400).json({error:e.message})}
 const c=await pool.connect();try{await c.query('BEGIN');const q=await c.query('UPDATE aw_promo_drafts SET min_total=$2,max_discount=$3,target_unit=$4,target_owner=$5,target_package=$6,target_day=$7,enabled=false WHERE id=$1 AND NOT archived RETURNING *',[req.params.id,...rules]);if(!q.rowCount){await c.query('ROLLBACK');return res.sendStatus(404)}await c.query('DELETE FROM aw_promo_owner_approval WHERE promo_id=$1',[req.params.id]);await c.query('COMMIT');res.json(q.rows[0])}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}));
app.post('/api/admin/promo-drafts/:id/restart',auth,superOnly,asyncRoute(async(req,res)=>{
 const id=req.params.id,b=req.body||{},start=Date.parse(b.starts_at),end=Date.parse(b.ends_at),quota=Number(b.quota);
 if(!/^[1-9][0-9]{0,17}$/.test(id)||!Number.isFinite(start)||!Number.isFinite(end)||end<=start||!Number.isSafeInteger(quota)||quota<1||quota>1000000)return res.status(400).json({error:'Periode atau kuota tidak valid'});
 const c=await pool.connect();try{await c.query('BEGIN');const q=await c.query('UPDATE aw_promo_drafts SET starts_at=$2,ends_at=$3,quota=$4,cycle_started_at=clock_timestamp(),enabled=false,archived=false WHERE id=$1 RETURNING *',[id,new Date(start),new Date(end),quota]);if(!q.rowCount){await c.query('ROLLBACK');return res.sendStatus(404)}await c.query('DELETE FROM aw_promo_owner_approval WHERE promo_id=$1',[id]);await c.query('COMMIT');res.json(q.rows[0])}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}));
app.delete('/api/admin/promo-drafts/:id/permanent',auth,superOnly,asyncRoute(async(req,res)=>{
 const id=req.params.id;if(!/^[1-9][0-9]{0,17}$/.test(id))return res.sendStatus(400);const c=await pool.connect();try{await c.query('BEGIN');const q=await c.query('SELECT id FROM aw_promo_drafts WHERE id=$1 FOR UPDATE',[id]);if(!q.rowCount){await c.query('ROLLBACK');return res.sendStatus(404)}if((await c.query('SELECT 1 FROM bookings WHERE promo_id=$1 LIMIT 1',[id])).rowCount){await c.query('ROLLBACK');return res.status(409).json({error:'Voucher memiliki riwayat booking. Gunakan arsip atau restart.'})}await c.query('DELETE FROM aw_promo_owner_approval WHERE promo_id=$1',[id]);await c.query('DELETE FROM aw_promo_drafts WHERE id=$1',[id]);await c.query('COMMIT');res.json({ok:true})}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}));
app.delete('/api/admin/promo-drafts/:id',auth,superOnly,asyncRoute(async(req,res)=>{
 if(!/^[1-9][0-9]{0,17}$/.test(req.params.id))return res.sendStatus(400);
 const q=await pool.query('UPDATE aw_promo_drafts SET archived=true,enabled=false WHERE id=$1 AND NOT archived RETURNING id',[req.params.id]);if(!q.rowCount)return res.sendStatus(404);res.json({ok:true});
}));
// C2.1: read-only CRM, restricted to Super Admin. Account IDs are not merged by phone.
app.get('/api/admin/crm',auth,superOnly,asyncRoute(async(req,res)=>{
 const q=await pool.query(`WITH grouped AS (SELECT customer_account_id, CASE WHEN customer_account_id IS NULL THEN id ELSE NULL END AS legacy_booking_id, count(*)::int AS bookings, count(*) FILTER (WHERE payment_verified_at IS NOT NULL)::int AS paid_bookings, coalesce(sum(total) FILTER (WHERE payment_verified_at IS NOT NULL),0) AS verified_booking_total, max(created_at) AS last_booking, (array_agg(customer_name ORDER BY created_at DESC,id DESC))[1] AS customer_name FROM bookings GROUP BY 1,2) SELECT * FROM grouped ORDER BY last_booking DESC LIMIT 200`);
 res.set('Cache-Control','no-store');res.json(q.rows);
}));

// C2.2: explicit account or legacy booking identity; read-only.
app.get('/api/admin/crm/detail',auth,superOnly,asyncRoute(async(req,res)=>{
 const {account,legacy}=req.query;
 if((account!==undefined)===(legacy!==undefined))return res.sendStatus(400);
 if(account!==undefined&&(typeof account!=='string'||!(/^[1-9][0-9]{0,17}$/).test(account)))return res.sendStatus(400);
 if(legacy!==undefined&&(typeof legacy!=='string'||!legacy.length||legacy.length>128))return res.sendStatus(400);
 const where=account!==undefined?'b.customer_account_id=$1':'b.customer_account_id IS NULL AND b.id=$1';
 const q=await pool.query(`WITH selected AS (SELECT b.id,b.customer_name,b.phone,b.created_at,b.check_in,b.scheduled_start,b.scheduled_end,b.total,b.status,b.payment_method,b.payment_verified_at,u.name AS unit_name FROM bookings b LEFT JOIN units u ON u.id=b.unit_id WHERE ${where}), summary AS (SELECT count(*)::int AS bookings,count(*) FILTER (WHERE payment_verified_at IS NOT NULL)::int AS paid_bookings,coalesce(sum(total) FILTER (WHERE payment_verified_at IS NOT NULL),0)::text AS verified_booking_total FROM selected) SELECT summary.*, (SELECT customer_name FROM selected ORDER BY created_at DESC NULLS LAST,id DESC LIMIT 1) AS customer_name, (SELECT phone FROM selected ORDER BY created_at DESC NULLS LAST,id DESC LIMIT 1) AS contact_phone, (SELECT coalesce(json_agg(h ORDER BY h.created_at DESC NULLS LAST,h.id DESC),'[]'::json) FROM (SELECT id,created_at,check_in,scheduled_start,scheduled_end,total::text,status,payment_method,payment_verified_at,unit_name FROM selected ORDER BY created_at DESC NULLS LAST,id DESC LIMIT 100) h) AS history FROM summary`,[account??legacy]);
 const row=q.rows[0];if(!row.bookings)return res.sendStatus(404);
 res.set('Cache-Control','no-store');res.json(row);
}));


// C2.4 additive CRM storage; separate from financial records.
async function initCRM24(){await pool.query(`CREATE TABLE IF NOT EXISTS aw_crm_tasks(id bigserial PRIMARY KEY, customer_key text NOT NULL, note text NOT NULL, due_at timestamptz, status text NOT NULL CHECK(status IN ('pending','selesai','batal')), admin_id bigint NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS aw_crm_tasks_key ON aw_crm_tasks(customer_key,id); CREATE TABLE IF NOT EXISTS aw_crm_consent(id bigserial PRIMARY KEY, customer_key text NOT NULL, phone text NOT NULL, allowed boolean NOT NULL, evidence text NOT NULL, admin_id bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS aw_crm_consent_key ON aw_crm_consent(customer_key,id);`)}
async function crmIdentity(q){const a=q.account,l=q.legacy;if((a!==undefined)===(l!==undefined))return null;if(a!==undefined&&(typeof a!=='string'||! /^[1-9][0-9]{0,17}$/.test(a)))return null;if(l!==undefined&&(typeof l!=='string'||!l.length||l.length>128))return null;const r=await pool.query('SELECT customer_name,phone FROM bookings WHERE '+(a!==undefined?'customer_account_id=$1':'customer_account_id IS NULL AND id=$1')+' ORDER BY created_at DESC NULLS LAST,id DESC LIMIT 1',[a??l]);return r.rowCount?{key:a!==undefined?'a:'+a:'l:'+l,...r.rows[0]}:null}
function crmPhone(raw){const v=String(raw??'').trim();if(!/^\+?[0-9 ()-]+$/.test(v))return '';let n=v.replace(/[^0-9]/g,'');if(n.startsWith('08'))n='62'+n.slice(1);return /^628[1-9][0-9]{7,11}$/.test(n)?n:''}
app.get('/api/admin/crm/tasks',auth,superOnly,asyncRoute(async(req,res)=>{const c=await crmIdentity(req.query);if(!c)return res.sendStatus(404);const tasks=await pool.query('SELECT * FROM aw_crm_tasks WHERE customer_key=$1 ORDER BY id DESC LIMIT 200',[c.key]);const consent=await pool.query('SELECT * FROM aw_crm_consent WHERE customer_key=$1 ORDER BY id DESC LIMIT 1',[c.key]);const v=consent.rows[0];res.set('Cache-Control','no-store');res.json({tasks:tasks.rows,consent:v||null,marketing:!!(v?.allowed&&crmPhone(c.phone)&&v.phone===crmPhone(c.phone))})}));
app.post('/api/admin/crm/tasks',auth,superOnly,asyncRoute(async(req,res)=>{const c=await crmIdentity(req.query);if(!c)return res.sendStatus(404);const b=req.body||{},note=typeof b.note==='string'?b.note.trim():'',due=b.due_at===null?null:new Date(b.due_at);if(!note||note.length>2000||(due!==null&&!Number.isFinite(due.getTime()))||!['pending','selesai','batal'].includes(b.status))return res.sendStatus(400);let r;if(b.id===undefined)r=await pool.query('INSERT INTO aw_crm_tasks(customer_key,note,due_at,status,admin_id) VALUES($1,$2,$3,$4,$5) RETURNING id',[c.key,note,due,b.status,req.admin.id]);else{if(typeof b.id!=='string'||! /^[1-9][0-9]{0,17}$/.test(b.id))return res.sendStatus(400);r=await pool.query('UPDATE aw_crm_tasks SET note=$2,due_at=$3,status=$4,admin_id=$5,updated_at=now() WHERE customer_key=$1 AND id=$6 RETURNING id',[c.key,note,due,b.status,req.admin.id,b.id])}if(!r.rowCount)return res.sendStatus(404);res.json({ok:true})}));
app.post('/api/admin/crm/consent',auth,superOnly,asyncRoute(async(req,res)=>{const c=await crmIdentity(req.query);if(!c)return res.sendStatus(404);const b=req.body||{},e=typeof b.evidence==='string'?b.evidence.trim():'',phone=crmPhone(c.phone);if(typeof b.allowed!=='boolean'||!e||e.length>500||(!phone&&b.allowed))return res.sendStatus(400);await pool.query('INSERT INTO aw_crm_consent(customer_key,phone,allowed,evidence,admin_id) VALUES($1,$2,$3,$4,$5)',[c.key,phone,b.allowed,e,req.admin.id]);res.json({ok:true})}));
app.get('/api/admin/crm/agenda',auth,superOnly,asyncRoute(async(req,res)=>{const r=await pool.query(`SELECT t.id,t.customer_key,t.note,t.due_at,CASE WHEN t.due_at<now() THEN 'Terlambat' ELSE 'Hari ini' END AS label FROM aw_crm_tasks t WHERE t.status='pending' AND t.due_at < ((date_trunc('day',now() AT TIME ZONE 'Asia/Jakarta')+interval '1 day') AT TIME ZONE 'Asia/Jakarta') ORDER BY t.due_at LIMIT 200`);res.set('Cache-Control','no-store');res.json(r.rows)}));


const crmSendLimit=rateLimit({windowMs:60000,limit:10});
app.post('/api/admin/crm/send',auth,superOnly,crmSendLimit,asyncRoute(async(req,res)=>{
 const c=await crmIdentity(req.query); if(!c||!c.key.startsWith('a:'))return res.status(400).json({error:'Akun pelanggan diperlukan'});
 const b=req.body||{}; const message=typeof b.message==='string'?b.message.trim():'';
 if(!message||message.length>1000||b.confirmed!==true||!['email','app'].includes(b.channel)||!['service','feedback'].includes(b.purpose))return res.status(400).json({error:'Pesan layanan dan konfirmasi diperlukan; promo tidak didukung pada kanal ini'});
 const id=c.key.slice(2);const a=(await pool.query('SELECT email,email_verified_at FROM customer_accounts WHERE id=$1',[id])).rows[0];if(!a)return res.sendStatus(404);
 if(b.channel==='email'){if(!a.email_verified_at||!validAddress(a.email))return res.status(409).json({error:'Email belum terverifikasi'});try{await sendManagementMail(a.email,'Informasi layanan AWAPART 66',message)}catch{return res.status(503).json({error:'Email gagal atau belum terkonfigurasi'})}}
 else {await pool.query("INSERT INTO aw_notification_events(booking_id,kind,customer_id,crm_message) VALUES($1,'CRM_MESSAGE',$2,$3)",[ 'CRM:'+crypto.randomUUID(),id,message]);}
 await pool.query("INSERT INTO aw_crm_tasks(customer_key,note,status,admin_id) VALUES($1,$2,'selesai',$3)",[c.key,'Follow-up '+b.channel+' • '+(b.channel==='email'?'Diterima penyedia email':'Masuk kotak notifikasi')+' • '+message,req.admin.id]);res.json({ok:true});
}));

app.use((err,_req,res,_next)=>{
 if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({error:'Ukuran berkas maksimal 5 MB'});
 if (err instanceof multer.MulterError) return res.status(400).json({error:'Berkas tidak dapat diproses'});
 console.error(err);res.status(500).json({error:'Terjadi kesalahan server'});
});
const port=Number(process.env.PORT||8080);
init().then(async()=>{await pool.query("CREATE TABLE IF NOT EXISTS aw_notification_events(id bigserial PRIMARY KEY, booking_id text NOT NULL, kind text NOT NULL, owner_id bigint, customer_id bigint, created_at timestamptz NOT NULL DEFAULT now());\nCREATE TABLE IF NOT EXISTS aw_notification_reads(event_id bigint REFERENCES aw_notification_events(id) ON DELETE CASCADE, role text NOT NULL, account_id bigint NOT NULL, PRIMARY KEY(event_id,role,account_id));\nCREATE OR REPLACE FUNCTION aw_booking_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN\nIF TG_OP='INSERT' THEN INSERT INTO aw_notification_events(booking_id,kind,owner_id,customer_id) VALUES(NEW.id,'BOOKING',NEW.owner_id_snapshot,NEW.customer_account_id); RETURN NEW; END IF;\nIF NEW.proof_file IS DISTINCT FROM OLD.proof_file AND COALESCE(NEW.proof_file,'')<>'' THEN INSERT INTO aw_notification_events(booking_id,kind,owner_id,customer_id) VALUES(NEW.id,'PROOF',NEW.owner_id_snapshot,NEW.customer_account_id); END IF;\nIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('PEMBAYARAN_DIVERIFIKASI','DIBATALKAN','DITOLAK') THEN INSERT INTO aw_notification_events(booking_id,kind,owner_id,customer_id) VALUES(NEW.id,NEW.status,NEW.owner_id_snapshot,NEW.customer_account_id); END IF;\nIF NEW.actual_check_in IS NOT NULL AND OLD.actual_check_in IS NULL THEN INSERT INTO aw_notification_events(booking_id,kind,owner_id,customer_id) VALUES(NEW.id,'CHECK_IN',NEW.owner_id_snapshot,NEW.customer_account_id); END IF;\nIF NEW.actual_check_out IS NOT NULL AND OLD.actual_check_out IS NULL THEN INSERT INTO aw_notification_events(booking_id,kind,owner_id,customer_id) VALUES(NEW.id,'CHECK_OUT',NEW.owner_id_snapshot,NEW.customer_account_id); END IF;\nRETURN NEW; END; $$;\nDROP TRIGGER IF EXISTS aw_booking_notice_trigger ON bookings;\nCREATE TRIGGER aw_booking_notice_trigger AFTER INSERT OR UPDATE ON bookings FOR EACH ROW EXECUTE FUNCTION aw_booking_notice();\n");await initCRM24();await initReminder31();await pool.query("ALTER TABLE aw_notification_events ADD COLUMN IF NOT EXISTS crm_message text");if(process.env.AW_MIGRATION_ONLY==='1'){await pool.end();console.log('MIGRATION_ONLY_OK');return;}await initPush();setInterval(()=>reminder31().catch(e=>console.error('C3.1 reminder:',e.message)),30000).unref();await expireTransferHolds();setInterval(()=>expireTransferHolds().catch(e=>console.error('Transfer expiry:',e.message)),15000).unref();app.listen(port,'0.0.0.0',()=>console.log(`AWAPART 66 API listening on ${port}`));}).catch(e=>{console.error(e);process.exit(1);});
