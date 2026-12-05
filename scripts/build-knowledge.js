'use strict';
/**
 * Собирает knowledge/knowledge_base.md ТОЛЬКО из публичных данных сайта.
 *
 * Используется белый список полей: всё, чего нет в списке ниже, в базу знаний попасть не может
 * (администраторы и PIN-коды, журнал безопасности, чаты, заказы, отзывы, токены, IBAN, шлюзы, ключи).
 *
 * Использование:  npm run build-knowledge -- путь/к/index.html
 */
const fs = require('node:fs');
const path = require('node:path');

const { buildKnowledge } = require('../src/knowledge');

function loadState(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const m = raw.match(/<script id="embeddedStateScript">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('В файле не найден блок embeddedStateScript');
  return new Function(m[1] + ';return EMBEDDED_DEFAULT_STATE;')();
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error('Укажите файл: npm run build-knowledge -- index.html'); process.exit(1); }
  const staticMd = fs.readFileSync(path.join(__dirname, '..', 'knowledge', 'static_public.md'), 'utf8');
  const md = buildKnowledge(loadState(file), staticMd);
  const outFile = path.join(__dirname, '..', 'knowledge', 'knowledge_base.md');
  fs.writeFileSync(outFile, md);
  console.log('Готово:', outFile, `(${md.length} символов)`);
}

module.exports = { buildKnowledge, loadState };
