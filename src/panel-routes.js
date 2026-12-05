'use strict';
/**
 * Маршруты режима «панель»: первичная настройка, просмотр состояния ключей (без значений),
 * сохранение ключей, импорт из переменных окружения, смена мастер-пароля.
 * Каждый защищённый маршрут (кроме setup и mode) проходит requireAdmin, который проверяет мастер-пароль В КАЖДОМ запросе.
 */
const { SECRETS, GROUPS, BY_NAME } = require('./secrets/schema');
const { HttpError } = require('./util');

function registerPanelRoutes({ app, express, wrap, panel, requireAdmin, adminAuth, limitStrict, limitLoose }) {
  const { auth, store, runtime, env } = panel;
  const json = express.json({ limit: '20kb' });
  const stored = () => store.all();

  const view = () => {
    const have = stored();
    return {
      mode: 'panel',
      locked: store.locked,
      keySource: store.keySource,
      groups: GROUPS.map(g => ({ id: g.id, title: g.title, fields: SECRETS.filter(s => s.group === g.id).map(s => ({ name: s.name, label: s.label, hint: s.hint || '', multiline: !!s.multiline, set: Object.prototype.hasOwnProperty.call(have, s.name) })) })),
      summary: runtime.summary()
    };
  };
  const assertUnlocked = () => { if (store.locked) throw new HttpError(503, 'secrets_locked', 'Хранилище секретов заблокировано: ключ шифрования не подходит к данным. Верните прежний SECRETS_KEY или файл secrets.key'); };

  // Публично: нужен ли первичный ввод мастер-пароля (никаких секретов)
  app.get('/api/v1/admin/mode', limitLoose, (req, res) => res.json({ mode: 'panel', setupRequired: !store.hasMaster(), locked: store.locked }));

  app.post('/api/v1/admin/setup', limitStrict, json, wrap(async (req, res) => {
    assertUnlocked();
    const b = req.body || {};
    let r;
    try { r = await auth.setup(b.code, b.password, req.ip); }
    catch (e) { if (e.code === 'weak_password') return res.status(400).json({ error: 'weak_password', message: e.message }); throw e; }
    if (r.ok) return res.json({ ok: true });
    if (r.reason === 'already_done') return res.status(409).json({ error: 'already_done' });
    if (r.reason === 'locked') return res.status(429).json({ error: 'too_many_attempts', retryAfterSec: r.retryAfterSec });
    return res.status(403).json({ error: 'bad_code' });
  }));

  app.get('/api/v1/admin/secrets', adminAuth, requireAdmin, (req, res) => res.json(view()));

  app.put('/api/v1/admin/secrets', adminAuth, requireAdmin, json, wrap(async (req, res) => {
    assertUnlocked();
    const changes = req.body && req.body.changes;
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new HttpError(400, 'bad_request', 'Ожидается объект changes');
    let ops;
    try { ops = store.plan(changes); }
    catch (e) { if (e.code === 'bad_format' || e.code === 'unknown_secret') return res.status(400).json({ error: e.code, field: e.field || null, message: e.message }); throw e; }
    const warnings = [];
    if (ops.length) {
      // Новый ключ Groq проверяем ДО сохранения: ключ, который Groq не принимает, не должен заменить рабочий
      const next = { ...stored() };
      for (const [n, v] of ops) { if (v === null) delete next[n]; else next[n] = v; }
      const before = runtime.cfg.assistant, after = runtime.previewConfig(next).assistant;
      if (after.apiKey && after.apiKey !== before.apiKey) {
        const p = await runtime.probeAssistant(after);
        if (!p.ok && [400, 401, 403].includes(p.status)) return res.status(422).json({ error: 'ai_key_rejected', message: 'Groq не принял ключ. ' + (p.message || '') });
        if (!p.ok) warnings.push('Не удалось проверить ключ Groq прямо сейчас (' + (p.message || 'нет ответа') + '). Ключ сохранён, состояние смотрите на /api/assistant/health.');
      }
      store.commit(ops);
    }
    const r = runtime.reload();
    if (r.errors.length) warnings.push(...r.errors);
    res.json({ ok: true, saved: ops.map(o => o[0]), reloaded: r.changed, warnings, ...view() });
  }));

  // Перенос ключей из переменных окружения Railway в панель (чтобы не вводить заново)
  app.post('/api/v1/admin/secrets/import-env', adminAuth, requireAdmin, wrap(async (req, res) => {
    assertUnlocked();
    const have = stored(), changes = {}, skipped = [];
    for (const def of SECRETS) {
      const raw = env && env[def.name] ? String(env[def.name]) : '';
      if (!raw.trim() || have[def.name]) continue;
      changes[def.name] = raw;
    }
    const ok = {};
    for (const [n, v] of Object.entries(changes)) { try { store.plan({ [n]: v }); ok[n] = v; } catch (e) { skipped.push(n); } }
    const names = Object.keys(ok);
    if (names.length) { store.commit(store.plan(ok)); runtime.reload(); }
    res.json({ ok: true, imported: names, skipped, ...view() });
  }));

  // Проверка Telegram с сервера: токен и Chat ID берутся из хранилища, в ответе их нет
  app.post('/api/v1/admin/telegram/test', adminAuth, requireAdmin, wrap(async (req, res) => {
    if (!runtime.telegram.enabled) return res.status(409).json({ error: 'telegram_not_configured' });
    res.json({ ok: await runtime.telegram.send('🔔 Проверка: уведомления с сервера работают') });
  }));

  // Смена мастер-пароля (текущий уже проверен requireAdmin)
  app.post('/api/v1/admin/password', adminAuth, requireAdmin, json, wrap(async (req, res) => {
    assertUnlocked();
    try { await store.setMaster(req.body && req.body.newPassword); }
    catch (e) { if (e.code === 'weak_password') return res.status(400).json({ error: 'weak_password', message: e.message }); throw e; }
    res.json({ ok: true });
  }));
}

module.exports = { registerPanelRoutes };
