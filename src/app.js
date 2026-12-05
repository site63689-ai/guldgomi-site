'use strict';
const express = require('express');
const { HttpError, rateLimit, safeEqual } = require('./util');
const { registerPanelRoutes } = require('./panel-routes');
const path = require('node:path');
const { injectServerState, injectMeta } = require('./site');

// Политика безопасности содержимого страницы магазина. 'unsafe-inline' нужен: скрипты и обработчики встроены в index.html.
// Запрещает плагины (object), подмену <base>, отправку форм на чужие сайты и встраивание страницы в чужие фреймы.
const SITE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https: wss:",
  "media-src 'self' data: blob: https:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'"
].join('; ');

const PUBLIC_PATHS = new Set(['/api/v1/events', '/api/v1/state', '/api/v1/state/version', '/api/v1/admin/mode', '/api/v1/assistant', '/api/v1/assistant/health', '/api/assistant/health', '/api/v1/config', '/health']);

function createApp({ cfg, service, assistant = null, getAssistant = null, panel = null, siteHtml = null, liveStats = null, content = null, hub = null, minimalErrorLog = false, privateStore = null, onSaved = null }) {
  // В режиме «панель» ассистент может появиться или смениться без перезапуска, поэтому берём его в момент запроса
  const A = () => (getAssistant ? getAssistant() : assistant);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Render/Railway стоят за прокси — нужен реальный IP клиента

  // Заголовки безопасности
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()', 'Cross-Origin-Opener-Policy': 'same-origin-allow-popups' });
    // HTTPS-only для браузера (только когда сайт уже открыт по HTTPS — локальная разработка по http не ломается)
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    next();
  });

  // CORS: только ваш сайт. Вебхуки банков идут сервер-в-сервер и CORS не требуют.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    // Публичные безопасные адреса (чат помощника, список способов оплаты, диагностика) открыты для сайта с любого адреса:
    // иначе чат ломается, если сайт открыт не по адресу сервера (другой домен, GitHub Pages). Куки и пароли здесь не участвуют.
    if (origin && PUBLIC_PATHS.has(req.path)) {
      res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Max-Age': '600' });
    } else if (origin && cfg.allowedOrigins.includes(origin)) {
      res.set({ 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Max-Age': '600' });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const json = express.json({ limit: '20kb' });
  const limitStrict = rateLimit({ windowMs: 60 * 1000, max: 20 });
  const limitLoose = rateLimit({ windowMs: 60 * 1000, max: 120 });
  // Вебхуки: банк шлёт немного уведомлений; лимит защищает от засыпания сервера поддельными запросами
  const limitWebhook = rateLimit({ windowMs: 60 * 1000, max: 300 });

  app.get('/health', (req, res) => res.json({ ok: true }));

  // ---------- Вебхуки банков: нужно СЫРОЕ тело (для проверки подписи BOG) ----------
  app.post('/api/v1/webhooks/:provider', limitWebhook, express.raw({ type: '*/*', limit: '200kb' }), wrap(async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const out = await service.handleWebhook(String(req.params.provider), body, req.headers, req.ip);
    res.status(200).json(out);
  }));

  // ---------- Публичное API для сайта ----------
  app.get('/api/v1/config', limitLoose, (req, res) => res.json({ ...service.publicMethods(), assistant: !!A() }));
  app.get('/api/v1/products', limitLoose, (req, res) => res.json(service.listProducts()));
  app.get('/api/v1/reviews', limitLoose, (req, res) => res.json(service.approvedReviews()));

  // ---------- Центральное содержимое сайта и мгновенные обновления ----------
  if (hub) app.get('/api/v1/events', limitLoose, (req, res) => hub.handler(req, res));
  if (content) {
    app.get('/api/v1/state/version', limitLoose, (req, res) => res.json({ v: content.version() }));
    app.get('/api/v1/state', limitLoose, (req, res) => {
      const sections = String((req.query && req.query.sections) || '').split(',').map(s => s.trim()).filter(Boolean);
      const st = content.get(sections);
      if (!st.content) return res.status(404).json({ error: 'not_found' });
      res.json(st);
    });
    // Отзыв покупателя: сразу в общую базу (виден на сайте после одобрения администратором)
    app.post('/api/v1/state/reviews', limitStrict, json, (req, res) => {
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const orderId = service.buyerMatch ? service.buyerMatch(b.orderRef) : null;
      const r = content.addReview({ author: b.author, rating: b.rating, text: b.text, verified: !!orderId });
      purgeCaches('content');
      if (service.notifyReview) service.notifyReview({ author: r.author, rating: r.rating, text: r.text, order_id: orderId });
      res.status(201).json({ ok: true, id: r.id, status: 'pending_moderation' });
    });
  }

  // Антиспам заказов: с одного IP не чаще раза в minIntervalSec и не больше maxPer10Min за 10 минут.
  // Попытка засчитывается только при успешно созданном заказе (ошибки ввода не мешают исправить и отправить снова)
  const og = cfg.orderGuard || { minIntervalSec: 30, maxPer10Min: 3 };
  const orderHits = new Map();
  const orderGuardTimer = setInterval(() => { const lim = Date.now() - 600000; for (const [k, v] of orderHits) { const f = v.filter(t => t > lim); if (f.length) orderHits.set(k, f); else orderHits.delete(k); } }, 60000);
  if (orderGuardTimer.unref) orderGuardTimer.unref();
  function orderGuard(req, res, next) {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const list = (orderHits.get(key) || []).filter(t => t > now - 600000);
    const last = list[list.length - 1] || 0;
    if (last && now - last < og.minIntervalSec * 1000) { res.set('Retry-After', String(Math.ceil((og.minIntervalSec * 1000 - (now - last)) / 1000))); return res.status(429).json({ error: 'order_too_fast' }); }
    if (list.length >= og.maxPer10Min) { res.set('Retry-After', '600'); return res.status(429).json({ error: 'too_many_orders' }); }
    req.orderGuardHit = () => { list.push(Date.now()); orderHits.set(key, list); };
    next();
  }
  app.post('/api/v1/orders', limitStrict, orderGuard, json, wrap(async (req, res) => {
    const out = await service.createOrder(req.body);
    if (typeof req.orderGuardHit === 'function') req.orderGuardHit();
    res.status(201).json(out);
  }));
  app.post('/api/v1/orders/status', limitLoose, json, wrap(async (req, res) => {
    res.json(await service.refreshOrderStatus(req.body && req.body.orderId, req.body && req.body.phone));
  }));
  app.post('/api/v1/orders/received', limitStrict, json, wrap(async (req, res) => {
    res.json(service.customerReceived(req.body && req.body.orderId, req.body && req.body.phone));
  }));
  // Покупатель отменяет заказ (только до передачи в доставку). Возврат денег — вручную администратором
  app.post('/api/v1/orders/cancel', limitStrict, json, wrap(async (req, res) => {
    res.json(service.customerCancel(req.body && req.body.orderId, req.body && req.body.phone));
  }));
  app.post('/api/v1/reviews', limitStrict, json, wrap(async (req, res) => res.status(201).json(service.createReview(req.body))));
  // ИИ-ассистент: отдельный, более жёсткий лимит (каждый запрос стоит денег)
  const limitAssistant = rateLimit({ windowMs: 60 * 1000, max: 8 });
  // Счётчик обращений виджета к серверу: видно, доходят ли запросы с сайта, и с какого адреса
  const traffic = { requests: 0, lastRequestAt: null, lastOrigin: null, lastHttpStatus: null };
  const track = (req, res, next) => {
    traffic.requests++; traffic.lastRequestAt = new Date().toISOString();
    traffic.lastOrigin = String(req.headers && req.headers.origin || 'тот же адрес (без Origin)').slice(0, 100);
    if (typeof res.on === 'function') res.on('finish', () => { traffic.lastHttpStatus = res.statusCode; });
    next();
  };
  app.post('/api/v1/assistant', track, limitAssistant, express.json({ limit: '8kb' }), wrap(async (req, res) => {
    const assistant = A();
    if (!assistant) throw new HttpError(503, 'assistant_unavailable', 'Assistant is not configured');
    res.json(await assistant.reply(req.body, req.ip));
  }));
  // Страница диагностики ИИ-ассистента: открыть в браузере /api/assistant/health (или /api/v1/assistant/health).
  // Только счётчики, коды и объяснение последней ошибки: без ключей и без текстов вопросов покупателей
  const assistantHealth = (req, res) => {
    const assistant = A();
    if (!assistant) return res.json({ enabled: false, hint: 'Не задан GROQ_API_KEY: ИИ-ассистент выключен', widget: traffic });
    res.json({ enabled: true, ...(assistant.info || {}), ...(assistant.stats || {}), liveKnowledge: liveStats || { enabled: false }, widget: traffic });
  };
  app.get('/api/v1/assistant/health', limitLoose, assistantHealth);
  app.get('/api/assistant/health', limitLoose, assistantHealth);
  app.post('/api/v1/chat', limitStrict, json, wrap(async (req, res) => res.status(201).json(service.createChatMessage(req.body))));

  // ---------- Админ-API (по секретному токену в заголовке Authorization: Bearer ...) ----------
  const adminAuth = rateLimit({ windowMs: 60 * 1000, max: 30 });
  // После КАЖДОГО успешного сохранения: сброс кэшей сервера (страница, база знаний и ответы помощника)
  // и мгновенное оповещение всех открытых вкладок — изменения сразу видны всем и не пропадают при перезагрузке
  const page = { v: -1, html: siteHtml };
  function purgeCaches(kind) {
    page.v = -1;
    try { if (typeof onSaved === 'function') onSaved(kind); } catch (e) { /* сброс кэша не должен ломать ответ */ }
  }
  const saved = (kind, fn) => (req, res) => { const out = fn(req); purgeCaches(kind); res.set('X-Saved', kind); res.json(out); };
  function requireAdminEnv(req, res, next) {
    if (!cfg.adminToken) return res.status(404).json({ error: 'not_found' });
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m || !safeEqual(m[1], cfg.adminToken)) return res.status(401).json({ error: 'unauthorized' });
    next();
  }
  // Режим «панель»: мастер-пароль проверяется при КАЖДОМ запросе (сессий нет), подбор по IP блокируется
  async function requireAdminPanel(req, res, next) {
    try {
      const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
      // Запрос без пароля — не попытка подбора: сразу отказ, без тяжёлой проверки и без штрафа для IP
      if (!m) return panel.auth.hasMaster() ? res.status(401).json({ error: 'unauthorized' }) : res.status(409).json({ error: 'setup_required' });
      const r = await panel.auth.verify(m[1], req.ip);
      if (r.ok) return next();
      if (r.reason === 'no_master') return res.status(409).json({ error: 'setup_required' });
      if (r.reason === 'locked' || r.reason === 'busy') { res.set('Retry-After', String(r.retryAfterSec || 60)); return res.status(429).json({ error: r.reason === 'busy' ? 'busy' : 'too_many_attempts', retryAfterSec: r.retryAfterSec || 60 }); }
      return res.status(401).json({ error: 'unauthorized' });
    } catch (e) { next(e); }
  }
  const requireAdmin = panel ? requireAdminPanel : requireAdminEnv;
  // Проверка ADMIN_TOKEN для единой сессии защищённых вкладок админки (Оплата и API, Заказы, Роли, Telegram)
  app.get('/api/v1/admin/session', adminAuth, requireAdmin, (req, res) => res.json({ ok: true, mode: panel ? 'panel' : 'env' }));
  app.get('/api/v1/admin/orders', adminAuth, requireAdmin, (req, res) => res.json(service.admin.orders()));
  app.get('/api/v1/admin/reviews', adminAuth, requireAdmin, (req, res) => res.json(service.admin.reviews()));
  app.get('/api/v1/admin/messages', adminAuth, requireAdmin, (req, res) => res.json(service.admin.messages()));
  app.post('/api/v1/admin/reviews/:id/:action', adminAuth, requireAdmin, (req, res) => {
    const a = req.params.action;
    if (a !== 'approve' && a !== 'hide') return res.status(400).json({ error: 'bad_action' });
    res.json({ ok: service.admin.setReview(req.params.id, a === 'approve') });
  });
  app.post('/api/v1/admin/orders/:id/status', adminAuth, requireAdmin, json, (req, res) => {
    res.json({ ok: service.admin.setOrderStatus(req.params.id, String(req.body && req.body.status)) });
  });
  // Этапы заказа, трекинг доставки, получение оплаты наличными
  app.post('/api/v1/admin/orders/:id/stage', adminAuth, requireAdmin, json, (req, res) => {
    res.json(service.admin.setStage(req.params.id, req.body && req.body.stage, req.body && req.body.note));
  });
  app.post('/api/v1/admin/orders/:id/tracking', adminAuth, requireAdmin, json, (req, res) => {
    res.json(service.admin.setTracking(req.params.id, req.body));
  });
  app.post('/api/v1/admin/orders/:id/paid', adminAuth, requireAdmin, json, (req, res) => {
    res.json(service.admin.markPaid(req.params.id));
  });
  // Администратор вернул деньги вручную в кабинете банка/шлюза и подтверждает возврат (автовозврата по API нет)
  app.post('/api/v1/admin/orders/:id/refund-confirm', adminAuth, requireAdmin, json, (req, res) => {
    res.json(service.admin.confirmRefund(req.params.id));
  });
  // Отметка «клиент уведомлён о принятии заказа»
  app.post('/api/v1/admin/orders/:id/notified', adminAuth, requireAdmin, json, (req, res) => {
    res.json(service.admin.notified(req.params.id, req.body && req.body.by));
  });

  // ---------- Сотрудники (младшие администраторы): STAFF_TOKEN, только заказы для уведомления клиентов ----------
  const staffTokens = () => [cfg.staffToken].filter(Boolean);
  function requireStaff(req, res, next) {
    const list = staffTokens();
    if (!list.length) return res.status(404).json({ error: 'not_found' });
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m || !list.some(t => safeEqual(m[1], t))) return res.status(401).json({ error: 'unauthorized' });
    next();
  }
  // Изменения содержимого сайта: главный админ — всё; сотрудник — только товары и отзывы (как в его вкладках)
  const jsonBig = express.json({ limit: '15mb' });
  const byOf = req => (req.body && typeof req.body.by === 'string' ? req.body.by : '');
  if (content) {
    app.post('/api/v1/admin/state/ops', adminAuth, requireAdmin, jsonBig, saved('content', req => content.applyOps(req.body && req.body.ops, 'admin', byOf(req))));
    app.post('/api/v1/staff/state/ops', adminAuth, requireStaff, jsonBig, saved('content', req => content.applyOps(req.body && req.body.ops, 'staff', byOf(req))));
  }
  app.get('/api/v1/staff/orders', adminAuth, requireStaff, (req, res) => res.json(service.staff.orders()));
  app.post('/api/v1/staff/orders/:id/notified', adminAuth, requireStaff, json, (req, res) => {
    res.json(service.staff.notified(req.params.id, req.body && req.body.by));
  });
  // Оплата банковским переводом: реквизиты и флажок хранятся в базе сервера
  app.get('/api/v1/admin/bank-transfer', adminAuth, requireAdmin, (req, res) => res.json(service.admin.bankTransfer()));
  app.post('/api/v1/admin/bank-transfer', adminAuth, requireAdmin, json, (req, res) => {
    const out = service.admin.saveBankTransfer(req.body);
    purgeCaches('config');
    if (hub) hub.configChanged(); // корзины у всех покупателей сразу покажут/скроют перевод
    res.set('X-Saved', 'config');
    res.json(out);
  });
  // Платёжные шлюзы: какие ключи введены, адреса webhook, проверка ключей
  app.get('/api/v1/admin/payments', adminAuth, requireAdmin, (req, res) => res.json(service.admin.paymentsStatus()));
  app.post('/api/v1/admin/payments/:name/check', adminAuth, requireAdmin, wrap(async (req, res) => res.json(await service.admin.checkPayment(req.params.name))));
  // Каталог: сайт присылает свои товары и цены
  app.post('/api/v1/admin/products/sync', adminAuth, requireAdmin, express.json({ limit: '300kb' }), saved('catalog', req => service.admin.syncProducts(req.body && req.body.products)));

  // ---------- Закрытые настройки (администраторы, Telegram, IBAN, ключ API) — в базе сервера ----------
  if (privateStore) {
    // Вход по PIN или email проверяет сервер (PIN-коды в базе только в виде хэшей) — вход с любого устройства.
    // Подбор: не больше 5 неудачных попыток за 15 минут с одного адреса
    const pinFails = new Map();
    const pinTimer = setInterval(() => { const lim = Date.now() - 15 * 60000; for (const [k, v] of pinFails) { const f = v.filter(t => t > lim); if (f.length) pinFails.set(k, f); else pinFails.delete(k); } }, 60000);
    if (pinTimer.unref) pinTimer.unref();
    app.post('/api/v1/admin/pin-login', limitStrict, json, (req, res) => {
      const ip = req.ip || 'unknown';
      const fails = (pinFails.get(ip) || []).filter(t => t > Date.now() - 15 * 60000);
      if (fails.length >= 5) { res.set('Retry-After', '900'); return res.status(429).json({ error: 'too_many_attempts' }); }
      if (privateStore.isEmpty()) return res.status(404).json({ error: 'no_server_admins' });
      const admin = privateStore.verifyLogin(req.body && req.body.login);
      if (!admin) { fails.push(Date.now()); pinFails.set(ip, fails); return res.status(401).json({ error: 'bad_login', left: Math.max(0, 5 - fails.length) }); }
      pinFails.delete(ip);
      res.json({ ok: true, admin });
    });
    app.get('/api/v1/admin/private', adminAuth, requireAdmin, (req, res) => res.json(privateStore.view()));
    app.post('/api/v1/admin/private/migrate', adminAuth, requireAdmin, json, saved('private', req => privateStore.migrate(req.body)));
    app.post('/api/v1/admin/private/ops', adminAuth, requireAdmin, json, saved('private', req => privateStore.applyOps(req.body && req.body.ops)));
  }

  if (panel) registerPanelRoutes({ app, express, wrap, panel, requireAdmin, adminAuth, limitStrict, limitLoose });

  // Картинки сайта: логотип, иконка вкладки, превью ссылки (только папка public/assets, только картинки)
  const ASSETS_DIR = path.join(__dirname, '..', 'public', 'assets');
  app.get('/assets/:file', limitLoose, (req, res) => {
    const f = String(req.params.file || '');
    if (!/^[a-z0-9-]+\.(png|jpe?g|webp|svg|ico)$/i.test(f)) return res.status(404).json({ error: 'not_found' });
    res.set('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.join(ASSETS_DIR, f), err => { if (err && !res.headersSent) res.status(404).json({ error: 'not_found' }); });
  });
  app.get('/favicon.ico', (req, res) => res.redirect(301, '/assets/favicon.png'));

  // Сам сайт
  if (siteHtml) {
    // Страница собирается с актуальным содержимым из центральной базы (пересборка при новой версии или после сохранения)
    const currentPage = () => {
      if (!content) return siteHtml;
      const v = content.version();
      if (v !== page.v) { const st = content.get(); page.html = injectServerState(siteHtml, st); page.meta = st.content; page.v = v; }
      return page.html;
    };
    // Адрес сайта для полных ссылок в превью: PUBLIC_BASE_URL / SITE_URL, иначе адрес, по которому открыли страницу
    const baseFor = req => {
      if (cfg.siteUrl || cfg.publicBaseUrl) return cfg.siteUrl || cfg.publicBaseUrl;
      const host = (req.headers && req.headers.host) || '';
      return /^[a-z0-9.-]+(:\d+)?$/i.test(host) ? (req.protocol || 'https') + '://' + host : '';
    };
    const serveSite = (req, res) => {
      res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': SITE_CSP });
      const html = currentPage();
      res.send(injectMeta(html, page.meta || null, baseFor(req)));
    };
    app.get('/', serveSite);
    app.get('/index.html', serveSite);
  }

  app.use((req, res) => res.status(404).json({ error: 'not_found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err && (err.type === 'entity.too.large' || err.type === 'entity.parse.failed')) return res.status(400).json({ error: 'bad_request' });
    // Демо: в журнал (он хранится на диске Railway) попадает только тип ошибки, без текста и данных запроса
    if (minimalErrorLog) console.error('[error]', (err && (err.code || err.name)) || 'unknown');
    else console.error('[error]', err);
    res.status(500).json({ error: 'server_error' });
  });

  return app;
}

module.exports = { createApp };
