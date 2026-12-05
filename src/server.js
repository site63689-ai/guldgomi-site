'use strict';
console.log('Онлайн-магазин: запуск...');
const fs = require('node:fs');
const path = require('node:path');
const { makeConfig } = require('./config');
const { openDb } = require('./db');
const { makeTelegram } = require('./telegram');
const { makeBog } = require('./payments/bog');
const { makeTbc } = require('./payments/tbc');
const { makeStripe } = require('./payments/stripe');
const { makePayments } = require('./payments');
const { makeService } = require('./service');
const { seedProductsIfEmpty } = require('./seed');
const { createApp } = require('./app');
const { createAssistantFromConfig, probeAssistantConfig } = require('./assistant');
const { readMode } = require('./mode');
const { makeRuntime } = require('./runtime');
const { injectApiUrl, injectCloud } = require('./site');
const { makeLiveKnowledge, readSupabaseFromHtml } = require('./live-knowledge');
const { setKnowledgeProvider } = require('./assistant');
const { makeContentStore } = require('./content-store');
const { makePrivateStore, DEFAULT_ADMINS } = require('./private-store');
const { makeHub } = require('./live-hub');
const { buildKnowledge } = require('./knowledge');

// Случайная ошибка в одном запросе не должна ронять весь сервер
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e && e.stack || e));
process.on('uncaughtException', e => console.error('[uncaughtException]', e && e.stack || e));

const MODE = readMode();
const bootCfg = makeConfig(process.env);
const db = openDb(bootCfg.dbPath);
seedProductsIfEmpty(db);

// Режим panel: секреты хранятся в базе в зашифрованном виде, мастер-пароль проверяется при каждом обращении к админ-разделам
let panel = null;
if (MODE === 'panel') {
  const path = require('node:path');
  const { loadEncryptionKey } = require('./secrets/crypto');
  const { makeSecretStore } = require('./secrets/store');
  const { makePanelAuth } = require('./secrets/panel-auth');
  const enc = loadEncryptionKey({ secretsKey: process.env.SECRETS_KEY, keyFile: process.env.SECRETS_KEY_FILE || path.join(path.dirname(bootCfg.dbPath), 'secrets.key') });
  const store = makeSecretStore({ db, key: enc.key, keySource: enc.source });
  const auth = makePanelAuth({ store });
  auth.applyResetToken(process.env.RESET_MASTER_PASSWORD);
  panel = { store, auth, env: process.env };
  if (store.locked) console.error('❌ Хранилище секретов заблокировано: ключ шифрования не подходит к сохранённым данным. Верните прежний SECRETS_KEY (или файл secrets.key). Данные не изменены.');
  auth.ensureSetupCode();
}

// Живые данные админки (каталог, цены, описания, наличие, доставка) для ИИ-помощника и проверки наличия при заказе.
// Берутся из той же облачной строки, которую читает витрина. Ключ — публичный ключ витрины из index.html (или SUPABASE_URL/SUPABASE_PUBLISHABLE_KEY).
const SITE_FILE = path.join(__dirname, '..', 'public', 'index.html');
const siteRaw = fs.existsSync(SITE_FILE) ? fs.readFileSync(SITE_FILE, 'utf8') : '';
const liveCfg = bootCfg.live || {};
const fromHtml = readSupabaseFromHtml(siteRaw);
const STATIC_MD_FILE = path.join(__dirname, '..', 'knowledge', 'static_public.md');
const live = liveCfg.disabled ? null : makeLiveKnowledge({
  url: liveCfg.url || fromHtml.url, key: liveCfg.key || fromHtml.key, ttlMs: liveCfg.ttlMs || 15000,
  staticMd: fs.existsSync(STATIC_MD_FILE) ? fs.readFileSync(STATIC_MD_FILE, 'utf8') : ''
});
// Центральное содержимое сайта (каталог, цены, наличие, настройки, отзывы) + мгновенная рассылка изменений
let content = null;
const hub = makeHub({ getVersion: () => (content ? content.version() : 0) });
content = makeContentStore(db, { onChange: ev => hub.stateChanged(ev) });
const STATIC_MD = fs.existsSync(STATIC_MD_FILE) ? fs.readFileSync(STATIC_MD_FILE, 'utf8') : '';
// Первый запуск: заполняем из облака (там текущий каталог магазина), а пока облако не ответило — из index.html
if (!content.version()) {
  try { content.seed(require('../scripts/build-knowledge').loadState(SITE_FILE), 'seed:embedded'); } catch (e) { console.warn('Не удалось прочитать каталог из index.html:', e.message); }
}
(function seedFromCloud(attempt) {
  if (!live || !live.enabled || !/^seed:embedded$/.test(String(content.source()))) return;
  live.getState().then(st => {
    if (st && Array.isArray(st.products) && st.products.length && content.seed(st, 'seed:cloud')) console.log('Каталог сайта перенесён из облака в базу сервера (' + st.products.length + ' товаров)');
    else if (attempt < 20) setTimeout(() => seedFromCloud(attempt + 1), 30000).unref();
  }).catch(() => { if (attempt < 20) setTimeout(() => seedFromCloud(attempt + 1), 30000).unref(); });
})(0);
// ИИ-помощник берёт базу знаний из центральной базы (мгновенно после любого изменения); облако — запасной вариант
const kbCache = { v: -1, text: null };
setKnowledgeProvider(async () => {
  const v = content.version();
  // Пересборка при каждой новой версии каталога/настроек и после любого сохранения в админке (onSaved сбрасывает kbCache).
  // Способы оплаты — реальные (какие банки подключены, включён ли перевод), а не только переключатели из настроек.
  if (v) { if (kbCache.v !== v) { kbCache.text = buildKnowledge(content.get().content, STATIC_MD, service.publicMethods()); kbCache.v = v; } return kbCache.text; }
  return live && live.enabled ? live.getKnowledge() : null;
});

const runtime = makeRuntime({
  env: process.env, mode: MODE, store: panel && panel.store,
  factories: { makeBog, makeTbc, makeStripe, makePayments, makeTelegram, createAssistantFromConfig, probeAssistantConfig }
});
if (panel) panel.runtime = runtime;
const cfg = runtime.cfg;
const { payments } = runtime;
// Закрытые настройки (администраторы, Telegram, IBAN, ключ API) — в базе сервера
const privateStore = makePrivateStore(db, { onChange: e => hub.broadcast('private', { v: e.version }) });
try { if (privateStore.seedDefaults(DEFAULT_ADMINS)) console.log('[admins] стартовые администраторы созданы в базе (PIN по умолчанию — смените в «Роли администраторов»)'); } catch (e) { console.error('[admins] seed failed:', e.message); }
// Telegram: переменные окружения (TELEGRAM_*) важнее; если их нет — бот и чат из админки («Telegram и Инструкция»)
let privTg = { key: '', inst: null };
function privateTelegram() {
  const t = privateStore.telegram();
  if (!t.alerts || !t.token || !t.chatId) return null;
  const key = t.token + '|' + t.chatId;
  if (privTg.key !== key) privTg = { key, inst: makeTelegram({ telegram: { token: t.token, chatId: t.chatId, lang: cfg.telegram.lang } }) };
  return privTg.inst;
}
const telegram = new Proxy({}, { get: (_, prop) => {
  const env = runtime.telegram;
  if (env.enabled) return env[prop];
  const p = privateTelegram();
  return p ? p[prop] : env[prop];
} });
const service = makeService({ db, cfg, payments, telegram, live: { getState: async () => (content.version() ? content.get(['products', 'settings']).content : (live && live.enabled ? live.getState() : null)) }, onOrderEvent: id => hub.orderChanged(id) });
// Сайт лежит в public/index.html. Адрес сервера подставляется в страницу автоматически (PUBLIC_BASE_URL или адрес страницы)
let siteHtml = null;
if (siteRaw) siteHtml = injectCloud(injectApiUrl(siteRaw, cfg.publicBaseUrl), liveCfg.url, liveCfg.key);
// Сброс кэшей сервера сразу после каждого сохранения (страница пересобирается в app.js)
function onSaved(kind) {
  kbCache.v = -1;
  const a = runtime.getAssistant && runtime.getAssistant();
  if (a && typeof a.purge === 'function') a.purge();
  if (kind === 'private') privTg = { key: '', inst: null };
}
const app = createApp({ cfg, service, getAssistant: runtime.getAssistant, panel, siteHtml, liveStats: live ? live.stats : null, content, hub, privateStore, onSaved });

const server = app.listen(cfg.port, () => {
  console.log(`Сервер магазина запущен на порту ${cfg.port}`);
  console.log('Сайт на главной странице:', siteHtml ? 'да (public/index.html)' : 'нет — положите index.html в папку public/');
  const assistant = runtime.getAssistant();
  console.log('Режим секретов:', MODE === 'panel' ? 'панель администратора (ключи в зашифрованной базе)' : 'переменные окружения');
  console.log('ИИ-ассистент:', assistant ? `включён (Groq, ${cfg.assistant.model}${cfg.assistant.fallbackModels.length ? ', запасная ' + cfg.assistant.fallbackModels.join(', ') : ''})` : (MODE === 'panel' ? 'выключен — введите ключ Groq в админке (вкладка «Оплата и API»)' : 'выключен (нет GROQ_API_KEY)') + ' — в виджете будут контакты поддержки' + (cfg.assistant.legacyKeyIgnored ? '. Ключи Gemini/Anthropic больше не используются' : ''));
  runtime.start();
  if (MODE === 'panel') {
    const { PANEL_ENV_NAMES } = require('./runtime');
    const left = PANEL_ENV_NAMES.filter(n => process.env[n]);
    if (left.length) console.warn(`⚠️ В Variables найдены ключи, которые в режиме панели игнорируются: ${left.join(', ')}. Перенесите их кнопкой «Импорт из Variables» в админке и удалите из Variables.`);
  }
  // Всё ниже необязательно — это не ошибки
  console.log('Содержимое сайта: центральная база сервера (версия ' + content.version() + ', источник ' + content.source() + '); изменения рассылаются всем открытым вкладкам мгновенно (/api/v1/events)');
  console.log('Доступ сотрудников к уведомлениям (STAFF_TOKEN):', cfg.staffToken ? 'включён' : 'выключен');
  console.log('Онлайн-оплата (видна в корзине, если не выключена в админке):', payments.enabledNames().join(', ') || '— (ключи банков не введены)');
  const off = [];
  if (!payments.enabledNames().length) off.push('онлайн-оплата банками');
  if (!telegram.enabled) off.push('Telegram-уведомления');
  if (MODE === 'panel') { if (!panel.store.hasMaster()) off.push('управление заказами в админке (не задан мастер-пароль: см. код настройки выше)'); }
  else if (cfg.adminTokenTooShort) off.push('управление заказами в админке (ADMIN_TOKEN короче 16 символов)');
  else if (!cfg.adminToken) off.push('управление заказами в админке (не задан ADMIN_TOKEN)');
  console.log('Необязательные функции выключены:', off.join(', ') || '—');
});

// Страховка: если webhook потерялся, раз в несколько минут сверяем неоплаченные заказы с банком
const timer = setInterval(() => service.reconcilePending().catch(e => console.error('[reconcile]', e.message)), cfg.reconcileEveryMs);
timer.unref();

function shutdown() {
  clearInterval(timer);
  hub.close();
  server.close(() => { try { db.close(); } catch (e) { /* ignore */ } process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
