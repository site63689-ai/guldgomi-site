'use strict';
/**
 * Вся бизнес-логика без привязки к Express (чтобы её можно было тестировать отдельно).
 * Цены всегда берутся из базы сервера — цифрам из браузера не доверяем.
 */
const crypto = require('node:crypto');
const { HttpError, clean, digits, nowIso } = require('./util');
const { analyzeMessage } = require('./analysis');
const { upsertProducts } = require('./seed');
const { makeBankTransfer } = require('./bank-transfer');
const { cleanOrderSize, cleanOrderOption, pickOption } = require('./sizes');

const LANGS = ['ru', 'ka', 'en'];
const OFFLINE_METHODS = ['courier', 'cash'];
// Банковский перевод: без онлайн-шлюза, доступен только если включён в админке и указаны реквизиты
const TRANSFER = 'transfer';
const isOfflineMethod = m => OFFLINE_METHODS.includes(m) || m === TRANSFER;
const ONLINE_METHODS = ['bog', 'tbc', 'stripe'];
// Этапы выполнения заказа (их отмечает владелец). Оплата хранится отдельно, в поле status.
const STAGES = ['new', 'confirmed', 'packing', 'shipped', 'delivered', 'cancelled'];
// Покупатель может сам отменить заказ только до передачи в доставку
const CUSTOMER_CANCEL_STAGES = ['new', 'confirmed', 'packing'];
const CUSTOMER_CANCEL_STATUSES = ['new', 'paid', 'pending_payment'];

// Телефон: только цифры, пробелы, скобки, дефисы, точки и «+» в начале; 9–15 цифр
function isValidPhone(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!/^\+?[\d\s().-]+$/.test(v)) return false;
  const n = v.replace(/\D/g, '').length;
  if (n < 9 || n > 15) return false;
  // Известные коды стран из выпадающего списка корзины: точная длина номера
  if (/^\+\s*9\s*9\s*5/.test(v)) return n === 12; // Грузия: +995 и 9 цифр
  if (/^\+\s*7/.test(v)) return n === 11;           // +7 (Россия, Казахстан): +7 и 10 цифр
  return true;
}
const MAX_QTY = 50;
const MAX_LINES = 30;
const MAX_TOTAL_TETRI = 10000000; // 100 000 ₾ — защита от ошибочных или подставных заказов

function makeService({ db, cfg, payments, telegram, live = null, onOrderEvent = null }) {
  const bank = makeBankTransfer(db);
  // Уведомление в Telegram, если такой метод есть (в тестах и старых версиях его может не быть)
  const tg = (name, ...args) => {
    try {
      if (!telegram) return;
      if (typeof telegram[name] === 'function') return telegram[name](...args);
      // Запасной вариант для старого объекта уведомлений: только напоминание о возврате денег
      if (name === 'refundNeeded' && typeof telegram.send === 'function') {
        const o = args[0];
        telegram.send(`↩️ <b>Требуется возврат средств: заказ ${o.id}</b>\nСумма ${(o.total_tetri / 100).toFixed(2)} ₾ (${o.provider || o.method}). Верните деньги покупателю в кабинете банка и подтвердите возврат в админке.`);
      }
    } catch (e) { /* уведомление необязательно */ }
  };
  const q = {
    product: db.prepare('SELECT * FROM products WHERE id = ? AND active = 1'),
    products: db.prepare('SELECT * FROM products WHERE active = 1 ORDER BY id'),
    orderById: db.prepare('SELECT * FROM orders WHERE id = ?'),
    orderByProvider: db.prepare('SELECT * FROM orders WHERE provider = ? AND provider_payment_id = ?'),
    insertOrder: db.prepare(`INSERT INTO orders (id, created_at, updated_at, customer_name, phone, address, lang, items_json, total_tetri, currency, method, status)
                             VALUES (@id, @now, @now, @name, @phone, @address, @lang, @items, @total, 'GEL', @method, @status)`),
    setProvider: db.prepare('UPDATE orders SET provider = ?, provider_payment_id = ?, updated_at = ? WHERE id = ?'),
    transition: db.prepare('UPDATE orders SET status = ?, updated_at = ?, paid_at = COALESCE(?, paid_at), note = COALESCE(?, note) WHERE id = ? AND status = ?'),
    setStatusAny: db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?'),
    setStage: db.prepare('UPDATE orders SET stage = ?, updated_at = ?, shipped_at = COALESCE(?, shipped_at), delivered_at = COALESCE(?, delivered_at) WHERE id = ?'),
    setTracking: db.prepare('UPDATE orders SET courier = ?, tracking_code = ?, tracking_url = ?, delivery_note = ?, updated_at = ? WHERE id = ?'),
    cancelInfo: db.prepare('UPDATE orders SET cancelled_at = ?, cancelled_by = ?, updated_at = ? WHERE id = ?'),
    uncancel: db.prepare(`UPDATE orders SET cancelled_at = NULL, cancelled_by = NULL, refund_state = CASE WHEN refund_state = 'pending' THEN NULL ELSE refund_state END, updated_at = ? WHERE id = ?`),
    refundPending: db.prepare(`UPDATE orders SET refund_state = 'pending', updated_at = ? WHERE id = ? AND refund_state IS NULL`),
    refundDone: db.prepare(`UPDATE orders SET refund_state = 'done', refund_confirmed_at = ?, status = CASE WHEN status = 'paid' THEN 'refunded' ELSE status END, updated_at = ? WHERE id = ?`),
    setNotified: db.prepare('UPDATE orders SET notified_at = ?, notified_by = ?, updated_at = ? WHERE id = ?'),
    staffOrders: db.prepare(`SELECT * FROM orders WHERE status NOT IN ('failed') ORDER BY created_at DESC LIMIT 150`),
    markPaidOffline: db.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, updated_at = ? WHERE id = ? AND status = 'new' AND provider IS NULL`),
    insertOrderEvent: db.prepare('INSERT INTO order_events (order_id, created_at, kind, detail) VALUES (?, ?, ?, ?)'),
    eventsByOrder: db.prepare('SELECT created_at, kind, detail FROM order_events WHERE order_id = ? ORDER BY id'),
    pending: db.prepare(`SELECT * FROM orders WHERE status = 'pending_payment' AND provider_payment_id IS NOT NULL AND created_at < ? AND created_at > ?`),
    orderByPhone: db.prepare('SELECT id, phone FROM orders'),
    insertReview: db.prepare('INSERT INTO reviews (created_at, author, rating, text, order_id, approved) VALUES (?, ?, ?, ?, ?, 0)'),
    approvedReviews: db.prepare('SELECT id, created_at, author, rating, text FROM reviews WHERE approved = 1 ORDER BY id DESC LIMIT 100'),
    allReviews: db.prepare('SELECT * FROM reviews ORDER BY id DESC LIMIT 500'),
    setReview: db.prepare('UPDATE reviews SET approved = ? WHERE id = ?'),
    insertMessage: db.prepare('INSERT INTO messages (created_at, text, lang, category, priority) VALUES (?, ?, ?, ?, ?)'),
    allMessages: db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT 500'),
    allOrders: db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 500'),
    insertEvent: db.prepare('INSERT INTO payment_events (created_at, provider, payload) VALUES (?, ?, ?)'),
    pruneEvents: db.prepare('DELETE FROM payment_events WHERE id NOT IN (SELECT id FROM payment_events ORDER BY id DESC LIMIT 5000)')
  };

  const parseItems = o => ({ ...o, items: JSON.parse(o.items_json) });

  function newOrderId() {
    for (let i = 0; i < 20; i++) {
      const id = 'ORD-' + crypto.randomInt(100000, 1000000);
      if (!q.orderById.get(id)) return id;
    }
    throw new HttpError(500, 'id_generation_failed');
  }

  function publicMethods() {
    return { online: payments.enabledNames(), offline: bank.available() ? [...OFFLINE_METHODS, TRANSFER] : OFFLINE_METHODS };
  }

  // Каждое изменение заказа записывается в историю и сразу сообщается открытым вкладкам (покупателю и админам)
  const addEvent = (orderId, kind, detail) => {
    q.insertOrderEvent.run(orderId, nowIso(), kind, detail == null ? null : JSON.stringify(detail));
    if (typeof onOrderEvent === 'function') { try { onOrderEvent(orderId, kind); } catch (e) { /* рассылка необязательна */ } }
  };

  /**
   * Одно понятное покупателю состояние: сначала проблемы с оплатой, потом отмена, потом этап выполнения.
   * Ключи совпадают с переводами на сайте (st_...).
   */
  function displayStatus(o) {
    if (o.refund_state === 'done') return 'cancelled_refunded';
    if (o.refund_state === 'pending') return 'cancelled_refund_pending';
    if (o.stage === 'cancelled' && o.status === 'pending_payment') return 'cancelled';
    if (['pending_payment', 'failed', 'review', 'refunded'].includes(o.status)) return o.status;
    if (o.stage === 'cancelled' || o.status === 'cancelled') return 'cancelled';
    if (o.stage === 'new' && o.status === 'paid') return 'paid';
    return o.stage || 'new';
  }

  function historyOf(orderId) {
    const out = [];
    for (const e of q.eventsByOrder.all(orderId)) {
      let d = null;
      try { d = e.detail ? JSON.parse(e.detail) : null; } catch (err) { /* ignore */ }
      if (e.kind === 'created') out.push({ key: 'new', at: e.created_at });
      else if (e.kind === 'stage' && d && d.to) out.push({ key: d.to, at: e.created_at, note: d.note || undefined, by: d.by || undefined });
      else if (['paid', 'failed', 'refunded', 'review'].includes(e.kind)) out.push({ key: e.kind, at: e.created_at });
      else if (e.kind === 'refund_pending') out.push({ key: 'cancelled_refund_pending', at: e.created_at });
      else if (e.kind === 'refund_confirmed') out.push({ key: 'cancelled_refunded', at: e.created_at });
      else if (e.kind === 'notified') out.push({ key: 'notified', at: e.created_at, by: (d && d.by) || undefined, internal: true });
    }
    return out;
  }

  const canCustomerCancel = o => CUSTOMER_CANCEL_STAGES.includes(o.stage) && CUSTOMER_CANCEL_STATUSES.includes(o.status) && !o.refund_state;

  // Заказ отменён: если деньги уже получены — помечаем «ожидает возврата средств» (возврат делает человек вручную)
  function afterCancel(orderId, by) {
    const o = q.orderById.get(orderId);
    const now = nowIso();
    q.cancelInfo.run(now, by, now, o.id);
    if (o.status === 'paid' && !o.refund_state) {
      if (q.refundPending.run(now, o.id).changes) { addEvent(o.id, 'refund_pending', { by }); tg('refundNeeded', o, by); }
    } else if (by === 'customer') tg('cancelled', o, by);
  }

  // ---------- Каталог ----------
  function listProducts() {
    return q.products.all().map(p => ({ id: p.id, priceTetri: p.price_tetri, inStock: p.in_stock !== 0, name: { ru: p.name_ru, ka: p.name_ka, en: p.name_en } }));
  }

  // ---------- Заказ ----------
  function validateOrderInput(body) {
    const b = body && typeof body === 'object' ? body : {};
    const c = b.customer && typeof b.customer === 'object' ? b.customer : {};
    const name = clean(c.name, 100);
    const phone = clean(c.phone, 30);
    const address = clean(c.address, 300);
    if (!name || !address) throw new HttpError(400, 'missing_fields', 'Name and address are required');
    if (!isValidPhone(phone)) throw new HttpError(400, 'bad_phone', 'Invalid phone number');
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > MAX_LINES) throw new HttpError(400, 'bad_items', 'Cart is empty or too large');
    // Позиции объединяются по «товар + размер + крой»: один товар разных размеров/кроя — отдельные строки заказа
    const merged = new Map();
    for (const it of b.items) {
      const id = Number(it && it.id);
      const qty = Number(it && it.qty);
      const size = cleanOrderSize(it && it.size);
      const fit = cleanOrderOption(it && it.fit);
      if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY || size === null || fit === null) throw new HttpError(400, 'bad_items', 'Invalid item');
      const key = id + '|' + size + '|' + fit;
      const prev = merged.get(key);
      merged.set(key, { id, size, fit, qty: Math.min((prev ? prev.qty : 0) + qty, MAX_QTY) });
    }
    const method = String(b.method || '').toLowerCase();
    if (![...OFFLINE_METHODS, TRANSFER, ...ONLINE_METHODS].includes(method)) throw new HttpError(400, 'bad_method', 'Unknown payment method');
    if (method === TRANSFER && !bank.available()) throw new HttpError(400, 'method_unavailable', 'This payment method is not available');
    const lang = LANGS.includes(b.lang) ? b.lang : 'ka';
    // Сумма, которую покупатель видел в корзине (в тетри). Необязательна; если прислана — должна совпасть с расчётом сервера
    let expectedTotal = null;
    if (b.expectedTotalTetri !== undefined && b.expectedTotalTetri !== null) {
      expectedTotal = Number(b.expectedTotalTetri);
      if (!Number.isInteger(expectedTotal) || expectedTotal < 0) throw new HttpError(400, 'bad_total', 'Invalid expected total');
    }
    return { name, phone, address, items: merged, method, lang, expectedTotal };
  }

  function methodDisabledByAdmin(method, s) {
    if (ONLINE_METHODS.includes(method)) return s.showPayCard === false || !!(s.payGateways && typeof s.payGateways === 'object' && s.payGateways[method] === false);
    if (method === 'courier') return s.showPayCourier === false;
    if (method === 'cash') return s.showPayCash === false;
    return false;
  }

  async function createOrder(body) {
    const v = validateOrderInput(body);

    // Наличие по живым данным админки (то же, что видит витрина); если облако недоступно — по каталогу сервера
    let liveProducts = null;
    let liveSettings = null;
    if (live && typeof live.getState === 'function') {
      try {
        const st = await live.getState();
        if (st && Array.isArray(st.products)) liveProducts = new Map(st.products.map(p => [Number(p && p.id), p]));
        if (st && st.settings && typeof st.settings === 'object') liveSettings = st.settings;
      } catch (e) { /* без облака */ }
    }
    // Способ оплаты, выключенный админом, нельзя использовать и прямым запросом к API (в обход корзины)
    if (liveSettings && methodDisabledByAdmin(v.method, liveSettings)) throw new HttpError(400, 'method_unavailable', 'This payment method is not available');

    // Цены и названия — только из базы
    const items = [];
    let total = 0;
    const lines = new Map();
    for (const { id, qty, size: askedSize, fit: askedFit } of v.items.values()) {
      const p = q.product.get(id);
      if (!p) throw new HttpError(400, 'unknown_product', `Product ${id} is not available`);
      const lp = liveProducts && liveProducts.get(id);
      if (p.in_stock === 0 || (lp && lp.inStock === false)) throw new HttpError(409, 'out_of_stock', `Product ${id} is out of stock`);
      // Размер: у товара с размерной сеткой обязателен и должен быть среди отмеченных админом; у товара без сетки — не нужен
      // Крой (посадка): если у товара есть варианты — обязателен и должен быть из них; иначе не нужен
      let size = askedSize;
      let fit = askedFit;
      if (lp) {
        const hasGrid = !!lp.sizeType && lp.sizeType !== 'none';
        if (hasGrid && !size) throw new HttpError(400, 'size_required', `Choose a size for product ${id}`);
        if (hasGrid) {
          const found = pickOption(lp.sizes, size);
          if (!found) throw new HttpError(409, 'size_unavailable', `Size ${size} of product ${id} is not available`);
          size = found;
        } else size = '';
        const fits = Array.isArray(lp.fits) ? lp.fits : [];
        if (fits.length) {
          if (!fit) throw new HttpError(400, 'fit_required', `Choose a fit for product ${id}`);
          const foundFit = pickOption(fits, fit);
          if (!foundFit) throw new HttpError(409, 'fit_unavailable', `Fit ${fit} of product ${id} is not available`);
          fit = foundFit;
        } else fit = '';
      }
      const key = id + '|' + size + '|' + fit;
      const line = lines.get(key);
      if (line) line.qty = Math.min(line.qty + qty, MAX_QTY);
      else lines.set(key, { id: p.id, qty, priceTetri: p.price_tetri, name: { ru: p.name_ru, ka: p.name_ka, en: p.name_en }, ...(size ? { size } : {}), ...(fit ? { fit } : {}) });
    }
    for (const it of lines.values()) { items.push(it); total += it.priceTetri * it.qty; }
    if (!Number.isInteger(total) || total <= 0) throw new HttpError(400, 'bad_total', 'Order total must be positive');
    if (total > MAX_TOTAL_TETRI) throw new HttpError(400, 'bad_total', 'Order total is too large');
    // Сумма считается только на сервере по ценам из базы. Если в корзине покупатель видел другую — заказ не создаём,
    // чтобы он не заплатил сумму, которую не видел (цены поменялись, пока была открыта корзина)
    if (v.expectedTotal !== null && v.expectedTotal !== total) throw new HttpError(409, 'total_mismatch', `Total changed: server ${total}, cart ${v.expectedTotal}`);

    const online = !isOfflineMethod(v.method);
    let provider = null;
    if (online) {
      provider = payments.get(v.method);
      if (!provider || !provider.enabled) throw new HttpError(400, 'method_unavailable', 'This payment method is not available');
    }

    const id = newOrderId();
    q.insertOrder.run({ id, now: nowIso(), name: v.name, phone: v.phone, address: v.address, lang: v.lang, items: JSON.stringify(items), total, method: v.method, status: online ? 'pending_payment' : 'new' });
    let order = parseItems(q.orderById.get(id));
    addEvent(id, 'created', { method: v.method });

    if (!online) {
      telegram.newOrder(order);
      if (v.method === TRANSFER) return { orderId: id, status: 'new', totalTetri: total, transfer: bank.publicDetails() };
      return { orderId: id, status: 'new', totalTetri: total };
    }

    try {
      const pay = await provider.createPayment(order);
      q.setProvider.run(provider.name, pay.paymentId, nowIso(), id);
      return { orderId: id, status: 'pending_payment', totalTetri: total, redirectUrl: pay.redirectUrl };
    } catch (e) {
      console.error(`[${provider.name}] createPayment failed for ${id}:`, e.message);
      q.setStatusAny.run('failed', nowIso(), id);
      throw new HttpError(502, 'payment_create_failed', 'Could not create the payment');
    }
  }

  // Публичный статус: нужен и номер заказа, и телефон (последние цифры), чтобы нельзя было перебирать чужие заказы
  function publicOrderStatus(id, phone) {
    const o = q.orderById.get(clean(id, 20));
    const pd = digits(phone);
    const od = o ? digits(o.phone) : '';
    if (!o || pd.length < 7 || !(od.endsWith(pd) || pd.endsWith(od))) throw new HttpError(404, 'not_found');
    const tracking = (o.courier || o.tracking_code || o.tracking_url || o.delivery_note)
      ? { courier: o.courier || '', code: o.tracking_code || '', url: o.tracking_url || '', note: o.delivery_note || '' } : null;
    // status — состояние оплаты (как раньше); display — то, что показываем покупателю; stage — этап выполнения
    return { orderId: o.id, status: o.status, display: displayStatus(o), stage: o.stage, paid: o.status === 'paid', method: o.method, totalTetri: o.total_tetri, tracking,
      canCancel: canCustomerCancel(o), cancelledAt: o.cancelled_at || null, refundConfirmedAt: o.refund_confirmed_at || null,
      // Реквизиты для перевода — только владельцу заказа (проверен телефон) и только пока заказ ждёт оплаты
      transfer: o.method === TRANSFER && o.status === 'new' && o.stage !== 'cancelled' ? bank.publicDetails() : null,
      history: historyOf(o.id).filter(h => !h.internal).map(h => ({ key: h.key, at: h.at })) };
  }

  // Страница банка возвращает покупателя на сайт раньше, чем придёт webhook, — поэтому при запросе статуса
  // неоплаченного заказа сразу спрашиваем банк (не чаще раза в 5 секунд на заказ)
  const lastRefresh = new Map();
  async function refreshOrderStatus(id, phone) {
    const pub = publicOrderStatus(id, phone);
    if (pub.status === 'pending_payment') {
      const o = q.orderById.get(pub.orderId);
      const last = lastRefresh.get(o.id) || 0;
      if (o.provider_payment_id && Date.now() - last > 5000) {
        lastRefresh.set(o.id, Date.now());
        if (lastRefresh.size > 2000) lastRefresh.clear();
        try { await reconcileOrder(o); } catch (e) { console.error('[refresh]', o.id, e.message); }
        return publicOrderStatus(id, phone);
      }
    }
    return pub;
  }

  // Покупатель подтверждает получение (только когда заказ уже передан в доставку)
  function customerReceived(id, phone) {
    const pub = publicOrderStatus(id, phone);
    const o = q.orderById.get(pub.orderId);
    if (o.stage !== 'shipped') throw new HttpError(409, 'not_shipped', 'The order has not been shipped yet');
    changeStage(o, 'delivered', 'customer', 'customer');
    return publicOrderStatus(id, phone);
  }

  // Покупатель отменяет заказ сам — только до передачи в доставку
  function customerCancel(id, phone) {
    const pub = publicOrderStatus(id, phone);
    const o = q.orderById.get(pub.orderId);
    if (!canCustomerCancel(o)) throw new HttpError(409, 'not_cancellable', 'The order can no longer be cancelled online');
    changeStage(o, 'cancelled', 'customer', 'customer', { allowUnpaid: true });
    return publicOrderStatus(id, phone);
  }

  // ---------- Этапы выполнения заказа ----------
  function changeStage(o, stage, note, by, opts = {}) {
    if (!STAGES.includes(stage)) throw new HttpError(400, 'bad_stage');
    // Покупатель может отменить и неоплаченный онлайн-заказ (ушёл со страницы банка или передумал)
    // (админ по-прежнему ждёт ответа банка: для него этот заказ «заморожен», как и раньше)
    const cancelUnpaid = stage === 'cancelled' && o.status === 'pending_payment' && opts.allowUnpaid === true;
    // Пока оплата не подтверждена банком, заказ не продвигаем — иначе можно отправить товар без денег
    if (!cancelUnpaid && (o.status === 'pending_payment' || o.status === 'review')) throw new HttpError(409, 'payment_not_final');
    if ((o.status === 'failed' || o.status === 'refunded') && stage !== 'cancelled') throw new HttpError(409, 'payment_invalid');
    if (o.stage === stage) return false;
    const now = nowIso();
    q.setStage.run(stage, now, stage === 'shipped' ? now : null, stage === 'delivered' ? now : null, o.id);
    // Оплата курьеру/на месте считается полученной, когда заказ вручён
    // (кроме банковского перевода: его владелец подтверждает вручную, когда деньги пришли на счёт)
    if (stage === 'delivered' && o.status === 'new' && !o.provider && OFFLINE_METHODS.includes(o.method) && q.markPaidOffline.run(now, now, o.id).changes) addEvent(o.id, 'paid', { provider: 'offline', auto: true });
    addEvent(o.id, 'stage', { from: o.stage, to: stage, note: clean(note, 200) || undefined, by: by || 'admin' });
    // Отмена оплаченного заказа → «ожидает возврата средств» + уведомление в Telegram. Деньги возвращаются вручную.
    if (stage === 'cancelled') afterCancel(o.id, by === 'customer' ? 'customer' : 'admin');
    else if (o.stage === 'cancelled') q.uncancel.run(now, o.id); // заказ вернули в работу: ожидание возврата снимается
    return true;
  }

  // ---------- Оплата: единая точка обработки результата ----------
  async function reconcileOrder(order) {
    const provider = payments.get(order.provider);
    if (!provider || !provider.enabled || !order.provider_payment_id) return null;
    const info = await provider.getStatus(order.provider_payment_id);
    return applyBankStatus(order, info);
  }

  function applyBankStatus(order, info) {
    const now = nowIso();
    if (info.status === 'paid') {
      // Платёж в банке должен относиться именно к этому заказу (банк возвращает наш номер заказа)
      const extId = info.externalOrderId == null ? '' : String(info.externalOrderId);
      if (extId && extId !== order.id) {
        const from = order.status === 'failed' ? 'failed' : 'pending_payment';
        const changed = q.transition.run('review', now, null, 'Order id mismatch: bank=' + clean(extId, 40), order.id, from).changes;
        if (changed) { addEvent(order.id, 'review', { bankOrder: clean(extId, 40) }); telegram.mismatch(order, 'order ' + clean(extId, 40)); }
        return 'review';
      }
      // Оплата пришла уже после того, как заказ был помечен «не оплачен» (сессия истекла, а банк всё же списал деньги):
      // такой платёж нельзя потерять — заказ переводится в «оплачен» (или «проверить», если сумма не совпала)
      const from = order.status === 'failed' ? 'failed' : 'pending_payment';
      const amountOk = info.amountTetri === order.total_tetri && (!info.currency || info.currency === 'GEL');
      if (!amountOk) {
        const changed = q.transition.run('review', now, null, 'Amount mismatch: bank=' + info.amountTetri + ' ' + info.currency, order.id, from).changes;
        if (changed) { addEvent(order.id, 'review', { bank: info.amountTetri }); telegram.mismatch(order, `${(info.amountTetri / 100).toFixed(2)} ${info.currency || ''}`); }
        return 'review';
      }
      // переход выполняется ровно один раз — повторный webhook не даст второго уведомления
      const changed = q.transition.run('paid', now, now, null, order.id, from).changes;
      if (changed) {
        addEvent(order.id, 'paid', { provider: order.provider, ...(from === 'failed' ? { late: true } : {}) });
        const fresh = q.orderById.get(order.id);
        telegram.paid(parseItems(fresh));
        // Оплата пришла уже после отмены заказа покупателем — деньги нужно вернуть
        if (fresh.stage === 'cancelled' && !fresh.refund_state && q.refundPending.run(now, fresh.id).changes) {
          addEvent(fresh.id, 'refund_pending', { by: fresh.cancelled_by || 'customer' });
          tg('refundNeeded', fresh, fresh.cancelled_by || 'customer');
        }
      }
      return 'paid';
    }
    if (info.status === 'failed') {
      const changed = q.transition.run('failed', now, null, null, order.id, 'pending_payment').changes;
      if (changed) { addEvent(order.id, 'failed'); telegram.failed(order); }
      return 'failed';
    }
    if (info.status === 'refunded') {
      const changed = q.transition.run('refunded', now, null, null, order.id, 'paid').changes;
      if (changed) { addEvent(order.id, 'refunded'); telegram.refunded(order); }
      return 'refunded';
    }
    return 'pending';
  }

  async function handleWebhook(providerName, rawBody, headers, ip) {
    const provider = payments.get(providerName);
    if (!provider || !provider.enabled) throw new HttpError(404, 'not_found');
    const evt = provider.parseWebhook(rawBody, headers, ip);
    if (!evt.signatureOk) {
      console.warn(`[${providerName}] webhook rejected: bad signature/ip`);
      throw new HttpError(401, 'bad_signature');
    }
    // В журнал попадают только проверенные (подписанные банком) уведомления: чужие запросы не засоряют базу
    q.insertEvent.run(nowIso(), providerName, rawBody.toString('utf8').slice(0, 4000));
    try { q.pruneEvents.run(); } catch (e) { /* журнал необязателен */ }
    if (evt.ignored) return { ok: true, ignored: true };
    if (!evt.paymentId) throw new HttpError(400, 'no_payment_id');
    const order = q.orderByProvider.get(providerName, evt.paymentId);
    if (!order) {
      console.warn(`[${providerName}] webhook for unknown payment ${evt.paymentId}`);
      return { ok: true, ignored: true }; // отвечаем 200, чтобы банк не слал повторы бесконечно
    }
    // Не верим содержимому callback — спрашиваем статус у банка напрямую
    const result = await reconcileOrder(order);
    return { ok: true, result };
  }

  async function reconcilePending() {
    const olderThan = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const newerThan = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    for (const o of q.pending.all(olderThan, newerThan)) {
      try { await reconcileOrder(o); } catch (e) { console.error('[reconcile]', o.id, e.message); }
    }
  }

  // ---------- Отзывы ----------
  function createReview(body) {
    const b = body && typeof body === 'object' ? body : {};
    const author = clean(b.author, 80);
    const text = clean(b.text, 1000);
    const rating = Number(b.rating);
    const ref = clean(b.orderRef, 40);
    if (!author || !text || !Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpError(400, 'bad_review');
    const rd = digits(ref);
    // Отзыв может оставить только тот, у кого есть заказ (по номеру заказа или телефону)
    const match = q.orderByPhone.all().find(o => o.id.toLowerCase() === ref.replace(/\s+/g, '').toLowerCase() || (rd.length >= 7 && digits(o.phone).length >= 7 && (digits(o.phone).endsWith(rd) || rd.endsWith(digits(o.phone)))));
    if (!match) throw new HttpError(403, 'not_a_buyer');
    const r = q.insertReview.run(nowIso(), author, rating, text, match.id);
    telegram.review({ author, rating, text, order_id: match.id });
    return { id: Number(r.lastInsertRowid), status: 'pending_moderation' };
  }

  // Отзыв в общую базу сайта: есть ли заказ с таким номером или телефоном (как в createReview)
  function buyerMatch(ref) {
    const r = clean(ref, 40);
    const rd = digits(r);
    const m = q.orderByPhone.all().find(o => o.id.toLowerCase() === r.replace(/\s+/g, '').toLowerCase() || (rd.length >= 7 && digits(o.phone).length >= 7 && (digits(o.phone).endsWith(rd) || rd.endsWith(digits(o.phone)))));
    return m ? m.id : null;
  }
  const notifyReview = r => tg('review', r);

  // ---------- Чат ----------
  function createChatMessage(body) {
    const b = body && typeof body === 'object' ? body : {};
    const text = clean(b.text, 1000);
    if (!text) throw new HttpError(400, 'empty_message');
    const lang = LANGS.includes(b.lang) ? b.lang : 'ka';
    const a = analyzeMessage(text);
    q.insertMessage.run(nowIso(), text, lang, a.category, a.priority);
    telegram.chat({ text, lang, ...a });
    return a;
  }

  // ---------- Админ ----------
  const findOrder = id => { const o = q.orderById.get(clean(id, 20)); if (!o) throw new HttpError(404, 'not_found'); return o; };

  function adminShape(o) {
    return {
      id: o.id, createdAt: o.created_at, updatedAt: o.updated_at, name: o.customer_name, phone: o.phone, address: o.address, lang: o.lang,
      items: JSON.parse(o.items_json), totalTetri: o.total_tetri, method: o.method, provider: o.provider || null,
      status: o.status, stage: o.stage, display: displayStatus(o), paid: o.status === 'paid', paidAt: o.paid_at || null,
      tracking: { courier: o.courier || '', code: o.tracking_code || '', url: o.tracking_url || '', note: o.delivery_note || '' },
      shippedAt: o.shipped_at || null, deliveredAt: o.delivered_at || null, note: o.note || '', history: historyOf(o.id),
      cancelledAt: o.cancelled_at || null, cancelledBy: o.cancelled_by || null, refundState: o.refund_state || null, refundConfirmedAt: o.refund_confirmed_at || null,
      // Возврат нужен: заказ отменён после оплаты (новые заказы — refund_state, старые отменённые оплаченные — по статусу)
      refundNeeded: o.refund_state === 'pending' || (o.stage === 'cancelled' && o.status === 'paid' && !o.refund_state),
      notifiedAt: o.notified_at || null, notifiedBy: o.notified_by || null
    };
  }

  // Короткая карточка для сотрудника (младший администратор): только то, что нужно, чтобы уведомить клиента
  function staffShape(o) {
    return { id: o.id, createdAt: o.created_at, name: o.customer_name, phone: o.phone, lang: o.lang, totalTetri: o.total_tetri, method: o.method,
      display: displayStatus(o), items: JSON.parse(o.items_json).map(i => ({ name: i.name, qty: i.qty, ...(i.size ? { size: i.size } : {}), ...(i.fit ? { fit: i.fit } : {}) })), notifiedAt: o.notified_at || null, notifiedBy: o.notified_by || null };
  }

  function markNotified(id, by) {
    const o = findOrder(id);
    const now = nowIso();
    const who = clean(by, 60) || 'admin';
    q.setNotified.run(now, who, now, o.id);
    addEvent(o.id, 'notified', { by: who });
    return q.orderById.get(o.id);
  }

  const safeHttpUrl = u => {
    const v = clean(u, 500);
    if (!v) return '';
    try { const x = new URL(v); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch (e) { return null; }
  };

  function gatewayInfo() {
    // Общие предупреждения по переменным Railway для шлюза: опечатки в именах и небезопасный адрес сервера
    const common = prefix => [
      ...((cfg.unknownPaymentVars || []).filter(k => k.toUpperCase().startsWith(prefix + '_')).length
        ? ['Сервер не читает переменные: ' + cfg.unknownPaymentVars.filter(k => k.toUpperCase().startsWith(prefix + '_')).join(', ') + ' — проверьте имя (верхний регистр, без опечаток; список в .env.example)'] : []),
      ...(cfg.publicBaseUrlInsecure ? ['PUBLIC_BASE_URL начинается не с https:// — банки не отправят уведомления об оплате на такой адрес'] : [])
    ];
    const url = cfg.publicBaseUrl;
    const urlMissing = cfg.publicBaseUrl && cfg.siteUrl ? [] : ['PUBLIC_BASE_URL'];
    const need = pairs => pairs.filter(([v]) => !v).map(([, n]) => n);
    const st = cfg.stripe;
    return [
      { name: 'tbc', label: 'TBC Bank', ready: payments.get('tbc').enabled, mode: null,
        missing: [...need([[cfg.tbc.apiKey, 'TBC_API_KEY'], [cfg.tbc.clientId, 'TBC_CLIENT_ID'], [cfg.tbc.clientSecret, 'TBC_CLIENT_SECRET']]), ...urlMissing],
        webhookUrl: url ? `${url}/api/v1/webhooks/tbc` : null, webhookWhere: 'Кабинет мерчанта TBC → Website Management → Callback', warnings: [...common('TBC')] },
      { name: 'bog', label: 'Bank of Georgia', ready: payments.get('bog').enabled, mode: null,
        missing: [...need([[cfg.bog.clientId, 'BOG_CLIENT_ID'], [cfg.bog.clientSecret, 'BOG_CLIENT_SECRET']]), ...urlMissing],
        webhookUrl: url ? `${url}/api/v1/webhooks/bog` : null, webhookWhere: 'Указывать в кабинете не нужно: сервер передаёт адрес в каждом платеже',
        warnings: [...common('BOG'), ...(cfg.bog.publicKeyError ? [cfg.bog.publicKeyError] : payments.get('bog').enabled && !cfg.bog.publicKey ? ['BOG_CALLBACK_PUBLIC_KEY не задан: подпись callback не проверяется (статус всё равно перепроверяется через API банка)'] : [])] },
      { name: 'stripe', label: 'Stripe', ready: payments.get('stripe').enabled, mode: st.keyLooksValid ? (/_live_/.test(st.secretKey) ? 'live' : 'test') : null,
        missing: [...(st.keyLooksValid ? [] : [st.secretKey ? 'STRIPE_SECRET_KEY (нужен секретный ключ sk_live_… или sk_test_…, а не публичный pk_…)' : 'STRIPE_SECRET_KEY']), ...urlMissing],
        webhookUrl: url ? `${url}/api/v1/webhooks/stripe` : null, webhookWhere: 'Stripe Dashboard → Developers → Webhooks → Add endpoint; события: checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, checkout.session.expired',
        warnings: [...common('STRIPE'), ...(st.keyLooksValid && !st.webhookSecret ? ['STRIPE_WEBHOOK_SECRET не задан: оплата подтвердится при возврате покупателя на сайт или в течение 5 минут'] : []),
          ...(st.webhookSecret && st.webhookSecretLooksValid === false ? ['STRIPE_WEBHOOK_SECRET должен начинаться с whsec_ (это секрет подписи из Developers → Webhooks, а не ключ API): сейчас все webhook Stripe будут отклонены, оплата подтвердится только сверкой'] : [])] }
    ];
  }

  const admin = {
    orders: () => q.allOrders.all().map(adminShape),
    reviews: () => q.allReviews.all(),
    messages: () => q.allMessages.all(),
    setReview(id, approved) { return q.setReview.run(approved ? 1 : 0, Number(id)).changes > 0; },
    setStage(id, stage, note) {
      const o = findOrder(id);
      changeStage(o, String(stage), note, 'admin');
      return adminShape(q.orderById.get(o.id));
    },
    // Старый маршрут /status: new | delivered | cancelled
    setOrderStatus(id, status) {
      if (!['new', 'delivered', 'cancelled'].includes(status)) throw new HttpError(400, 'bad_status');
      this.setStage(id, status);
      return true;
    },
    setTracking(id, body) {
      const o = findOrder(id);
      const b = body && typeof body === 'object' ? body : {};
      const url = safeHttpUrl(b.url);
      if (url === null) throw new HttpError(400, 'bad_url', 'Tracking link must start with http:// or https://');
      const t = { courier: clean(b.courier, 100), code: clean(b.code, 100), url, note: clean(b.note, 300) };
      q.setTracking.run(t.courier, t.code, t.url, t.note, nowIso(), o.id);
      addEvent(o.id, 'tracking', t);
      return adminShape(q.orderById.get(o.id));
    },
    // Оплата наличными/курьеру получена (для онлайн-оплаты статус ставит только банк)
    // Администратор вернул деньги вручную (в кабинете банка/шлюза) и подтверждает это на сайте. Автовозврата по API нет.
    confirmRefund(id) {
      const o = findOrder(id);
      const needed = o.stage === 'cancelled' && (o.refund_state === 'pending' || (o.status === 'paid' && !o.refund_state));
      if (!needed) throw new HttpError(409, 'refund_not_needed', 'This order does not need a refund');
      const now = nowIso();
      q.refundDone.run(now, now, o.id);
      addEvent(o.id, 'refund_confirmed', { by: 'admin' });
      tg('refundConfirmed', q.orderById.get(o.id));
      return adminShape(q.orderById.get(o.id));
    },
    notified(id, by) { return adminShape(markNotified(id, by || 'admin')); },
    markPaid(id) {
      const o = findOrder(id);
      if (o.provider || !isOfflineMethod(o.method)) throw new HttpError(409, 'not_offline', 'Online payments are confirmed by the bank only');
      const now = nowIso();
      if (!q.markPaidOffline.run(now, now, o.id).changes) throw new HttpError(409, 'already_paid');
      addEvent(o.id, 'paid', { provider: 'offline' });
      return adminShape(q.orderById.get(o.id));
    },
    bankTransfer: () => bank.get(),
    saveBankTransfer: body => bank.save(body),
    paymentsStatus: () => ({ baseUrl: cfg.publicBaseUrl || null, siteUrl: cfg.siteUrl || null, gateways: gatewayInfo() }),
    async checkPayment(name) {
      const p = payments.get(String(name));
      if (!p) throw new HttpError(404, 'not_found');
      if (!p.enabled) throw new HttpError(409, 'not_configured', 'Gateway keys are not set');
      try { return { ok: true, ...(await p.checkCredentials()) }; } catch (e) { return { ok: false, error: String(e.message).slice(0, 300) }; }
    },
    // Сайт присылает свой каталог: цены считает сервер, поэтому они должны совпадать с витриной
    syncProducts(list) {
      if (!Array.isArray(list) || !list.length || list.length > 500) throw new HttpError(400, 'bad_products');
      const norm = list.map(p => {
        const n = p && p.name && typeof p.name === 'object' ? p.name : {};
        return { id: Number(p && p.id), price: Number(p && p.price), inStock: !(p && p.inStock === false), name: { ru: clean(n.ru, 200), ka: clean(n.ka, 200), en: clean(n.en, 200) } };
      });
      if (norm.some(p => !Number.isInteger(p.id) || p.id <= 0 || !Number.isFinite(p.price) || p.price <= 0 || p.price > 100000)) throw new HttpError(400, 'bad_products', 'Each product needs a positive id and price');
      return { count: upsertProducts(db, norm), products: listProducts() };
    }
  };

  // Доступ сотрудника (STAFF_TOKEN): список заказов и отметка «клиент уведомлён», без смены этапов и денег
  const staff = {
    orders: () => q.staffOrders.all().map(staffShape),
    notified: (id, by) => staffShape(markNotified(id, by || 'staff'))
  };

  return { buyerMatch, notifyReview, listProducts, publicMethods, createOrder, publicOrderStatus, refreshOrderStatus, customerReceived, customerCancel, staff, handleWebhook, reconcilePending, createReview, createChatMessage, approvedReviews: () => q.approvedReviews.all(), admin };
}

module.exports = { makeService, isValidPhone };
