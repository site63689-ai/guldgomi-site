'use strict';
/**
 * Закрытые настройки магазина в базе сервера (SQLite) — то, что раньше жило только в браузере одного устройства:
 *  - администраторы и их роли; PIN-коды хранятся ТОЛЬКО в виде хэша (scrypt + соль) и никогда не отдаются в браузер;
 *  - настройки Telegram из админки, IBAN из «Настроек», ключ API.
 *
 * Чтение и запись — только с ADMIN_TOKEN (вкладки «Роли администраторов», «Telegram и Инструкция»),
 * проверка PIN при входе — на сервере, поэтому администратор входит с любого устройства.
 * Каждая запись — одна транзакция с проверочным чтением с диска после фиксации.
 */
const crypto = require('node:crypto');
const { HttpError, nowIso } = require('./util');

const ROLES = ['super', 'senior', 'junior'];
const PIN_RE = /^\d{4,6}$/;
const DEFAULT_PINS = ['7777', '8888'];
const PERMS = ['canManageAdmins', 'canEditProducts', 'canManageReviews', 'canManageSettings'];
const SETTING_KEYS = ['tgToken', 'tgChatId', 'tgAlerts', 'adminCard', 'apiKey'];
const MAX_ADMINS = 50;

const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');

function cleanSetting(k, v) {
  if (k === 'tgAlerts') return v === true;
  if (k === 'tgToken') return str(v, 120);
  if (k === 'tgChatId') return str(v, 40);
  if (k === 'adminCard') return str(v, 200);
  if (k === 'apiKey') return str(v, 300);
  return undefined;
}

function makePrivateStore(db, { onChange = () => {} } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS private_settings (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at TEXT NOT NULL, doc TEXT NOT NULL)`);
  const qGet = db.prepare(`SELECT version, updated_at, doc FROM private_settings WHERE id = 'main'`);
  const qPut = db.prepare(`INSERT INTO private_settings (id, version, updated_at, doc) VALUES ('main', ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at, doc = excluded.doc`);

  function load() {
    const row = qGet.get(); // всегда с диска: без кэша в памяти
    if (!row) return { version: 0, updatedAt: null, doc: { admins: [], settings: {} } };
    let doc;
    try { doc = JSON.parse(row.doc); } catch (e) { doc = {}; }
    return { version: row.version, updatedAt: row.updated_at, doc: { admins: Array.isArray(doc.admins) ? doc.admins : [], settings: doc.settings && typeof doc.settings === 'object' ? doc.settings : {}, ...(doc.seeded === true ? { seeded: true } : {}) } };
  }

  // Запись: одна транзакция + проверочное чтение — изменение именно в базе, а не во временной памяти
  function save(doc, expectVersion) {
    const json = JSON.stringify(doc);
    db.exec('BEGIN IMMEDIATE');
    let version;
    try {
      const cur = qGet.get();
      const curV = cur ? cur.version : 0;
      if (expectVersion !== undefined && curV !== expectVersion) throw new HttpError(409, 'private_conflict', 'Настройки только что изменены в другом окне — обновите страницу');
      version = curV + 1;
      qPut.run(version, nowIso(), json);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch (x) { /* */ } throw e; }
    const check = qGet.get();
    if (!check || check.version !== version || check.doc !== json) throw new HttpError(500, 'write_not_confirmed', 'Запись в базу не подтверждена');
    try { onChange({ version }); } catch (e) { /* рассылка необязательна */ }
    return view();
  }

  const publicAdmin = a => {
    const o = { id: a.id, name: a.name, email: a.email, role: a.role, hasPin: !!a.pinHash, pinDefault: !!a.pinDefault };
    for (const p of PERMS) o[p] = !!a[p];
    return o;
  };
  /** Что видит главный администратор: без PIN-кодов и хэшей */
  function view() {
    const cur = load();
    const settings = {};
    for (const k of SETTING_KEYS) settings[k] = cleanSetting(k, cur.doc.settings[k]);
    return { v: cur.version, updatedAt: cur.updatedAt, admins: cur.doc.admins.map(publicAdmin), settings, ...(cur.doc.seeded ? { seeded: true } : {}) };
  }

  function cleanAdmin(raw, prev, pins) {
    if (!raw || typeof raw !== 'object') throw new HttpError(400, 'bad_admin', 'Некорректные данные администратора');
    const id = Number(raw.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'bad_admin', 'Некорректный номер администратора');
    const name = str(raw.name, 80);
    if (!name) throw new HttpError(400, 'bad_admin', 'Укажите имя администратора');
    const role = ROLES.includes(raw.role) ? raw.role : 'junior';
    const a = { id, name, email: str(raw.email, 120).toLowerCase(), role };
    for (const p of PERMS) a[p] = raw[p] === true;
    const pin = raw.pin == null ? '' : String(raw.pin).trim();
    if (pin) {
      if (!PIN_RE.test(pin)) throw new HttpError(400, 'bad_pin', 'PIN — от 4 до 6 цифр');
      if (pins.has(pin)) throw new HttpError(409, 'pin_taken', 'Такой PIN уже у другого администратора');
      pins.add(pin);
      a.pinSalt = crypto.randomBytes(16).toString('hex');
      a.pinHash = hashPin(pin, a.pinSalt);
      a.pinDefault = DEFAULT_PINS.includes(pin);
    } else if (prev && prev.pinHash) {
      a.pinSalt = prev.pinSalt; a.pinHash = prev.pinHash; a.pinDefault = !!prev.pinDefault;
    } else throw new HttpError(400, 'pin_required', 'Для нового администратора нужен PIN');
    return a;
  }
  // Сравнение нового PIN с уже сохранёнными (по хэшу), чтобы два администратора не имели одинаковый PIN
  const pinUsedBy = (admins, pin, exceptId) => admins.find(a => a.id !== exceptId && a.pinHash && crypto.timingSafeEqual(Buffer.from(hashPin(pin, a.pinSalt), 'hex'), Buffer.from(a.pinHash, 'hex')));

  function validateAll(admins) {
    if (admins.length > MAX_ADMINS) throw new HttpError(400, 'too_many_admins', 'Слишком много администраторов');
    if (!admins.some(a => a.role === 'super')) throw new HttpError(400, 'last_super', 'Должен остаться хотя бы один главный администратор');
    const emails = admins.map(a => a.email).filter(Boolean);
    if (new Set(emails).size !== emails.length) throw new HttpError(409, 'email_taken', 'Такой email уже у другого администратора');
  }

  /** Первый перенос из браузера главного администратора — только если в базе ещё нет администраторов */
  function migrate(body) {
    const cur = load();
    // Стартовые администраторы (PIN по умолчанию), созданные сервером, можно один раз заменить своими из браузера
    if (cur.doc.admins.length && !cur.doc.seeded) throw new HttpError(409, 'already_initialized', 'Администраторы уже хранятся на сервере');
    const b = body && typeof body === 'object' ? body : {};
    const pins = new Set();
    const admins = (Array.isArray(b.admins) ? b.admins : []).slice(0, MAX_ADMINS).map(a => cleanAdmin(a, null, pins));
    validateAll(admins);
    const settings = {};
    const src = b.settings && typeof b.settings === 'object' ? b.settings : {};
    for (const k of SETTING_KEYS) settings[k] = cleanSetting(k, src[k]);
    return save({ admins, settings }, cur.version);
  }

  /** ops: { admins: { upsert: [...], delete: [id] }, settings: { set: { key: value } } } */
  function applyOps(ops) {
    const o = ops && typeof ops === 'object' ? ops : {};
    const cur = load();
    if (!cur.doc.admins.length && o.admins) throw new HttpError(409, 'not_initialized', 'Сначала перенесите администраторов на сервер');
    let admins = cur.doc.admins.map(a => ({ ...a }));
    let changed = false;
    if (o.admins) {
      const del = new Set((Array.isArray(o.admins.delete) ? o.admins.delete : []).map(Number));
      if (del.size) { admins = admins.filter(a => !del.has(a.id)); changed = true; }
      const pins = new Set();
      for (const raw of (Array.isArray(o.admins.upsert) ? o.admins.upsert : []).slice(0, MAX_ADMINS)) {
        const i = admins.findIndex(a => a.id === Number(raw && raw.id));
        const pin = raw && raw.pin ? String(raw.pin).trim() : '';
        if (pin && PIN_RE.test(pin) && pinUsedBy(admins, pin, Number(raw.id))) throw new HttpError(409, 'pin_taken', 'Такой PIN уже у другого администратора');
        const a = cleanAdmin(raw, i >= 0 ? admins[i] : null, pins);
        if (i >= 0) admins[i] = a; else admins.push(a);
        changed = true;
      }
      validateAll(admins);
    }
    const settings = { ...cur.doc.settings };
    if (o.settings && o.settings.set && typeof o.settings.set === 'object') {
      for (const [k, v] of Object.entries(o.settings.set)) if (SETTING_KEYS.includes(k)) { settings[k] = cleanSetting(k, v); changed = true; }
    }
    if (!changed) return view();
    return save({ admins, settings }, cur.version);
  }

  /** Вход: PIN (сравнение хэшей) или email — как было в браузере. Возвращает администратора без секретов или null */
  function verifyLogin(input) {
    const entered = String(input == null ? '' : input).trim().toLowerCase();
    if (!entered || entered.length > 120) return null;
    const admins = load().doc.admins;
    let found = null;
    for (const a of admins) {
      // проверяем всех (а не до первого совпадения), чтобы время ответа не подсказывало, есть ли такой PIN
      const pinOk = PIN_RE.test(entered) && a.pinHash && crypto.timingSafeEqual(Buffer.from(hashPin(entered, a.pinSalt), 'hex'), Buffer.from(a.pinHash, 'hex'));
      // Вход по email — как раньше, кроме адресов-заглушек @example.com: они видны в коде страницы всем
      const emailOk = a.email && a.email === entered && !/@example\.(com|org|net)$/.test(a.email);
      if (!found && (pinOk || emailOk)) found = a;
    }
    return found ? publicAdmin(found) : null;
  }

  const isEmpty = () => !load().doc.admins.length;

  /**
   * Первый запуск сервера: стартовые администраторы (PIN 7777 / 8888) сразу хранятся в базе в виде хэшей.
   * Так PIN-коды не нужно держать открытым текстом в коде страницы, а вход по PIN всегда проверяет сервер.
   * Ничего не делает, если администраторы уже есть.
   */
  function seedDefaults(list) {
    const cur = load();
    if (cur.doc.admins.length) return false;
    const pins = new Set();
    const admins = (Array.isArray(list) ? list : []).slice(0, MAX_ADMINS).map(a => cleanAdmin(a, null, pins));
    if (!admins.length) return false;
    validateAll(admins);
    save({ admins, settings: cur.doc.settings, seeded: true }, cur.version);
    return true;
  }
  /** Telegram из админки (используется сервером, если не заданы переменные TELEGRAM_*) */
  function telegram() {
    const s = load().doc.settings;
    return { token: cleanSetting('tgToken', s.tgToken), chatId: cleanSetting('tgChatId', s.tgChatId), alerts: s.tgAlerts === true };
  }

  return { view, migrate, applyOps, verifyLogin, isEmpty, seedDefaults, telegram, version: () => load().version };
}

// Стартовые администраторы — как в EMBEDDED_DEFAULT_STATE страницы (там PIN-коды больше не хранятся)
const DEFAULT_ADMINS = [
  { id: 1, name: 'მთავარი ადმინისტრატორი', email: 'admin@example.com', pin: '7777', role: 'super', canManageAdmins: true, canEditProducts: true, canManageReviews: true, canManageSettings: true },
  { id: 2, name: 'მენეჯერი', email: 'manager@example.com', pin: '8888', role: 'junior', canManageAdmins: false, canEditProducts: true, canManageReviews: true, canManageSettings: false }
];

module.exports = { makePrivateStore, SETTING_KEYS, DEFAULT_ADMINS };
