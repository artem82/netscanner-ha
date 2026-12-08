'use strict';

// База «IP-приложения» (Настройки → «IP-приложения»): подсеть → название приложения
// (155.212.204.0/24 → Госуслуги). Снифер подписывает ими адреса назначения.
//
// Отдельная история, а не часть снифера (слово пользователя: «возможно, выделю в отдельное приложение»):
// свой модуль, своя папка данных `data/ip-apps/`, своё API. Снифер о файле не знает — только берёт список по API.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomic } = require('./atomicWrite');

const DATA_DIR = process.env.NET_DATA_DIR || path.join(__dirname, '..', 'data');
const DIR = path.join(DATA_DIR, 'ip-apps');
const FILE = path.join(DIR, 'apps.json');

// Подсети, которые пользователь прислал первыми (30.11.2026). Названия он впишет сам — не угадываем, чьи они
const SEED = process.env.NET_HA ? [] : ['155.212.204.0/24', '155.212.205.0/24', '213.59.253.0/24', '213.59.254.0/24', '178.248.235.0/24', '213.180.193.0/24'];

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `ip-${Date.now()}-${Math.random().toString(36).slice(2)}`);

function list() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { items: Array.isArray(data.items) ? data.items : [] };
  } catch (err) {
    if (err.code !== 'ENOENT') throw Object.assign(new Error(`Файл ${FILE} не читается: ${err.message}`), { status: 500 });
    // Первый запуск — стартовый список. Только когда файла нет совсем: испорченный не перезаписываем
    const items = SEED.map((cidr) => ({ id: newId(), cidr, name: '' }));
    save({ items });
    return { items };
  }
}

/**
 * Список целиком (как «UniFi» и «VPN»). Сохраняем и неверные подсети — человек ещё печатает,
 * а страница подсвечивает их красным и в снифере не учитывает. Чистим только тип и длину.
 */
function save(body) {
  if (!body || !Array.isArray(body.items)) throw Object.assign(new Error('Нужен список items'), { status: 400 });
  const items = body.items.slice(0, 5000).map((it) => ({
    id: String((it && it.id) || newId()).slice(0, 64),
    cidr: String((it && it.cidr) || '').trim().slice(0, 64),
    name: String((it && it.name) || '').slice(0, 200),
  }));
  fs.mkdirSync(DIR, { recursive: true });
  writeFileAtomic(FILE, JSON.stringify({ items }, null, 2));
  return { items };
}

module.exports = { list, save, FILE };
