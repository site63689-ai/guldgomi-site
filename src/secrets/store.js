'use strict';
const { encrypt, decrypt, hashPassword, verifyPassword } = require('./crypto');
const { BY_NAME, normalize } = require('./schema');

const MIN_PASSWORD = 12;

/** Требования к мастер-паролю. Возвращает текст ошибки или '' */
function passwordProblem(pw) {
  const s = String(pw == null ? '' : pw);
  if (s.length < MIN_PASSWORD) return `Мастер-пароль должен быть не короче ${MIN_PASSWORD} символов`;
  if (s.length > 200) return 'Мастер-пароль слишком длинный (максимум 200 символов)';
  if (new Set(s).size < 6) return 'Мастер-пароль слишком простой: используйте не меньше 6 разных символов';
  if (s !== s.trim()) return 'Уберите пробелы в начале и в конце мастер-пароля';
  return '';
}

/**
 * Хранилище секретов в SQLite: значения зашифрованы, мастер-пароль — только хеш.
 * Если ключ шифрования не подходит к данным (например, потерян файл secrets.key), хранилище блокируется (locked) и
 * ничего не перезаписывает, чтобы не уничтожить зашифрованные данные.
 */
function makeSecretStore({ db, key, keySource = 'file', now = () => new Date().toISOString() }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS secure_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS secure_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const getMeta = n => { const r = db.prepare('SELECT value FROM secure_meta WHERE name = ?').get(n); return r ? r.value : null; };
  const setMeta = (n, v) => db.prepare('INSERT INTO secure_meta (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(n, v);
  const delMeta = n => db.prepare('DELETE FROM secure_meta WHERE name = ?').run(n);

  let locked = false;
  const check = getMeta('key_check');
  if (check == null) {
    const hasRows = db.prepare('SELECT COUNT(*) AS n FROM secure_settings').get().n > 0;
    if (hasRows) locked = true; // данные есть, а контрольной записи нет: не рискуем
    else setMeta('key_check', encrypt(key, 'ok', 'key_check'));
  } else {
    try { if (decrypt(key, check, 'key_check') !== 'ok') locked = true; } catch (e) { locked = true; }
  }

  return {
    keySource,
    get locked() { return locked; },
    hasMaster: () => getMeta('master_hash') != null,

    async setMaster(pw) {
      const p = passwordProblem(pw);
      if (p) { const e = new Error(p); e.code = 'weak_password'; throw e; }
      setMeta('master_hash', await hashPassword(pw));
    },
    async verifyMaster(pw) {
      const h = getMeta('master_hash');
      if (!h || typeof pw !== 'string' || !pw || pw.length > 500) return false;
      return verifyPassword(pw, h);
    },
    clearMaster() { delMeta('master_hash'); },
    getMeta, setMeta,

    /** Расшифрованные значения {ИМЯ: значение}. Только для внутреннего использования сервером, наружу не отдаётся */
    all() {
      if (locked) return {};
      const out = {};
      for (const r of db.prepare('SELECT name, value FROM secure_settings').all()) {
        if (!BY_NAME.has(r.name)) continue;
        try { out[r.name] = decrypt(key, r.value, r.name); } catch (e) { console.error(`[secrets] не удалось расшифровать ${r.name}`); }
      }
      return out;
    },
    names() { return Object.keys(this.all()); },

    /** Проверить изменения {ИМЯ: 'значение' | null} и вернуть список операций [[имя, значение|null]]. Ничего не записывает */
    plan(changes) {
      const ops = [];
      for (const [name, raw] of Object.entries(changes || {})) {
        const def = BY_NAME.get(name);
        if (!def) { const e = new Error(`Неизвестная настройка: ${name}`); e.code = 'unknown_secret'; throw e; }
        if (raw === null) { ops.push([name, null]); continue; }
        const v = normalize(def, raw);
        if (!v) continue; // пустое поле = «не менять»
        if (!def.check(v)) { const e = new Error(`Неверный формат: ${def.label}${def.hint ? '. ' + def.hint : ''}`); e.code = 'bad_format'; e.field = name; throw e; }
        ops.push([name, v]);
      }
      return ops;
    },

    /** Записать операции из plan() одной транзакцией: всё или ничего */
    commit(ops) {
      if (locked) { const e = new Error('Хранилище заблокировано: ключ шифрования не подходит к данным'); e.code = 'secrets_locked'; throw e; }
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [name, v] of ops) {
          if (v === null) db.prepare('DELETE FROM secure_settings WHERE name = ?').run(name);
          else db.prepare('INSERT INTO secure_settings (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(name, encrypt(key, v, name), now());
        }
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch (x) { /* ignore */ } throw e; }
      return ops.map(o => o[0]);
    },

    setMany(changes) { return this.commit(this.plan(changes)); }
  };
}

module.exports = { makeSecretStore, passwordProblem, MIN_PASSWORD };
