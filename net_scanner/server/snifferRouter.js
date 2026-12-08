'use strict';

// Роутер снифера: адрес, логин, пароль — свои, не из заказчика.
// Слово пользователя 30.11.2026: «отделим снифер от заказчиков… чтобы снифер был самостоятельной единицей».
// Отдельный файл `data/sniffer/router.json`: заказчики, поиск и вкладка «Роутер» его не читают и не меняют.

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomicWrite');

const DATA_DIR = process.env.NET_DATA_DIR || path.join(__dirname, '..', 'data');
const DIR = path.join(DATA_DIR, 'sniffer');
const FILE = path.join(DIR, 'router.json');

const clean = (v, max = 300) => String(v == null ? '' : v).trim().slice(0, max);

function get() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { url: clean(data.url), username: clean(data.username), password: String(data.password || '') };
  } catch (err) {
    if (err.code !== 'ENOENT') throw Object.assign(new Error(`Файл ${FILE} не читается: ${err.message}`), { status: 500 });
    return { url: '', username: '', password: '' }; // ещё не заполняли
  }
}

/** Сохраняется только кнопкой «Сохранить» на странице (автосохранение пользователь не хочет). */
function save(body) {
  const out = { url: clean(body && body.url), username: clean(body && body.username), password: String((body && body.password) || '').slice(0, 300) };
  fs.mkdirSync(DIR, { recursive: true });
  writeFileAtomic(FILE, JSON.stringify(out, null, 2));
  return out;
}

module.exports = { get, save };
