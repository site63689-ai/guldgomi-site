'use strict';
/** Какие секреты можно хранить в панели, как они называются в интерфейсе и как проверяются. */
const PRINTABLE = /^[\x21-\x7E]+$/;
const lenOk = (v, min, max) => v.length >= min && v.length <= max;

const SECRETS = [
  { name: 'GROQ_API_KEY', group: 'ai', label: 'Ключ Groq (ИИ-ассистент)', check: v => lenOk(v, 16, 300) && PRINTABLE.test(v), hint: 'Ключ с console.groq.com/keys (обычно начинается с gsk_), без пробелов' },
  { name: 'TBC_API_KEY', group: 'tbc', label: 'TBC: API Key', check: v => lenOk(v, 4, 300) && PRINTABLE.test(v) },
  { name: 'TBC_CLIENT_ID', group: 'tbc', label: 'TBC: Client ID', check: v => lenOk(v, 4, 300) && PRINTABLE.test(v) },
  { name: 'TBC_CLIENT_SECRET', group: 'tbc', label: 'TBC: Client Secret', check: v => lenOk(v, 4, 300) && PRINTABLE.test(v) },
  { name: 'BOG_CLIENT_ID', group: 'bog', label: 'Банк Грузии: Client ID', check: v => lenOk(v, 4, 300) && PRINTABLE.test(v) },
  { name: 'BOG_CLIENT_SECRET', group: 'bog', label: 'Банк Грузии: Client Secret', check: v => lenOk(v, 4, 300) && PRINTABLE.test(v) },
  { name: 'BOG_CALLBACK_PUBLIC_KEY', group: 'bog', label: 'Банк Грузии: публичный ключ подписи callback (PEM)', multiline: true,
    check: v => lenOk(v, 100, 4000) && /BEGIN PUBLIC KEY/.test(v) && /END PUBLIC KEY/.test(v), hint: 'Целиком, вместе со строками BEGIN/END PUBLIC KEY' },
  { name: 'STRIPE_SECRET_KEY', group: 'stripe', label: 'Stripe: секретный ключ', check: v => /^(sk|rk)_(live|test)_[A-Za-z0-9]{10,200}$/.test(v), hint: 'Секретный ключ sk_live_… или sk_test_… (публичный pk_… не подходит)' },
  { name: 'STRIPE_WEBHOOK_SECRET', group: 'stripe', label: 'Stripe: Signing secret вебхука', check: v => /^whsec_[A-Za-z0-9+\/=_-]{10,300}$/.test(v), hint: 'Начинается с whsec_' },
  { name: 'TELEGRAM_BOT_TOKEN', group: 'telegram', label: 'Telegram: токен бота', check: v => /^\d{6,12}:[A-Za-z0-9_-]{30,50}$/.test(v), hint: 'От @BotFather, вида 123456789:AA…' },
  { name: 'TELEGRAM_CHAT_ID', group: 'telegram', label: 'Telegram: Chat ID', check: v => /^(-?\d{5,20}|@[A-Za-z0-9_]{4,32})$/.test(v), hint: 'Число из @userinfobot' }
];
const BY_NAME = new Map(SECRETS.map(s => [s.name, s]));
const GROUPS = [
  { id: 'ai', title: 'ИИ-ассистент (Groq)' },
  { id: 'tbc', title: 'TBC Bank' },
  { id: 'bog', title: 'Банк Грузии' },
  { id: 'stripe', title: 'Stripe' },
  { id: 'telegram', title: 'Telegram-уведомления' }
];

/** Нормализует значение: обрезает пробелы, для PEM превращает литералы \n в переводы строк */
function normalize(def, raw) {
  let v = String(raw == null ? '' : raw).replace(/\r\n/g, '\n').trim();
  if (def.multiline) v = v.replace(/\\n/g, '\n');
  return v;
}

module.exports = { SECRETS, BY_NAME, GROUPS, normalize };
