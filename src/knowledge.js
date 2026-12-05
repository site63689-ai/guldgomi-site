'use strict';
/**
 * Собирает базу знаний ИИ-помощника ТОЛЬКО из публичных данных сайта (белый список полей).
 * Всё, чего нет в списке ниже, попасть в базу знаний не может
 * (администраторы и PIN-коды, журнал безопасности, чаты, заказы, отзывы, токены, IBAN, шлюзы, ключи).
 *
 * Используется и скриптом `npm run build-knowledge` (статичный файл-запаска),
 * и сервером на лету (живые данные из админки, см. live-knowledge.js).
 */
const LANGS = [['ru', 'RU'], ['ka', 'KA'], ['en', 'EN']];

const oneLine = s => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const loc = (v, l) => (v && typeof v === 'object' ? oneLine(v[l]) : l === 'ru' ? oneLine(v) : '');
const langLines = (v, indent = '') => LANGS.map(([l, L]) => (loc(v, l) ? `${indent}- ${L}: ${loc(v, l)}` : '')).filter(Boolean).join('\n');

/** Собирает markdown из состояния сайта. */
function buildKnowledge(state, staticMd, methods = null) {
  const st = state && typeof state === 'object' ? state : {};
  const s = st.settings || {};
  const out = [];
  out.push('# База знаний магазина (только публичная информация с сайта)\n');

  out.push('## Магазин');
  out.push('Название: ' + (loc(s.siteName, 'ka') || loc(s.siteName, 'en') || loc(s.siteName, 'ru') || 'Онлайн-магазин'));
  if (st.story) {
    out.push('Слоган:\n' + langLines(st.story.title));
    out.push('Описание:\n' + langLines(st.story.subtitle));
  }

  out.push('\n## Контакты поддержки');
  if (oneLine(s.phone)) out.push(`- Телефон: ${oneLine(s.phone)}`);
  if (oneLine(s.email)) out.push(`- Email: ${oneLine(s.email)}`);

  if (s.showDelivery !== false) {
    out.push('\n## Доставка (тексты со страницы «Доставка»)');
    out.push('Краткая информация:\n' + langLines(s.bannerDesc));
    out.push('Зоны и сроки:\n' + langLines(s.delZone));
    out.push('Стоимость:\n' + langLines(s.delPrice));
  }

  out.push('\n## Способы оплаты, включённые в магазине');
  const pay = [];
  if (methods && typeof methods === 'object') {
    // реальные способы оплаты, которые сейчас видит покупатель в корзине
    const off = Array.isArray(methods.offline) ? methods.offline : [];
    const on = (Array.isArray(methods.online) ? methods.online : []).filter(g => !(s.payGateways && s.payGateways[g] === false));
    const GW = { tbc: 'TBC Bank', bog: 'Bank of Georgia', stripe: 'Stripe' };
    if (s.showPayCourier !== false && off.includes('courier')) pay.push('Курьеру (оплата при встрече)');
    if (s.showPayCash !== false && off.includes('cash')) pay.push('На месте');
    if (off.includes('transfer')) pay.push('Банковский перевод (реквизиты показываются после оформления заказа)');
    if (s.showPayCard !== false && on.length) pay.push('Онлайн-оплата картой: ' + on.map(g => GW[g] || g).join(', '));
    if (!pay.length) pay.push('Способы оплаты уточняйте у поддержки');
  } else {
    if (s.showPayCourier !== false) pay.push('Курьеру (оплата при встрече)');
    if (s.showPayCash !== false) pay.push('На месте');
    if (s.showPayCard !== false) pay.push('Онлайн-оплата картой через банк (если подключена; в корзине показываются только доступные способы)');
  }
  pay.forEach(p => out.push('- ' + p));

  const products = Array.isArray(st.products) ? st.products : [];
  out.push('\n## Каталог товаров (название — цена в ₾; наличие указано у каждого товара)');
  products.forEach(p => {
    if (!p || typeof p !== 'object') return;
    const price = Number(p.price);
    if (!Number.isFinite(price)) return;
    const title = loc(p.name, 'ka') || loc(p.name, 'en') || loc(p.name, 'ru');
    if (!title) return;
    out.push(`\n### ${title} — ${price} ₾`);
    out.push(langLines(p.name, 'Название ').replace(/^Название - /gm, 'Название '));
    out.push('Наличие: ' + (p.inStock === false ? 'нет в наличии (временно отсутствует, заказать сейчас нельзя)' : 'в наличии'));
    const SIZE_KIND = { clothing: 'одежды', pants: 'брюк/джинсов', shoes: 'обуви, EU', custom: 'свои' };
    if (SIZE_KIND[p.sizeType]) {
      const list = Array.isArray(p.sizes) ? p.sizes.map(oneLine).filter(Boolean) : [];
      out.push(`Размеры (${SIZE_KIND[p.sizeType]}) в наличии: ` + (list.length ? list.join(', ') : 'нет (ни одного размера сейчас нет в наличии)'));
      out.push('При заказе покупатель выбирает размер из имеющихся; других размеров нет.');
    }
    if (Array.isArray(p.fits) && p.fits.length) out.push('Крой / посадка на выбор: ' + p.fits.map(oneLine).join(', '));
    const desc = langLines(p.desc);
    if (desc) out.push('Описание:\n' + desc);
  });

  out.push('\n' + String(staticMd || '').trim() + '\n');
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

module.exports = { buildKnowledge };
