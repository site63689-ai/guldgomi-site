'use strict';
const { makeSetupCode, safeEq, sha256 } = require('./crypto');

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 5;
const MAX_IN_FLIGHT = 4; // проверка пароля тяжёлая (scrypt, ~64 МБ памяти): параллельных проверок немного

/**
 * Проверка мастер-пароля при КАЖДОМ запросе к защищённым разделам (сессий и «запомнить меня» нет),
 * блокировка подбора по IP и одноразовый код первичной настройки.
 */
function makePanelAuth({ store, now = () => Date.now(), log = console }) {
  const fails = new Map(); // ip -> { count, first, lockedUntil }
  let inFlight = 0;
  let setupCode = null;
  let wrongCodes = 0;

  function lockState(ip) {
    const f = fails.get(ip);
    if (!f) return 0;
    if (f.lockedUntil && f.lockedUntil > now()) return Math.ceil((f.lockedUntil - now()) / 1000);
    if (now() - f.first > WINDOW_MS) fails.delete(ip);
    return 0;
  }
  function noteFail(ip) {
    if (fails.size > 5000) for (const [k, v] of fails) if (now() - v.first > WINDOW_MS) fails.delete(k);
    const f = fails.get(ip) && now() - fails.get(ip).first <= WINDOW_MS ? fails.get(ip) : { count: 0, first: now(), lockedUntil: 0 };
    f.count++;
    if (f.count >= MAX_FAILS) f.lockedUntil = now() + WINDOW_MS;
    fails.set(ip, f);
  }

  function announceSetup() {
    log.log('══════════════════════════════════════════════════════════════');
    log.log('🔐 ПЕРВИЧНАЯ НАСТРОЙКА. Мастер-пароль ещё не задан.');
    log.log('   Откройте сайт → админка → вкладка «Оплата и API» и введите:');
    log.log(`   Код настройки: ${setupCode}`);
    log.log('   (код виден только в журнале сервера и действует до первой настройки)');
    log.log('══════════════════════════════════════════════════════════════');
  }
  function ensureSetupCode() {
    if (store.hasMaster()) { setupCode = null; return null; }
    if (!setupCode) { setupCode = makeSetupCode(); announceSetup(); }
    return setupCode;
  }

  /** { ok:true } | { ok:false, reason: 'no_master' | 'locked' | 'busy' | 'bad', retryAfterSec? } */
  async function verify(password, ip) {
    if (!store.hasMaster()) { ensureSetupCode(); return { ok: false, reason: 'no_master' }; }
    const wait = lockState(ip);
    if (wait) return { ok: false, reason: 'locked', retryAfterSec: wait };
    if (inFlight >= MAX_IN_FLIGHT) return { ok: false, reason: 'busy', retryAfterSec: 2 };
    inFlight++;
    try {
      const ok = await store.verifyMaster(password);
      if (ok) { fails.delete(ip); return { ok: true }; }
      noteFail(ip);
      const w = lockState(ip);
      return w ? { ok: false, reason: 'locked', retryAfterSec: w } : { ok: false, reason: 'bad' };
    } finally { inFlight--; }
  }

  /** Первичная настройка: код из журнала сервера + новый мастер-пароль */
  async function setup(code, password, ip) {
    if (store.hasMaster()) return { ok: false, reason: 'already_done' };
    const wait = lockState(ip);
    if (wait) return { ok: false, reason: 'locked', retryAfterSec: wait };
    ensureSetupCode();
    if (typeof code !== 'string' || !safeEq(code.trim().toUpperCase(), setupCode)) {
      noteFail(ip);
      if (++wrongCodes >= 20) { setupCode = null; wrongCodes = 0; ensureSetupCode(); }
      const w = lockState(ip);
      return w ? { ok: false, reason: 'locked', retryAfterSec: w } : { ok: false, reason: 'bad_code' };
    }
    await store.setMaster(password); // бросает weak_password
    setupCode = null; wrongCodes = 0; fails.delete(ip);
    return { ok: true };
  }

  /** Сброс доступа переменной RESET_MASTER_PASSWORD: срабатывает один раз на каждое новое значение */
  function applyResetToken(token) {
    const t = String(token || '').trim();
    if (!t) return false;
    const h = sha256(t);
    if (store.getMeta('last_reset_token') === h) return false;
    store.clearMaster();
    store.setMeta('last_reset_token', h);
    setupCode = null;
    log.warn('⚠️ Сброс мастер-пароля по RESET_MASTER_PASSWORD: заданные ключи сохранены, нужно задать новый мастер-пароль. Переменную можно удалить.');
    return true;
  }

  return { verify, setup, ensureSetupCode, applyResetToken, hasMaster: () => store.hasMaster(), _fails: fails };
}

module.exports = { makePanelAuth, MAX_FAILS };
