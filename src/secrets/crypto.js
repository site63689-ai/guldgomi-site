'use strict';
/**
 * Криптография хранилища секретов (режим «панель»).
 *  - Значения секретов шифруются AES-256-GCM: уникальный случайный IV на каждую запись, тег подлинности,
 *    имя секрета входит в AAD (нельзя подменить значение одной записи значением другой).
 *  - Мастер-пароль нигде не хранится: в базе лежит только хеш scrypt (соль + параметры внутри строки).
 *  - Ключ шифрования берётся из переменной SECRETS_KEY (рекомендуется: тогда ключ лежит отдельно от базы)
 *    или из файла secrets.key рядом с базой (создаётся автоматически, права 0600).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SCRYPT = { N: 1 << 15, r: 8, p: 2 };
const SCRYPT_MAXMEM = 160 * 1024 * 1024;

function hkdf(secret) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret), 'utf8'), Buffer.from('guldgomi-secrets-salt-v1'), Buffer.from('aes-256-gcm-key'), 32));
}

/** Ключ шифрования: SECRETS_KEY (не короче 32 символов) или файл; возвращает { key, source } */
function loadEncryptionKey({ secretsKey = '', keyFile = '' }) {
  const env = String(secretsKey || '').trim();
  if (env) {
    if (env.length < 32) throw new Error('SECRETS_KEY короче 32 символов');
    return { key: hkdf(env), source: 'env' };
  }
  if (!keyFile) throw new Error('Не задан ни SECRETS_KEY, ни путь к файлу ключа');
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  if (!fs.existsSync(keyFile)) {
    try { fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('base64') + '\n', { mode: 0o600, flag: 'wx' }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const raw = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64');
  if (raw.length !== 32) throw new Error('Файл ключа повреждён: ' + keyFile);
  return { key: raw, source: 'file' };
}

function encrypt(key, plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(String(aad), 'utf8'));
  const ct = Buffer.concat([c.update(String(plaintext), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

function decrypt(key, blob, aad) {
  const [v, iv, tag, ct] = String(blob).split(':');
  if (v !== 'v1' || !iv || !tag || ct === undefined) throw new Error('bad_blob');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAAD(Buffer.from(String(aad), 'utf8'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

function scrypt(password, salt, N, r, p) {
  return new Promise((resolve, reject) => crypto.scrypt(Buffer.from(String(password), 'utf8'), salt, 32, { N, r, p, maxmem: SCRYPT_MAXMEM }, (e, k) => (e ? reject(e) : resolve(k))));
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const k = await scrypt(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), k.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  try {
    const [alg, N, r, p, salt, hash] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const expected = Buffer.from(hash, 'base64');
    const got = await scrypt(password, Buffer.from(salt, 'base64'), Number(N), Number(r), Number(p));
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  } catch (e) { return false; }
}

/** Короткий одноразовый код первичной настройки: XXXXX-XXXXX (без похожих символов) */
function makeSetupCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.randomBytes(10);
  const s = Array.from(b, x => alphabet[x % alphabet.length]).join('');
  return s.slice(0, 5) + '-' + s.slice(5);
}

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

module.exports = { loadEncryptionKey, encrypt, decrypt, hashPassword, verifyPassword, makeSetupCode, sha256, safeEq, SCRYPT };
