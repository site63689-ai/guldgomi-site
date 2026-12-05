'use strict';
/**
 * Живые данные магазина для ИИ-помощника и проверки наличия при заказе.
 *
 * Админка сайта сохраняет каталог, цены, описания, наличие и тексты доставки в облачную таблицу site_state
 * (Supabase, публичная строка id = 'main' — её же читает витрина у каждого посетителя). Сервер читает ту же строку
 * публичным ключом витрины, кэширует на несколько секунд и собирает из неё базу знаний по белому списку полей.
 * Поэтому изменения в админке попадают в ответы помощника без перезапуска сервера.
 *
 * Если облако недоступно, используется последний удачный снимок, а если его нет — статичный knowledge_base.md.
 * Ничего платного и никаких секретов: только публичный ключ, который и так есть в index.html.
 */
const { buildKnowledge } = require('./knowledge');

/** Достаёт адрес и публичный ключ Supabase из index.html (константы SUPABASE_URL и SUPABASE_PUBLISHABLE_KEY). */
function readSupabaseFromHtml(html) {
  const s = String(html || '');
  const url = (/const\s+SUPABASE_URL\s*=\s*'([^']+)'/.exec(s) || [])[1] || '';
  const key = (/const\s+SUPABASE_PUBLISHABLE_KEY\s*=\s*'([^']+)'/.exec(s) || [])[1] || '';
  return { url, key };
}

function makeLiveKnowledge({ url, key, staticMd = '', stateId = 'main', ttlMs = 15000, timeoutMs = 4000, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  const base = String(url || '').trim().replace(/\/+$/, '');
  const apiKey = String(key || '').trim();
  const enabled = !!(base && /^https:\/\//i.test(base) && apiKey && typeof fetchImpl === 'function');
  const snap = { at: 0, state: null, kb: null };
  const stats = { enabled, source: enabled ? 'ожидает первого запроса' : 'выключено', lastOkAt: null, lastErrorAt: null, lastError: null, updatedAt: null };
  let inflight = null;

  async function load() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}/rest/v1/site_state?id=eq.${encodeURIComponent(stateId)}&select=payload,updated_at`, {
        headers: { apikey: apiKey, Accept: 'application/json' }, signal: ctrl.signal
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const rows = await res.json();
      const row = Array.isArray(rows) ? rows[0] : null;
      const payload = row && row.payload;
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.products)) throw new Error('нет данных каталога');
      snap.state = payload;
      snap.kb = buildKnowledge(payload, staticMd);
      stats.source = 'живые данные админки';
      stats.lastOkAt = new Date(now()).toISOString();
      stats.updatedAt = (row && row.updated_at) || null;
    } catch (e) {
      stats.lastErrorAt = new Date(now()).toISOString();
      stats.lastError = String((e && e.name === 'AbortError') ? 'таймаут' : (e && e.message) || e).slice(0, 200);
      if (!snap.kb) stats.source = 'статичная база знаний (облако недоступно)';
    } finally {
      clearTimeout(timer);
      snap.at = now(); // и после ошибки: не долбим облако чаще, чем раз в ttlMs
    }
  }

  async function refresh() {
    if (!enabled) return;
    if (now() - snap.at < ttlMs && snap.at) return;
    if (!inflight) inflight = load().finally(() => { inflight = null; });
    await inflight;
  }

  return {
    enabled,
    stats,
    /** Текст базы знаний из живых данных или null (тогда используется статичный файл) */
    async getKnowledge() { await refresh(); return snap.kb; },
    /** Публичное состояние сайта (каталог с наличием) или null */
    async getState() { await refresh(); return snap.state; }
  };
}

module.exports = { makeLiveKnowledge, readSupabaseFromHtml };
