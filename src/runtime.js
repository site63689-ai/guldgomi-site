'use strict';
/**
 * Рабочие компоненты сервера (платежи, Telegram, ИИ-ассистент) с «горячей» перезагрузкой.
 *
 * Режим env:   всё берётся из переменных окружения при запуске (как раньше), перезагрузка не используется.
 * Режим panel: секреты берутся из зашифрованного хранилища (переменные окружения для них игнорируются).
 *              После сохранения ключей в панели reload() пересобирает только то, что изменилось:
 *              ассистент не трогается, пока не менялись его настройки, а новый ассистент собирается ДО замены старого,
 *              поэтому сбой в настройках не оставит чат без работающего ассистента.
 */
const { makeConfig } = require('./config');
const { SECRETS } = require('./secrets/schema');

// Всё, что в режиме panel хранится в панели, а не в переменных окружения
const PANEL_ENV_NAMES = [...SECRETS.map(s => s.name), 'ADMIN_TOKEN', 'GROQ', 'GEMINI_API_KEY', 'GEMINI', 'ANTHROPIC_API_KEY'];

function makeRuntime({ env = process.env, mode = 'env', store = null, factories }) {
  const F = factories;
  if (mode === 'panel' && !store) throw new Error('runtime: для режима panel нужно хранилище секретов');

  function effectiveEnv(overrides) {
    if (mode !== 'panel') return env;
    const base = { ...env };
    for (const n of PANEL_ENV_NAMES) delete base[n];
    return { ...base, ...(overrides || store.all()) };
  }

  const cfg = makeConfig(effectiveEnv());
  const live = { payments: null, telegram: null, assistant: null };

  const buildPayments = () => { live.payments = F.makePayments(cfg, { bog: F.makeBog(cfg), tbc: F.makeTbc(cfg), stripe: F.makeStripe(cfg) }); };
  const buildTelegram = () => { live.telegram = F.makeTelegram(cfg); };
  buildPayments();
  buildTelegram();
  live.assistant = F.createAssistantFromConfig(cfg);

  // Постоянные «обёртки»: сервис и маршруты держат их, а внутри подменяются реальные объекты
  const payments = { pick: (...a) => live.payments.pick(...a), enabledNames: () => live.payments.enabledNames(), get: n => live.payments.get(n) };
  const telegram = new Proxy({}, { get: (_, prop) => live.telegram[prop] });

  const sig = c => JSON.stringify(c);

  /** Настройки, которые получились бы с этими значениями секретов (без применения) */
  function previewConfig(overrides) { return makeConfig(effectiveEnv(overrides)); }

  /** Применить текущее содержимое хранилища. Возвращает, какие компоненты пересобраны */
  function reload() {
    const next = makeConfig(effectiveEnv());
    const changed = {
      payments: ['bog', 'tbc', 'stripe'].some(k => sig(cfg[k]) !== sig(next[k])),
      telegram: sig(cfg.telegram) !== sig(next.telegram),
      assistant: sig(cfg.assistant) !== sig(next.assistant)
    };
    const errors = [];
    let newAssistant = live.assistant;
    if (changed.assistant) {
      try { newAssistant = F.createAssistantFromConfig({ ...cfg, assistant: next.assistant }); }
      catch (e) { errors.push('assistant: ' + e.message); changed.assistant = false; }
    }
    // Все проверки позади: подменяем настройки и компоненты
    if (changed.assistant) { cfg.assistant = next.assistant; live.assistant = newAssistant; if (newAssistant && newAssistant.selfCheck) newAssistant.selfCheck(); }
    if (changed.payments) { cfg.bog = next.bog; cfg.tbc = next.tbc; cfg.stripe = next.stripe; buildPayments(); }
    if (changed.telegram) { cfg.telegram = next.telegram; buildTelegram(); }
    return { changed, errors };
  }

  return {
    mode, cfg, payments, telegram, store,
    getAssistant: () => live.assistant,
    reload, previewConfig,
    probeAssistant: F.probeAssistantConfig,
    /** Сводка для панели (без значений секретов) */
    summary: () => ({
      assistant: !!live.assistant,
      banks: live.payments.enabledNames(),
      telegram: !!live.telegram.enabled
    }),
    start() { if (live.assistant && live.assistant.selfCheck) live.assistant.selfCheck(); }
  };
}

module.exports = { makeRuntime, PANEL_ENV_NAMES };
