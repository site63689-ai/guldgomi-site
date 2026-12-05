'use strict';
/**
 * Центральное хранилище содержимого сайта (единый источник правды) в SQLite сервера:
 * каталог (товары, цены, описания, фото, наличие), публичные настройки (название, контакты, доставка,
 * способы оплаты), обложка и отзывы.
 *
 * - Браузеры больше не хранят и не «раздают» свою копию каталога: страница получает содержимое с сервера,
 *   а изменения админов приходят на сервер небольшими операциями (что изменилось) и сразу рассылаются всем
 *   открытым вкладкам (см. live-hub.js).
 * - Каждое изменение увеличивает номер версии. По номеру вкладка понимает, что ей нужно обновиться.
 * - Всё, что приходит из браузера, проходит через белый список полей: токены Telegram, ключи, IBAN, PIN-коды
 *   и журнал безопасности сюда попасть не могут.
 * - Каталог цен для расчёта суммы заказа (таблица products) обновляется здесь же автоматически.
 */
const { HttpError, nowIso } = require('./util');
const { upsertProducts } = require('./seed');
const { cleanSizes, cleanFits } = require('./sizes');

const SECTIONS = ['products', 'settings', 'story', 'reviews'];
const STAFF_SECTIONS = ['products', 'reviews']; // младшие администраторы: товары и отзывы, как в их вкладках
const MAX_DOC_BYTES = 60 * 1024 * 1024;
const MAX_PRODUCTS = 500, MAX_REVIEWS = 1000, MAX_PENDING_REVIEWS = 300, MAX_IMAGES = 12;

const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
function langObj(v, max) {
  if (v && typeof v === 'object') return { ru: str(v.ru, max), ka: str(v.ka, max), en: str(v.en, max) };
  const s = str(v, max);
  return { ru: s, ka: s, en: s };
}
const IMG_RE = /^(https?:\/\/[^\s"'<>]+|data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+)$/i;
const img = v => { const s = String(v == null ? '' : v); return s.length <= 4000000 && IMG_RE.test(s) ? s : null; };
const imgs = (a, max = MAX_IMAGES) => (Array.isArray(a) ? a : []).map(img).filter(Boolean).slice(0, max);

function cleanProduct(p) {
  if (!p || typeof p !== 'object') return null;
  const id = Number(p.id);
  const price = Number(p.price);
  if (!Number.isInteger(id) || id <= 0 || id > 1e9 || !Number.isFinite(price) || price < 0 || price > 100000) return null;
  const rating = Number(p.rating);
  return {
    id, price: Math.round(price * 100) / 100,
    name: langObj(p.name, 200), desc: langObj(p.desc, 3000), images: imgs(p.images),
    rating: Number.isFinite(rating) && rating >= 0 && rating <= 5 ? rating : 5,
    reviewsCount: Math.max(0, Math.min(1e6, Math.floor(Number(p.reviewsCount) || 0))),
    inStock: p.inStock !== false,
    // размерная сетка: 'none' | 'clothing' | 'pants' | 'shoes' | 'custom' и размеры, отмеченные админом как имеющиеся в наличии
    ...cleanSizes(p.sizeType, p.sizes),
    // крой / посадка на выбор покупателю (пусто — не выбирается)
    fits: cleanFits(p.fits)
  };
}

function cleanReview(r) {
  if (!r || typeof r !== 'object') return null;
  const id = Number(r.id);
  const rating = Number(r.rating);
  if (!Number.isFinite(id) || id <= 0 || !Number.isInteger(rating) || rating < 1 || rating > 5) return null;
  const author = str(r.author, 80).trim(), text = str(r.text, 1000).trim();
  if (!author || !text) return null;
  return { id, author, rating, text, approved: r.approved === true, verified: r.verified === true, ...(r.createdAt ? { createdAt: str(r.createdAt, 40) } : {}) };
}

// Публичные настройки: только эти ключи и только такого вида
const SETTING_RULES = {
  siteName: v => langObj(v, 120),
  logo: v => (v ? img(v) || '' : ''),
  phone: v => str(v, 60),
  email: v => str(v, 120),
  showDelivery: v => v !== false,
  showPayCard: v => v !== false,
  showPayCourier: v => v !== false,
  showPayCash: v => v !== false,
  gateway: v => (['none', 'tbc', 'bog', 'stripe'].includes(v) ? v : 'none'),
  payGateways: v => { const o = v && typeof v === 'object' ? v : {}; const r = {}; ['tbc', 'bog', 'stripe'].forEach(k => { if (k in o) r[k] = o[k] !== false; }); return r; },
  bannerDesc: v => langObj(v, 2000),
  delZone: v => langObj(v, 2000),
  delPrice: v => langObj(v, 2000)
};
const PUBLIC_SETTING_KEYS = Object.keys(SETTING_RULES);

function cleanSettings(s) {
  const src = s && typeof s === 'object' ? s : {};
  const out = {};
  for (const k of PUBLIC_SETTING_KEYS) out[k] = SETTING_RULES[k](src[k]);
  return out;
}
function cleanStory(s) {
  const src = s && typeof s === 'object' ? s : {};
  return { title: langObj(src.title, 300), subtitle: langObj(src.subtitle, 600), bgs: imgs(src.bgs) };
}

/** Приводит произвольное состояние сайта (из index.html или облака) к белому списку */
function cleanContent(state) {
  const st = state && typeof state === 'object' ? state : {};
  const seen = new Set();
  const products = (Array.isArray(st.products) ? st.products : []).map(cleanProduct).filter(p => p && !seen.has(p.id) && seen.add(p.id)).slice(0, MAX_PRODUCTS);
  const rseen = new Set();
  const reviews = (Array.isArray(st.reviews) ? st.reviews : []).map(cleanReview).filter(r => r && !rseen.has(r.id) && rseen.add(r.id)).slice(-MAX_REVIEWS);
  return { products, settings: cleanSettings(st.settings), story: cleanStory(st.story), reviews };
}

function makeContentStore(db, { onChange = () => {} } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS site_content (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at TEXT NOT NULL, source TEXT NOT NULL, doc TEXT NOT NULL)`);
  const qGet = db.prepare(`SELECT version, updated_at, source, doc FROM site_content WHERE id = 'main'`);
  const qPut = db.prepare(`INSERT INTO site_content (id, version, updated_at, source, doc) VALUES ('main', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at, source = excluded.source, doc = excluded.doc`);

  let cache = null; // { version, updatedAt, source, content }
  function load() {
    if (cache) return cache;
    const row = qGet.get();
    if (!row) return null;
    let content;
    try { content = cleanContent(JSON.parse(row.doc)); } catch (e) { content = cleanContent({}); }
    cache = { version: row.version, updatedAt: row.updated_at, source: row.source, content };
    return cache;
  }

  // Цены и наличие для расчёта суммы заказа — всегда из этого же каталога
  function syncPriceTable(products) {
    const priced = products.filter(p => p.price > 0).map(p => ({ id: p.id, price: p.price, name: p.name, inStock: p.inStock }));
    if (priced.length) upsertProducts(db, priced);
    else db.exec('UPDATE products SET active = 0');
  }

  function save(content, source, changed) {
    const doc = JSON.stringify(content);
    if (Buffer.byteLength(doc) > MAX_DOC_BYTES) throw new HttpError(413, 'content_too_large', 'Слишком много данных (уменьшите фото или используйте ссылки)');
    const prev = load();
    const version = (prev ? prev.version : 0) + 1;
    const updatedAt = nowIso();
    // Цены заказов и документ витрины — одной транзакцией: либо записано всё, либо ничего
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!changed || changed.includes('products')) syncPriceTable(content.products);
      qPut.run(version, updatedAt, source, doc);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch (x) { /* */ } cache = null; throw e; }
    // Проверочное чтение с диска: изменение действительно в базе, а не только в памяти процесса
    const check = qGet.get();
    if (!check || check.version !== version || check.doc !== doc) { cache = null; throw new HttpError(500, 'write_not_confirmed', 'Запись в базу не подтверждена'); }
    cache = { version, updatedAt, source, content };
    try { onChange({ version, sections: changed || SECTIONS }); } catch (e) { /* рассылка необязательна */ }
    return cache;
  }

  /** Первичное заполнение (из index.html или облака). Не трогает содержимое, которое уже меняли админы */
  function seed(state, source) {
    const cur = load();
    if (cur && !/^seed:/.test(cur.source)) return false;
    if (cur && cur.source === 'seed:cloud' && source === 'seed:embedded') return false;
    // Существующая установка: пока каталог не пришёл из облака, демо-цены из index.html не должны заменить рабочие цены заказов
    const hasPriced = db.prepare('SELECT COUNT(*) AS c FROM products WHERE active = 1').get().c > 0;
    save(cleanContent(state), source, source === 'seed:embedded' && hasPriced ? ['settings', 'story', 'reviews'] : null);
    return true;
  }

  function get(sections) {
    const cur = load();
    if (!cur) return { v: 0, updatedAt: null, content: null };
    const list = Array.isArray(sections) && sections.length ? sections.filter(s => SECTIONS.includes(s)) : SECTIONS;
    const content = {};
    for (const s of list) content[s] = cur.content[s];
    return { v: cur.version, updatedAt: cur.updatedAt, source: cur.source, content };
  }

  /**
   * Применяет изменения админа поверх ТЕКУЩЕГО содержимого (а не поверх копии из браузера):
   * два админа, правящие разные товары одновременно, не затирают друг друга.
   * ops: { products|reviews: { create:[], upsert:[], delete:[id] }, settings|story: { set:{key:value} } }
   */
  function applyOps(ops, scope = 'admin', who = '') {
    const o = ops && typeof ops === 'object' ? ops : {};
    const allowed = scope === 'staff' ? STAFF_SECTIONS : SECTIONS;
    const asked = Object.keys(o).filter(k => SECTIONS.includes(k));
    if (!asked.length) throw new HttpError(400, 'no_changes', 'Nothing to change');
    const denied = asked.filter(k => !allowed.includes(k));
    if (denied.length) throw new HttpError(403, 'section_forbidden', 'Недостаточно прав для раздела: ' + denied.join(', '));
    const cur = load() || { content: cleanContent({}) };
    const next = JSON.parse(JSON.stringify(cur.content));
    const idMap = {};
    const changed = [];

    for (const sec of ['products', 'reviews']) {
      const op = o[sec];
      if (!op) continue;
      const clean = sec === 'products' ? cleanProduct : cleanReview;
      const list = next[sec];
      const index = () => new Map(list.map((x, i) => [x.id, i]));
      let before = JSON.stringify(list);
      for (const id of (Array.isArray(op.delete) ? op.delete : []).slice(0, 1000)) {
        const i = index().get(Number(id));
        if (i !== undefined) list.splice(i, 1);
      }
      for (const raw of (Array.isArray(op.upsert) ? op.upsert : []).slice(0, 1000)) {
        const item = clean(raw);
        if (!item) throw new HttpError(400, 'bad_' + sec, 'Некорректные данные: ' + sec);
        const i = index().get(item.id);
        if (i === undefined) list.push(item); else list[i] = item;
      }
      for (const raw of (Array.isArray(op.create) ? op.create : []).slice(0, 1000)) {
        const item = clean(raw);
        if (!item) throw new HttpError(400, 'bad_' + sec, 'Некорректные данные: ' + sec);
        // два админа одновременно создали товар с одним номером — второму выдаём свободный номер
        if (index().has(item.id)) {
          const fresh = sec === 'products' ? list.reduce((m, x) => Math.max(m, x.id), 0) + 1 : Date.now() + Math.floor(Math.random() * 1000);
          idMap[sec] = Object.assign(idMap[sec] || {}, { [item.id]: fresh });
          item.id = fresh;
        }
        list.push(item);
      }
      if (sec === 'products' && list.length > MAX_PRODUCTS) throw new HttpError(400, 'too_many_products', 'Too many products');
      if (sec === 'reviews' && list.length > MAX_REVIEWS) list.splice(0, list.length - MAX_REVIEWS);
      if (JSON.stringify(list) !== before) changed.push(sec);
    }
    if (o.settings && o.settings.set && typeof o.settings.set === 'object') {
      const before = JSON.stringify(next.settings);
      for (const [k, v] of Object.entries(o.settings.set)) if (SETTING_RULES[k]) next.settings[k] = SETTING_RULES[k](v);
      if (JSON.stringify(next.settings) !== before) changed.push('settings');
    }
    if (o.story && o.story.set && typeof o.story.set === 'object') {
      const before = JSON.stringify(next.story);
      next.story = cleanStory({ ...next.story, ...Object.fromEntries(Object.entries(o.story.set).filter(([k]) => ['title', 'subtitle', 'bgs'].includes(k))) });
      if (JSON.stringify(next.story) !== before) changed.push('story');
    }
    if (!changed.length) { const c = get(); return { ...c, changed: [], idMap }; }
    const saved = save(next, scope + (who ? ':' + str(who, 60) : ''), changed);
    return { v: saved.version, updatedAt: saved.updatedAt, content: saved.content, changed, idMap };
  }

  /** Отзыв покупателя: сразу в общую базу, но виден на сайте только после одобрения */
  function addReview({ author, rating, text, verified }) {
    const cur = load() || { content: cleanContent({}) };
    const review = cleanReview({ id: Date.now() * 1000 + Math.floor(Math.random() * 1000), author, rating: Number(rating), text, approved: false, verified: !!verified, createdAt: nowIso() });
    if (!review) throw new HttpError(400, 'bad_review', 'Invalid review');
    const next = JSON.parse(JSON.stringify(cur.content));
    next.reviews.push(review);
    // защита от спама: неодобренных храним не больше MAX_PENDING_REVIEWS (самые старые уходят)
    const pending = next.reviews.filter(r => !r.approved);
    if (pending.length > MAX_PENDING_REVIEWS) {
      const drop = new Set(pending.slice(0, pending.length - MAX_PENDING_REVIEWS).map(r => r.id));
      next.reviews = next.reviews.filter(r => !drop.has(r.id));
    }
    if (next.reviews.length > MAX_REVIEWS) next.reviews.splice(0, next.reviews.length - MAX_REVIEWS);
    save(next, 'customer-review', ['reviews']);
    return review;
  }

  return { get, seed, applyOps, addReview, version: () => (load() ? load().version : 0), source: () => (load() ? load().source : null) };
}

module.exports = { makeContentStore, cleanContent, PUBLIC_SETTING_KEYS, SECTIONS, STAFF_SECTIONS };
