'use strict';

// Последний поиск и список камер — по одному файлу на заказчика:
// data/scans/<id заказчика>.json (без заказчика — «none.json»).
//
// Зачем: список камер жил только в памяти сервера, и любой перезапуск или
// новый поиск стирал его вместе с открытыми карточками видео. Теперь камеры
// и находки привязаны к заказчику и меняются только новым поиском (или руками
// на вкладке «Камеры»). Хранится ровно один, последний поиск.
//
// Пароли камер сюда не пишем: общий логин лежит у заказчика, свой логин
// отдельной камеры, как и раньше, вводится заново.

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomicWrite');

const DATA_DIR = process.env.NET_DATA_DIR || path.join(__dirname, '..', 'data');
const DIR = path.join(DATA_DIR, 'scans');

// id заказчика — UUID, но в имя файла пускаем только безопасные символы
function fileOf(customerId) {
  const name = String(customerId || 'none').replace(/[^\w-]/g, '') || 'none';
  return path.join(DIR, `${name}.json`);
}

function load(customerId) {
  try {
    return JSON.parse(fs.readFileSync(fileOf(customerId), 'utf8'));
  } catch {
    return null;
  }
}

function write(customerId, data) {
  fs.mkdirSync(DIR, { recursive: true });
  writeFileAtomic(fileOf(customerId), JSON.stringify(data, null, 2));
}

/** Итог поиска: что нашли и какие камеры из этого получились. Заменяет прежний. */
function save(customerId, { range, complete, devices, cameras, duration_ms }) {
  write(customerId, { saved_at: new Date().toISOString(), range, complete, devices, cameras, duration_ms });
}

/** Только камеры (добавили руками, опознали, нашли каналы) — результат поиска не трогаем. */
function saveCameras(customerId, cameras) {
  const cur = load(customerId) || { saved_at: null, range: null, complete: false, devices: [] };
  write(customerId, { ...cur, cameras });
}

function remove(customerId) {
  try {
    fs.unlinkSync(fileOf(customerId));
  } catch {
    // файла могло и не быть
  }
}

module.exports = { load, save, saveCameras, remove };
