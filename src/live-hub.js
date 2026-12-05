'use strict';
/**
 * Мгновенные обновления для всех открытых вкладок (Server-Sent Events: встроено в браузеры и Node, без пакетов и платных сервисов).
 *
 * Канал GET /api/v1/events публичный, поэтому в нём НЕТ данных: только «что изменилось».
 *   event: hello   {v}                 — при подключении/переподключении: текущая версия содержимого
 *   event: state   {v, sections}       — изменился каталог/настройки/обложка/отзывы → вкладка забирает новые данные
 *   event: order   {h}                 — изменился заказ; h — хэш номера заказа (по нему покупатель узнаёт «свой» заказ,
 *                                         а посторонний не видит номера и не может их перебирать)
 *   event: config  {}                  — изменились способы оплаты (например, включили банковский перевод)
 * Сами данные вкладка берёт обычными запросами (заказы — только с телефоном или токеном администратора).
 *
 * Работает в одном экземпляре сервера (как и SQLite). Railway по умолчанию запускает один экземпляр.
 */
const crypto = require('node:crypto');

const orderHash = id => crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 16);

function makeHub({ maxClients = 3000, maxPerIp = 12, heartbeatMs = 25000, getVersion = () => 0 } = {}) {
  const clients = new Set();
  const perIp = new Map();
  const stats = { connected: 0, totalConnections: 0, sent: 0 };

  const timer = setInterval(() => { for (const c of clients) safeWrite(c, ': ping\n\n'); }, heartbeatMs);
  if (timer.unref) timer.unref();

  function drop(c) {
    if (!clients.delete(c)) return;
    const n = (perIp.get(c.ip) || 1) - 1;
    if (n > 0) perIp.set(c.ip, n); else perIp.delete(c.ip);
    stats.connected = clients.size;
  }
  function safeWrite(c, chunk) {
    try { c.res.write(chunk); } catch (e) { drop(c); }
  }
  const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  function handler(req, res) {
    const ip = req.ip || 'unknown';
    if (clients.size >= maxClients || (perIp.get(ip) || 0) >= maxPerIp) {
      res.status(503).json({ error: 'too_many_streams' });
      return;
    }
    res.status(200);
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    const c = { res, ip };
    clients.add(c);
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    stats.connected = clients.size; stats.totalConnections++;
    safeWrite(c, 'retry: 3000\n\n' + frame('hello', { v: getVersion() }));
    const done = () => drop(c);
    if (typeof req.on === 'function') { req.on('close', done); req.on('error', done); }
    if (typeof res.on === 'function') res.on('error', done);
  }

  function broadcast(event, data) {
    const chunk = frame(event, data || {});
    for (const c of clients) safeWrite(c, chunk);
    stats.sent++;
  }

  return {
    handler, broadcast, stats,
    stateChanged: ({ version, sections }) => broadcast('state', { v: version, sections }),
    orderChanged: id => broadcast('order', { h: orderHash(id) }),
    configChanged: () => broadcast('config', {}),
    close: () => { clearInterval(timer); for (const c of clients) { try { c.res.end(); } catch (e) { /* */ } } clients.clear(); }
  };
}

module.exports = { makeHub, orderHash };
