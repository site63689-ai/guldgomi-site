'use strict';
// Размеры (одежда, брюки/джинсы, обувь, свои) и крой/посадка — задаются у каждого товара отдельно.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { makeService } = require('../src/service');
const { makeContentStore, cleanContent } = require('../src/content-store');
const { cleanSizes, cleanFits, withSize, SIZE_GRIDS, FITS } = require('../src/sizes');
const { buildKnowledge } = require('../src/knowledge');
const { makeTelegram } = require('../src/telegram');

const PHONE = '+995 555 11 22 33';
const catalog = () => ({ products: [
  { id: 1, price: 20, name: { ru: 'Футболка', ka: 'მაისური' }, sizeType: 'clothing', sizes: ['s', 'M', 'S/M'], fits: ['oversize', 'Regular', 'Skinny'] },
  { id: 2, price: 90, name: { ru: 'Кеды', ka: 'კედები' }, sizeType: 'shoes', sizes: ['40', '41', '46'] },
  { id: 3, price: 60, name: { ru: 'Джинсы', ka: 'ჯინსი' }, sizeType: 'pants', sizes: ['30', '32', 'M'], fits: ['Baggy', 'Slim', 'Straight'] },
  { id: 4, price: 5, name: { ru: 'Сумка', ka: 'ჩანთა' } },
  { id: 5, price: 15, name: { ru: 'Шапка', ka: 'ქუდი' }, fits: ['Relaxed'] }
] });
const customer = { name: 'Ника', phone: PHONE, address: 'Тбилиси, ул. Руставели 1' };
function setup() {
  const db = openDb(':memory:');
  const store = makeContentStore(db);
  store.seed(catalog(), 'seed:embedded');
  const sent = [];
  const service = makeService({ db, cfg: makeConfig({}), payments: { enabledNames: () => [], get: () => null }, telegram: { newOrder: o => sent.push(o) }, live: { getState: async () => store.get(['products']).content } });
  return { service, sent };
}
const order = items => ({ customer, items, method: 'courier', lang: 'ru' });

test('сетки: одежда XS–XXXL, брюки 28–38 и XS–XXL, обувь EU 36–46; крой — 6 вариантов', () => {
  assert.deepEqual(SIZE_GRIDS.clothing, ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL']);
  assert.deepEqual(SIZE_GRIDS.pants, ['28', '30', '32', '34', '36', '38', 'XS', 'S', 'M', 'L', 'XL', 'XXL']);
  assert.deepEqual(SIZE_GRIDS.shoes, ['36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46']);
  assert.deepEqual(FITS, ['Baggy', 'Slim', 'Regular', 'Oversize', 'Relaxed', 'Straight']);
});

test('товар: стандартные размеры по порядку сетки, затем свои; крой только из списка; опасные символы убираются', () => {
  const c = cleanContent(catalog());
  assert.deepEqual(c.products[0].sizes, ['S', 'M', 'S/M']);
  assert.deepEqual(c.products[0].fits, ['Regular', 'Oversize']);
  assert.deepEqual(c.products[3], { ...c.products[3], sizeType: 'none', sizes: [], fits: [] });
  assert.deepEqual(cleanSizes('custom', ['<b>48</b>', '50', '48', '50']).sizes, ['b48/b', '50', '48']);
  assert.deepEqual(cleanSizes('hats', ['M']), { sizeType: 'none', sizes: [] });
  assert.deepEqual(cleanFits(['SLIM', 'x']), ['Slim']);
  assert.equal(withSize('Jeans', '32', 'en', 'Baggy'), 'Jeans (size 32, fit Baggy)');
});

test('заказ: размер и крой обязательны, только из отмеченных, попадают в заказ и уведомление', async () => {
  const { service, sent } = setup();
  await assert.rejects(() => service.createOrder(order([{ id: 1, qty: 1, fit: 'Regular' }])), e => e.code === 'size_required');
  await assert.rejects(() => service.createOrder(order([{ id: 1, qty: 1, size: 'L', fit: 'Regular' }])), e => e.code === 'size_unavailable');
  await assert.rejects(() => service.createOrder(order([{ id: 1, qty: 1, size: 'M' }])), e => e.code === 'fit_required');
  await assert.rejects(() => service.createOrder(order([{ id: 3, qty: 1, size: '32', fit: 'Regular' }])), e => e.code === 'fit_unavailable');
  await assert.rejects(() => service.createOrder(order([{ id: 1, qty: 1, size: '<x>', fit: 'Regular' }])), e => e.code === 'bad_items');
  const r = await service.createOrder(order([
    { id: 1, qty: 1, size: 'm', fit: 'oversize' }, { id: 1, qty: 1, size: 'M', fit: 'Oversize' }, { id: 1, qty: 1, size: 's/m', fit: 'Regular' },
    { id: 2, qty: 1, size: '46', fit: 'Slim' }, { id: 3, qty: 1, size: '32', fit: 'Baggy' }, { id: 4, qty: 1, size: 'XL' }, { id: 5, qty: 1, fit: 'Relaxed' }
  ]));
  const items = service.admin.orders().find(o => o.id === r.orderId).items;
  assert.deepEqual(items.map(i => [i.qty, i.size || '', i.fit || '']), [[2, 'M', 'Oversize'], [1, 'S/M', 'Regular'], [1, '46', ''], [1, '32', 'Baggy'], [1, '', ''], [1, '', 'Relaxed']]);
  assert.equal(r.totalTetri, (40 + 20 + 90 + 60 + 5 + 15) * 100);
  const tg = makeTelegram(makeConfig({ TELEGRAM_BOT_TOKEN: '1:x', TELEGRAM_CHAT_ID: '1', NOTIFY_LANG: 'ru' }));
  const msgs = []; const orig = global.fetch;
  global.fetch = async (u, o) => { msgs.push(JSON.parse(o.body).text); return { ok: true, json: async () => ({ ok: true }) }; };
  try { await tg.newOrder(sent[0]); } finally { global.fetch = orig; }
  assert.match(msgs[0], /<b>размер 32<\/b> — <b>крой Baggy<\/b>/);
});

test('ИИ-помощник знает размеры и варианты кроя', () => {
  const kb = buildKnowledge(cleanContent(catalog()), '');
  assert.match(kb, /Размеры \(одежды\) в наличии: S, M, S\/M/);
  assert.match(kb, /Размеры \(брюк\/джинсов\) в наличии: 30, 32, M/);
  assert.match(kb, /Размеры \(обуви, EU\) в наличии: 40, 41, 46/);
  assert.match(kb, /Крой \/ посадка на выбор: Baggy, Slim, Straight/);
});

test('страница: группы размеров и крой в админке, выбор у покупателя', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  for (const v of ['none', 'clothing', 'pants', 'shoes', 'custom']) assert.ok(html.includes(`name="prodSizeType" value="${v}"`), v);
  for (const id of ['prodSizeOwn', 'prodFitGrid', 'prodSizeGrid']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /function fitPickerHtml/);
  assert.ok(!html.includes('const hasSizes = () => false'));
});
