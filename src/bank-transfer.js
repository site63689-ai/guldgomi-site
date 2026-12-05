'use strict';
/**
 * Оплата банковским переводом: реквизиты магазина (IBAN/счёт, получатель, банк, номер карты для перевода)
 * и флажок «способ включён». Хранится в базе SQLite (таблица shop_settings), меняется только из админки
 * по ADMIN_TOKEN (вкладка «Оплата и API»).
 *
 * Реквизиты не раздаются публично через /api/v1/config: покупатель видит их только после оформления заказа
 * этим способом (в ответе на заказ и в статусе своего заказа, который защищён номером телефона).
 * Хранится ТОЛЬКО номер карты для приёма переводов — срок действия, CVV и PIN не запрашиваются и не сохраняются.
 */
const { HttpError, clean, nowIso } = require('./util');

const KEY = 'bank_transfer';

function luhnOk(d) {
  let sum = 0, dbl = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (dbl) { n *= 2; if (n > 9) n -= 9; }
    sum += n; dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Номер карты: 13–19 цифр, контрольная сумма Луна. Возвращает только цифры или null */
function normalizeCard(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (!/^[\d\s-]+$/.test(s)) return null;
  const d = s.replace(/\D/g, '');
  if (d.length < 13 || d.length > 19 || !luhnOk(d)) return null;
  return d;
}

/** IBAN (с проверкой контрольной суммы mod-97) или обычный номер счёта (6–34 буквы/цифры). null — неверный формат */
function normalizeAccount(v) {
  const s = String(v == null ? '' : v).toUpperCase().replace(/[\s-]/g, '');
  if (!s) return '';
  if (!/^[A-Z0-9]{6,34}$/.test(s)) return null;
  if (/^[A-Z]{2}\d{2}/.test(s)) {
    // похоже на IBAN — проверяем контрольную сумму
    const moved = s.slice(4) + s.slice(0, 4);
    let rem = 0;
    for (const ch of moved) {
      const val = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
      for (const c of val) rem = (rem * 10 + (c.charCodeAt(0) - 48)) % 97;
    }
    if (rem !== 1) return null;
  }
  return s;
}

const groupCard = d => d.replace(/(\d{4})(?=\d)/g, '$1 ');
const groupIban = s => s.replace(/(.{4})(?=.)/g, '$1 ');

function makeBankTransfer(db) {
  db.exec('CREATE TABLE IF NOT EXISTS shop_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const qGet = db.prepare('SELECT value, updated_at FROM shop_settings WHERE key = ?');
  const qSet = db.prepare('INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');

  function get() {
    const row = qGet.get(KEY);
    let v = {};
    try { v = row ? JSON.parse(row.value) : {}; } catch (e) { v = {}; }
    return {
      enabled: v.enabled === true,
      account: String(v.account || ''),
      recipient: String(v.recipient || ''),
      bankName: String(v.bankName || ''),
      cardNumber: String(v.cardNumber || ''),
      note: String(v.note || ''),
      updatedAt: row ? row.updated_at : null
    };
  }

  const available = () => { const s = get(); return s.enabled && !!(s.account || s.cardNumber); };

  function save(body) {
    const b = body && typeof body === 'object' ? body : {};
    const account = normalizeAccount(b.account);
    if (account === null) throw new HttpError(400, 'bad_account', 'Проверьте IBAN / номер счёта: неверный формат или контрольная сумма');
    const cardNumber = normalizeCard(b.cardNumber);
    if (cardNumber === null) throw new HttpError(400, 'bad_card', 'Проверьте номер карты: 13–19 цифр, контрольная сумма не сходится');
    const enabled = b.enabled === true;
    if (enabled && !account && !cardNumber) throw new HttpError(400, 'transfer_details_required', 'Чтобы включить оплату переводом, укажите IBAN/счёт или номер карты');
    const value = { enabled, account, recipient: clean(b.recipient, 120), bankName: clean(b.bankName, 120), cardNumber, note: clean(b.note, 300) };
    qSet.run(KEY, JSON.stringify(value), nowIso());
    return get();
  }

  /** Реквизиты для покупателя (только когда способ включён) */
  function publicDetails() {
    const s = get();
    if (!s.enabled || !(s.account || s.cardNumber)) return null;
    return {
      account: s.account ? groupIban(s.account) : '',
      recipient: s.recipient,
      bankName: s.bankName,
      cardNumber: s.cardNumber ? groupCard(s.cardNumber) : '',
      note: s.note
    };
  }

  return { get, save, available, publicDetails };
}

module.exports = { makeBankTransfer, normalizeCard, normalizeAccount, luhnOk };
