'use strict';
const fs = require('node:fs');
const path = require('node:path');

/**
 * Режим работы с секретами:
 *   env   — все ключи и токены только в переменных окружения (Railway → Variables);
 *   panel — ключи вводятся в панели администратора и хранятся в базе в зашифрованном виде.
 * Значение берётся из переменной CONFIG_MODE, а если её нет — из файла config-mode.json в корне проекта.
 */
function readMode(env = process.env, file = path.join(__dirname, '..', 'config-mode.json')) {
  const fromEnv = String(env.CONFIG_MODE || '').trim().toLowerCase();
  if (fromEnv) {
    if (fromEnv !== 'env' && fromEnv !== 'panel') throw new Error(`CONFIG_MODE должен быть env или panel, а не "${fromEnv}"`);
    return fromEnv;
  }
  try {
    const m = String(JSON.parse(fs.readFileSync(file, 'utf8')).mode || '').toLowerCase();
    if (m === 'panel') return 'panel';
  } catch (e) { /* нет файла или он повреждён: безопасный режим по умолчанию */ }
  return 'env';
}

module.exports = { readMode };
