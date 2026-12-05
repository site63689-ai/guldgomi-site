'use strict';
// Подставляет адрес сервера в страницу сайта. Если PUBLIC_BASE_URL не задан, сайт и сервер на одном адресе —
// берём адрес, с которого открыта страница (window.location.origin), поэтому ассистент работает и без переменной.
const MARK = "const ASSISTANT_API_URL = '';";
function injectApiUrl(html, publicBaseUrl) {
  const value = publicBaseUrl ? JSON.stringify(publicBaseUrl) : 'window.location.origin';
  return html.replace(MARK, 'const ASSISTANT_API_URL = ' + value + ';');
}
// Текущее содержимое сайта из центральной базы вставляется прямо в страницу: витрина сразу показывает
// актуальный каталог и цены, без «вспышки» старых данных и без копии в памяти браузера
const STATE_MARK = '<script id="embeddedStateScript">';
function injectServerState(html, state) {
  if (!state || !state.content || !html.includes(STATE_MARK)) return html;
  const json = JSON.stringify({ v: state.v, content: state.content }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return html.replace(STATE_MARK, '<script id="serverStateScript">window.__SERVER_STATE__ = ' + json + ';</script>\n    ' + STATE_MARK);
}
// Облако (Supabase) для синхронизации чата поддержки — свой проект у каждого клиента, из переменных окружения
function injectCloud(html, url, key) {
  if (!url || !key) return html;
  // библиотека облака подключается только когда облако настроено (иначе лишний внешний запрос)
  return html.replace('<!--CLOUD_SDK-->', '<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>').replace("const SUPABASE_URL = '';", 'const SUPABASE_URL = ' + JSON.stringify(url) + ';')
    .replace("const SUPABASE_PUBLISHABLE_KEY = '';", 'const SUPABASE_PUBLISHABLE_KEY = ' + JSON.stringify(key) + ';');
}

// Заголовок и превью ссылки (Instagram, Facebook, WhatsApp, Telegram, Viber) — из текущих настроек магазина,
// по умолчанию на грузинском. Картинка превью — полный адрес (мессенджеры не понимают относительные ссылки).
const escAttr = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\s+/g, ' ').trim();
const pick = (o, lang) => (o && typeof o === 'object' ? (o[lang] || o.ka || o.en || o.ru || '') : String(o || ''));
const DEFAULT_DESC = 'ონლაინ მაღაზია: კატალოგი, კალათა და სწრაფი შეკვეთა. მიწოდება მთელ საქართველოში, გადახდა ბარათით, გადარიცხვით ან კურიერთან.';
function injectMeta(html, content, baseUrl, lang = 'ka') {
  const c = content || {};
  const st = c.settings || {};
  const name = pick(st.siteName, lang).trim();
  const tagline = pick(c.story && c.story.title, lang).trim();
  const title = name ? (tagline ? name + ' — ' + tagline : name) : '';
  const desc = (pick(c.story && c.story.subtitle, lang) || pick(st.bannerDesc, lang) || DEFAULT_DESC).slice(0, 300);
  let out = html;
  const setMeta = (re, value) => { if (value) out = out.replace(re, (m, a, b) => a + escAttr(value) + b); };
  if (title) {
    out = out.replace(/<title>[^<]*<\/title>/, '<title>' + escAttr(title) + '</title>');
    setMeta(/(<meta property="og:title" content=")[^"]*(")/, title);
    setMeta(/(<meta name="twitter:title" content=")[^"]*(")/, title);
  }
  if (name) setMeta(/(<meta property="og:site_name" content=")[^"]*(")/, name);
  setMeta(/(<meta name="description" content=")[^"]*(")/, desc);
  setMeta(/(<meta property="og:description" content=")[^"]*(")/, desc);
  setMeta(/(<meta name="twitter:description" content=")[^"]*(")/, desc);
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (base) {
    out = out.replace(/(<meta (?:property="og:image"|name="twitter:image") content=")\/assets\//g, '$1' + escAttr(base) + '/assets/');
    if (!/property="og:url"/.test(out)) out = out.replace('<meta property="og:type"', '<meta property="og:url" content="' + escAttr(base) + '/">\n    <meta property="og:type"');
  }
  return out;
}
module.exports = { injectApiUrl, injectServerState, injectCloud, injectMeta, MARK };
