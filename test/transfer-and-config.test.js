'use strict';
// Банковский перевод (реквизиты в базе), проверка общей суммы, коды стран телефона, разбор переменных Railway для банков.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { makeConfig, configWarnings } = require('../src/config');
const { openDb } = require('../src/db');
const { upsertProducts } = require('../src/seed');
const { makeService, isValidPhone } = require('../src/service');
const { normalizeCard, normalizeAccount } = require('../src/bank-transfer');
const { makeStripe } = require('../src/payments/stripe');

const PHONE = '+995 555 11 22 33';
const VALID_IBAN = 'GE29NB0000000101904917';   // пример IBAN с верной контрольной суммой
const VALID_CARD = '4111 1111 1111 1111';      // тестовый номер, проходит проверку Луна

function setup(env = {}) {
  const cfg = makeConfig(env);
  const db = openDb(':memory:');
  upsertProducts(db, [{ id: 1, price: 30, name: { ru: 'Сумка' } }, { id: 2, price: 12.5, name: { ru: 'Чай' } }]);
  const sent = [];
  const telegram = { enabled: true, newOrder: o => sent.push(['new', o.id]), paid() {}, failed() {}, refunded() {}, mismatch() {}, review() {}, chat() {} };
  const service = makeService({ db, cfg, payments: { enabledNames: () => [], get: () => null }, telegram });
  return { db, service, sent };
}
const order = (over = {}) => ({ customer: { name: 'Ника', phone: PHONE, address: 'Тбилиси, Руставели 1' }, items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }], method: 'courier', lang: 'ru', ...over });

test('реквизиты для перевода: проверка IBAN и карты, сохранение в базе, флажок', () => {
  assert.equal(normalizeAccount('ge29 nb00 0000 0101 9049 17'), VALID_IBAN);
  assert.equal(normalizeAccount('GE29NB0000000101904918'), null, 'неверная контрольная сумма IBAN');
  assert.equal(normalizeAccount('счёт'), null);
  assert.equal(normalizeCard(VALID_CARD), '4111111111111111');
  assert.equal(normalizeCard('4111 1111 1111 1112'), null, 'Луна не сходится');
  assert.equal(normalizeCard('4111-abcd'), null);

  const t = setup();
  assert.deepEqual(t.service.publicMethods().offline, ['courier', 'cash'], 'по умолчанию перевод выключен');
  assert.throws(() => t.service.admin.saveBankTransfer({ enabled: true }), e => e.code === 'transfer_details_required');
  assert.throws(() => t.service.admin.saveBankTransfer({ enabled: true, cardNumber: '1234 5678' }), e => e.code === 'bad_card');
  const saved = t.service.admin.saveBankTransfer({ enabled: true, account: VALID_IBAN, recipient: 'ИП Гиорги', bankName: 'TBC Bank', cardNumber: VALID_CARD, note: 'Укажите номер заказа', cvv: '123', expiry: '12/30' });
  assert.equal(saved.enabled, true);
  assert.equal(saved.cardNumber, '4111111111111111');
  assert.ok(saved.updatedAt);
  const raw = t.db.prepare("SELECT value FROM shop_settings WHERE key = 'bank_transfer'").get().value;
  assert.ok(!/cvv|expiry|12\/30/.test(raw), 'срок действия и CVV не сохраняются');
  assert.deepEqual(t.service.publicMethods().offline, ['courier', 'cash', 'transfer']);
  // выключили — способ пропал, реквизиты сохранились
  t.service.admin.saveBankTransfer({ ...saved, enabled: false });
  assert.deepEqual(t.service.publicMethods().offline, ['courier', 'cash']);
  assert.equal(t.service.admin.bankTransfer().account, VALID_IBAN);
});

test('заказ банковским переводом: реквизиты только владельцу заказа, оплату подтверждает админ, при доставке не «оплачивается» сам', async () => {
  const t = setup();
  await assert.rejects(() => t.service.createOrder(order({ method: 'transfer' })), e => e.code === 'method_unavailable');
  t.service.admin.saveBankTransfer({ enabled: true, account: VALID_IBAN, recipient: 'ИП Гиорги', cardNumber: VALID_CARD });
  const r = await t.service.createOrder(order({ method: 'transfer' }));
  assert.equal(r.status, 'new');
  assert.equal(r.transfer.account, 'GE29 NB00 0000 0101 9049 17');
  assert.equal(r.transfer.cardNumber, '4111 1111 1111 1111');
  assert.ok(t.service.publicOrderStatus(r.orderId, PHONE).transfer, 'покупатель видит реквизиты в «Мои заказы»');
  assert.throws(() => t.service.publicOrderStatus(r.orderId, '+995 599 00 00 00'), e => e.status === 404, 'чужой телефон — ничего');
  t.service.admin.setStage(r.orderId, 'delivered');
  assert.equal(t.service.publicOrderStatus(r.orderId, PHONE).paid, false, 'перевод не считается оплаченным автоматически');
  assert.equal(t.service.admin.markPaid(r.orderId).paid, true);
  assert.equal(t.service.publicOrderStatus(r.orderId, PHONE).transfer, null, 'после оплаты реквизиты больше не показываются');
});

test('сервер проверяет общую сумму: расчёт по ценам базы и сверка с суммой из корзины', async () => {
  const t = setup();
  const ok = await t.service.createOrder(order({ expectedTotalTetri: 7250 })); // 30*2 + 12.5 = 72.50 ₾
  assert.equal(ok.totalTetri, 7250);
  await assert.rejects(() => t.service.createOrder(order({ expectedTotalTetri: 100 })), e => e.status === 409 && e.code === 'total_mismatch');
  await assert.rejects(() => t.service.createOrder(order({ expectedTotalTetri: 'abc' })), e => e.code === 'bad_total');
  // цена из браузера игнорируется
  const r = await t.service.createOrder(order({ items: [{ id: 1, qty: 1, price: 0.01, priceTetri: 1 }], total: 1 }));
  assert.equal(r.totalTetri, 3000);
  // слишком большая сумма
  upsertProducts(t.db, [{ id: 1, price: 30000, name: { ru: 'Сумка' } }]);
  await assert.rejects(() => t.service.createOrder(order({ items: [{ id: 1, qty: 50 }] })), e => e.code === 'bad_total');
});

test('телефон с кодом страны: +995 — 9 цифр, +7 — 10 цифр, ручной ввод — 9–15 цифр', () => {
  for (const ok of ['+995 555 12 34 56', '+995555123456', '+7 912 345 67 89', '+77011234567', '+374 91 123456', '555123456', '+44 20 7946 0958']) assert.ok(isValidPhone(ok), ok);
  for (const bad of ['+995 555 12 34 5', '+995 555 12 34 567', '+7 912 345 67 8', '+7 912 345 67 890', '+7 abc']) assert.ok(!isValidPhone(bad), bad);
});

test('переменные Railway: кавычки и пробелы убираются, опечатки в именах видны, ключ BOG без заголовков принимается', () => {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const bare = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const cfg = makeConfig({
    PUBLIC_BASE_URL: ' "https://shop.up.railway.app/" ',
    STRIPE_SECRET_KEY: '"sk_test_abcdefghijklmnop1234"', STRIPE_WEBHOOK_SECRET: "'whsec_abcdefghijklmnop'",
    TBC_API_KEY: ' key ', TBC_CLIENT_ID: '"id"', TBC_CLIENT_SECRET: 'sec\n',
    BOG_CLIENT_ID: 'bogid', BOG_CLIENT_SECRET: 'bogsec', BOG_CALLBACK_PUBLIC_KEY: bare,
    STRIPE_SECRET: 'oops', tbc_api_key: 'x'
  });
  assert.equal(cfg.publicBaseUrl, 'https://shop.up.railway.app');
  assert.equal(cfg.stripe.secretKey, 'sk_test_abcdefghijklmnop1234');
  assert.equal(cfg.stripe.enabled, true, 'ключ в кавычках больше не отключает Stripe');
  assert.equal(cfg.stripe.webhookSecret, 'whsec_abcdefghijklmnop');
  assert.deepEqual([cfg.tbc.apiKey, cfg.tbc.clientId, cfg.tbc.clientSecret, cfg.tbc.enabled], ['key', 'id', 'sec', true]);
  assert.equal(cfg.bog.enabled, true);
  assert.equal(cfg.bog.publicKeyError, '');
  assert.ok(crypto.createPublicKey(cfg.bog.publicKey), 'голый base64 превращён в PEM');
  assert.deepEqual(cfg.unknownPaymentVars.sort(), ['STRIPE_SECRET', 'tbc_api_key']);
  assert.ok(configWarnings(cfg).some(w => w.includes('STRIPE_SECRET')));

  const broken = makeConfig({ PUBLIC_BASE_URL: 'https://a.b', BOG_CLIENT_ID: 'i', BOG_CLIENT_SECRET: 's', BOG_CALLBACK_PUBLIC_KEY: 'not a key', STRIPE_SECRET_KEY: 'sk_live_abcdefghijklmnop1234', STRIPE_WEBHOOK_SECRET: 'sk_live_wrong' });
  assert.equal(broken.bog.publicKey, '', 'неверный ключ не отклоняет настоящие callback');
  assert.ok(broken.bog.publicKeyError);
  assert.equal(broken.stripe.webhookSecretLooksValid, false);
  const t = makeService({ db: openDb(':memory:'), cfg: broken, payments: { enabledNames: () => ['bog'], get: n => ({ enabled: n !== 'tbc' }) }, telegram: {} });
  const g = t.admin.paymentsStatus().gateways;
  assert.ok(g.find(x => x.name === 'bog').warnings.some(w => w.includes('не распознан')));
  assert.ok(g.find(x => x.name === 'stripe').warnings.some(w => w.includes('whsec_')));
});

test('Stripe получает в точности серверную сумму заказа (line_items в тетри, валюта GEL)', async () => {
  const cfg = makeConfig({ PUBLIC_BASE_URL: 'https://api.x', STRIPE_SECRET_KEY: 'sk_test_abcdefghijklmnop1234', STRIPE_API_BASE: 'https://stripe.test' });
  let form = null;
  const orig = global.fetch;
  global.fetch = async (url, opts) => { form = new URLSearchParams(opts.body); return { ok: true, json: async () => ({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }) }; };
  try {
    await makeStripe(cfg).createPayment({ id: 'ORD-1', lang: 'ru', total_tetri: 7250, items: [{ id: 1, qty: 2, priceTetri: 3000, name: { ru: 'Сумка' } }, { id: 2, qty: 1, priceTetri: 1250, name: { ru: 'Чай' } }] });
  } finally { global.fetch = orig; }
  let sum = 0;
  for (let i = 0; form.has(`line_items[${i}][quantity]`); i++) {
    assert.equal(form.get(`line_items[${i}][price_data][currency]`), 'gel');
    sum += Number(form.get(`line_items[${i}][quantity]`)) * Number(form.get(`line_items[${i}][price_data][unit_amount]`));
  }
  assert.equal(sum, 7250);
});

test('числовые переменные Railway: 0 допустим, мусор → значение по умолчанию', () => {
  assert.deepEqual(makeConfig({ ORDER_MIN_INTERVAL_SEC: '0', ORDER_MAX_PER_10MIN: '10' }).orderGuard, { minIntervalSec: 0, maxPer10Min: 10 });
  assert.deepEqual(makeConfig({ ORDER_MIN_INTERVAL_SEC: 'abc', ORDER_MAX_PER_10MIN: '0' }).orderGuard, { minIntervalSec: 30, maxPer10Min: 1 });
  assert.deepEqual(makeConfig({}).orderGuard, { minIntervalSec: 30, maxPer10Min: 3 });
});
