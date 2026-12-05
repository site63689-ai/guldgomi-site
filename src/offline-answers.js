'use strict';
/**
 * Ответы «по справке магазина» без обращения к ИИ.
 * Используются, только когда сервис ИИ (Google) перегружен или не ответил: покупатель всё равно получает
 * ответ на самые частые вопросы (доставка, оплата, товары и цены). Текст берётся из той же публичной базы знаний.
 */
const LANGS = ['ru', 'ka', 'en'];
const UP = { ru: 'RU', ka: 'KA', en: 'EN' };

const INTENTS = [
  ['returns', /возврат|вернуть деньг|верните деньг|вернуть заказ|отмен[аиуыеё]|отменить|refund|money back|\breturn|cancel|დაბრუნ|გაუქმ/i],
  ['delivery', /достав|курьер|самовывоз|shipping|deliver|courier|მიწოდ|კურიერ|გადმოგზავნ/i],
  ['payment', /оплат|карт[аойуе]|налич|платёж|платеж|payment|\bpay\b|card|cash|გადახდ|ბარათ|ნაღდი/i],
  ['products', /товар|цен[ауыё]|стоит|каталог|ассортимент|price|cost|product|catalog|what do you (have|sell)|ფას|პროდუქტ|რა ღირს/i]
];

const T = {
  intro: {
    ru: 'Сейчас ИИ-помощник перегружен, поэтому отвечаю по справке магазина.',
    ka: 'ახლა AI ასისტენტი გადატვირთულია, ამიტომ გპასუხობთ მაღაზიის ცნობარის მიხედვით.',
    en: 'The AI assistant is overloaded right now, so here is the answer from the shop reference.'
  },
  outro: {
    ru: 'Если нужно подробнее, нажмите «Позвать оператора».',
    ka: 'დეტალებისთვის დააჭირეთ „ოპერატორის გამოძახებას“.',
    en: 'For more details, press “Call operator”.'
  },
  payment: {
    ru: 'Оплатить заказ можно курьеру при получении, на месте, а также картой онлайн (TBC Bank, Банк Грузии, Stripe), если способ подключён. В корзине показываются только доступные способы. Данные карты вводятся на защищённой странице банка.',
    ka: 'შეკვეთის გადახდა შეიძლება კურიერთან მიღებისას, ადგილზე, ასევე ბარათით ონლაინ (TBC Bank, საქართველოს ბანკი, Stripe), თუ მეთოდი ჩართულია. კალათაში ჩანს მხოლოდ ხელმისაწვდომი მეთოდები. ბარათის მონაცემები იწერება ბანკის დაცულ გვერდზე.',
    en: 'You can pay the courier on delivery, pay on site, or pay online by card (TBC Bank, Bank of Georgia, Stripe) when that method is enabled. The cart shows only the available methods. Card details are entered on the bank’s secure page.'
  },
  products: { ru: 'Наши товары:', ka: 'ჩვენი პროდუქტები:', en: 'Our products:' },
  oos: { ru: 'нет в наличии', ka: 'არ არის მარაგში', en: 'out of stock' },
  sizes: { ru: 'размеры', ka: 'ზომები', en: 'sizes' },
  returns: {
    ru: 'Отменить заказ можно в разделе «Мои заказы» кнопкой «Отменить заказ и запросить возврат», пока заказ не передан в доставку. Если заказ был оплачен, он получит статус «Отменён — ожидает возврата средств», и сотрудник магазина вернёт деньги в ближайшее время. Если заказ уже в пути или получен, либо нужен возврат товара, откройте вкладку «Поддержка» и нажмите «Позвать оператора».',
    ka: 'შეკვეთის გაუქმება შეიძლება განყოფილებაში „ჩემი შეკვეთები“ ღილაკით „შეკვეთის გაუქმება და თანხის დაბრუნება“, სანამ შეკვეთა მიწოდებას არ გადაეცემა. თუ შეკვეთა გადახდილია, ის მიიღებს სტატუსს „გაუქმებულია — ელოდება თანხის დაბრუნებას“ და მაღაზიის თანამშრომელი მალე დაგიბრუნებთ თანხას. თუ შეკვეთა უკვე გზაშია ან მიღებულია, ან საჭიროა პროდუქტის დაბრუნება, გახსენით ჩანართი „მხარდაჭერა“ და დააჭირეთ „ოპერატორის მოხმობას“.',
    en: 'You can cancel an order in “My Orders” with the “Cancel order and request a refund” button while it has not been handed over for delivery. If the order was paid, it gets the status “Cancelled — awaiting refund” and a shop employee will return the money shortly. If the order is already on its way or delivered, or you want to return goods, open the “Support” tab and press “Call operator”.'
  }
};

function section(kb, title) {
  const i = kb.search(new RegExp('^## ' + title, 'm'));
  if (i < 0) return '';
  const rest = kb.slice(i + 3);
  const j = rest.search(/^## /m);
  return j < 0 ? rest : rest.slice(0, j);
}

// Строка вида "- RU: текст" под заголовком "Стоимость:" и т. п.
function langLine(block, heading, lang) {
  const i = block.indexOf(heading + ':');
  if (i < 0) return '';
  const after = block.slice(i + heading.length + 1);
  const end = after.search(/^[^\s-].*:\s*$/m);
  const part = end < 0 ? after : after.slice(0, end);
  const m = part.match(new RegExp('^- ' + UP[lang] + ':\\s*(.+)$', 'm'));
  return m ? m[1].trim() : '';
}

function makeOfflineAnswers(kb, contacts = '', opts = {}) {
  const delivery = section(kb, 'Доставка');
  const products = [];
  const re = /^### (.+?) — ([\d.,]+) ₾\s*$([\s\S]*?)(?=^### |^## |(?![\s\S]))/gm;
  let m;
  while ((m = re.exec(kb))) {
    const names = {};
    for (const l of LANGS) { const n = m[3].match(new RegExp('^Название ' + UP[l] + ':\\s*(.+)$', 'm')); names[l] = n ? n[1].trim() : m[1]; }
    const sz = m[3].match(/^Размеры \([^)]*\) в наличии:\s*(.+)$/m);
    products.push({ names, price: m[2], oos: /^Наличие:\s*нет в наличии/m.test(m[3]), sizes: sz && !/^нет/.test(sz[1]) ? sz[1].trim() : '' });
  }

  function body(intent, lang) {
    if (intent === 'delivery') {
      const parts = [langLine(delivery, 'Стоимость', lang), langLine(delivery, 'Зоны и сроки', lang) || langLine(delivery, 'Краткая информация', lang)].filter(Boolean);
      return parts.join('\n');
    }
    if (intent === 'payment') return T.payment[lang];
    if (intent === 'products') return products.length ? T.products[lang] + '\n' + products.map(p => `• ${p.names[lang]} — ${p.price} ₾${p.oos ? ' (' + T.oos[lang] + ')' : ''}${p.sizes && !p.oos ? ' — ' + T.sizes[lang] + ': ' + p.sizes : ''}`).join('\n') : '';
    if (intent === 'returns') return T.returns[lang];
    return '';
  }

  /** Возвращает ответ или null, если вопрос не про доставку, оплату или товары */
  function answer(text, lang = 'ka') {
    if (!LANGS.includes(lang)) lang = 'ka';
    const hit = INTENTS.find(([, rx]) => rx.test(text));
    if (!hit) return null;
    const b = body(hit[0], lang);
    if (!b) return null;
    // intro «ИИ перегружен…» — только когда настоящий ИИ недоступен; демо-ответчик его не показывает
    return [opts.intro === false ? '' : T.intro[lang], b, contacts, T.outro[lang]].filter(Boolean).join('\n\n');
  }
  return { answer };
}

module.exports = { makeOfflineAnswers };
