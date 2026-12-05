'use strict';
/**
 * Размеры и крой (посадка) товаров. Хранятся вместе с товаром (центральная база содержимого сайта),
 * покупатель выбирает только из того, что отметил админ.
 *
 *  sizeType — группа размеров товара: 'none' (размер не нужен) | 'clothing' | 'pants' | 'shoes' | 'custom' (только свои)
 *  sizes    — размеры в наличии: отмеченные стандартные + свои (например «S/M», «48»)
 *  fits     — варианты кроя/посадки на выбор покупателю (пусто — крой не выбирается)
 */
const SIZE_GRIDS = Object.freeze({
  clothing: Object.freeze(['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL']),
  pants: Object.freeze(['28', '30', '32', '34', '36', '38', 'XS', 'S', 'M', 'L', 'XL', 'XXL']),
  shoes: Object.freeze(['36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46']),
  custom: Object.freeze([])
});
const SIZE_TYPES = ['none', 'clothing', 'pants', 'shoes', 'custom'];
const FITS = Object.freeze(['Baggy', 'Slim', 'Regular', 'Oversize', 'Relaxed', 'Straight']);
const MAX_LABEL = 16;
const MAX_SIZES = 40;

// Свой размер: короткая строка без управляющих символов и символов разметки
function cleanLabel(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>"'`\\&]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
}
const same = (a, b) => a.toUpperCase() === b.toUpperCase();

/** Группа размеров и список размеров товара: стандартные — в порядке сетки, затем свои */
function cleanSizes(type, sizes) {
  const sizeType = SIZE_TYPES.includes(type) ? type : 'none';
  if (sizeType === 'none') return { sizeType, sizes: [] };
  const grid = SIZE_GRIDS[sizeType];
  const asked = (Array.isArray(sizes) ? sizes : []).map(cleanLabel).filter(Boolean);
  const std = grid.filter(g => asked.some(a => same(a, g)));
  const own = [];
  for (const a of asked) if (!grid.some(g => same(a, g)) && !own.some(o => same(o, a))) own.push(a);
  return { sizeType, sizes: [...std, ...own].slice(0, MAX_SIZES) };
}

/** Варианты кроя товара (только из стандартного списка, в его порядке) */
function cleanFits(fits) {
  const asked = (Array.isArray(fits) ? fits : []).map(cleanLabel);
  return FITS.filter(f => asked.some(a => same(a, f)));
}

/** Размер/крой из заказа: '' (не указан), строка или null (недопустимое значение) */
function cleanOrderOption(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (s.length > MAX_LABEL || /[\u0000-\u001f\u007f<>"'`\\&]/.test(s)) return null;
  return s;
}
const cleanOrderSize = cleanOrderOption;
/** Значение из списка товара без учёта регистра (возвращает написание из списка) или '' */
const pickOption = (list, v) => (Array.isArray(list) && v ? list.find(x => same(String(x), v)) || '' : '');

const SIZE_WORD = { ru: 'размер', ka: 'ზომა', en: 'size' };
const FIT_WORD = { ru: 'крой', ka: 'ჭრილი', en: 'fit' };
/** «Название (размер M, крой Slim)» — для банка и уведомлений */
const withSize = (name, size, lang = 'ru', fit = '') => {
  const parts = [];
  if (size) parts.push(`${SIZE_WORD[lang] || SIZE_WORD.ru} ${size}`);
  if (fit) parts.push(`${FIT_WORD[lang] || FIT_WORD.ru} ${fit}`);
  return parts.length ? `${name} (${parts.join(', ')})` : name;
};

module.exports = { SIZE_GRIDS, SIZE_TYPES, FITS, cleanLabel, cleanSizes, cleanFits, cleanOrderSize, cleanOrderOption, pickOption, withSize, SIZE_WORD, FIT_WORD };
