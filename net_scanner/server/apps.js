'use strict';

// Программы для опознания: встроенные (справка + цвет) и свои пользователя.
//
// Встроенные вшиты в scan.js — там опознание идёт ОТВЕТОМ устройства, а не
// номером порта (8443 — и UniFi, и Hikvision). Поэтому здесь они только
// описаны для вкладки «Настройки»; менять можно лишь цвет полосы.
//
// Свои программы (Immich и т.п.) — «порт открыт, значит она тут»: ответ
// не проверяется. Это слабее встроенных, зато добавляется без правки кода.
// Хранятся в data/settings.json рядом с общим логином камер — тот же файл,
// поэтому читаем и пишем целиком, не трогая чужие ключи.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomic } = require('./atomicWrite');

// Папку данных задаёт настольная версия (NET_DATA_DIR): в установленной программе
// папка кода только для чтения. Без переменной — data/ рядом с кодом, как раньше
const DATA_DIR = process.env.NET_DATA_DIR || path.join(__dirname, '..', 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const NEUTRAL = '#2a2e36';

// id совпадает с `kind` в результате поиска — по нему фронт берёт цвет
const BUILTIN = [
  { id: 'homeassistant', name: 'Home Assistant', ports: '8123', how: 'ответ aiohttp или слово на странице, mDNS', color: '#2f4bc4' },
  { id: 'wb', name: 'Wiren Board', ports: '1883', how: 'паспорт контроллера из MQTT', color: '#3fb950' },
  { id: 'mqtt-auth', name: 'MQTT-брокер под паролем', ports: '1883', how: 'брокер требует пароль, паспорта нет', color: NEUTRAL },
  { id: 'mqtt', name: 'MQTT-брокер', ports: '1883', how: 'брокер без паспорта Wiren Board', color: NEUTRAL },
  { id: 'camera', name: 'Камера (Hikvision, Dahua, BAS-IP)', ports: '80, 554, 8000, 37777', how: 'ISAPI, magicBox, заголовок страницы', color: '#e5534b' },
  { id: 'router', name: 'Keenetic (роутер или точка доступа)', ports: '80', how: 'заголовок Ndm-Sysmode на 80: router или extender', color: '#2fb5a0' },
  { id: 'proxmox', name: 'Proxmox', ports: '8006', how: 'порт', color: '#e0a03e' },
  { id: 'unifi', name: 'UniFi OS', ports: '8443, 11443', how: 'порт, после проверки на камеру', color: '#4dc4ff' },
  { id: 'player', name: 'Музыкальный плеер (WiiM, Linkplay)', ports: '8443, 443', how: 'ответ /httpapi.asp?command=getStatusEx', color: NEUTRAL },
  { id: 'modbus', name: 'Modbus TCP', ports: '502, 503', how: 'порт', color: '#a266d9' },
  { id: 'frigate', name: 'Frigate', ports: '5000, 8971', how: '«Frigate» в заголовке страницы', color: '#2bb8a6' },
  { id: 'go2rtc', name: 'go2rtc', ports: '1984, 8554, 8555', how: 'JSON из /api с версией', color: '#2bb8a6' },
  { id: 'apple', name: 'Устройство Apple (Apple TV, Mac, HomePod)', ports: 'любые', how: 'MAC принадлежит Apple; только если хост ничем другим не опознан', color: NEUTRAL },
  { id: 'alive', name: 'Устройство в сети', ports: 'любые', how: 'ничего не опознано, но адрес отвечает на ping или виден в ARP', color: '#9acd32' },
  { id: 'ssh', name: 'SSH', ports: '22', how: 'порт; хост живой, но не опознан', color: NEUTRAL },
  { id: 'custom-port', name: 'Свой порт', ports: 'из поля «ещё порт»', how: 'порт', color: NEUTRAL },
];

// Вшитые правила по набору портов («метки»). В отличие от BUILTIN выше, это
// не опознание ответом, а порты — поэтому правятся (порты, совпадение, кнопка,
// цвет) и сбрасываются к заводским; удалить нельзя. Принтер: 80, 631 (IPP)
// и 8443 только вместе — по одному 80 или 8443 это камера, роутер или UniFi
const PRESETS = [
  // Synology: DSM 5000/5001, File Station 7000/7001, Drive 10002/10003 — вместе.
  // Один 5000 — это и Frigate, и AirPlay; набор из шести портов — только NAS.
  // Кнопка — на DSM по https (5001)
  { id: 'synology', name: 'Synology', ports: [5000, 5001, 7000, 7001, 10002, 10003], match: 'all', open_port: 5001, proto: 'https', color: '#a855f7' },
  { id: 'printer', name: 'Принтер', ports: [80, 631, 8443], match: 'all', open_port: 80, proto: 'http', color: '#14b8a6' },
];

const bad = (message) => Object.assign(new Error(message), { status: 400 });

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeSettings(s) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomic(SETTINGS_FILE, JSON.stringify(s, null, 2));
}

const isColor = (c) => /^#[0-9a-f]{6}$/i.test(String(c || ''));

/** Порты из «2283, 2284» или массива: целые 1–65535 без повторов. */
function parsePorts(value) {
  const parts = Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/);
  const ports = [];
  for (const raw of parts) {
    if (String(raw).trim() === '') continue;
    const p = Number(raw);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw bad(`Порт «${raw}» — нужно целое число от 1 до 65535`);
    if (!ports.includes(p)) ports.push(p);
  }
  if (!ports.length) throw bad('Укажите хотя бы один порт');
  if (ports.length > 8) throw bad('Не больше 8 портов у одной программы');
  return ports;
}

function cleanApp(body) {
  const name = String((body || {}).name || '').trim();
  if (!name) throw bad('Укажите название программы');
  if (name.length > 40) throw bad('Название — не длиннее 40 знаков');
  const color = isColor(body.color) ? body.color.toLowerCase() : '#f0a030';
  const proto = body.proto === 'https' ? 'https' : 'http';
  // all — программа тут, только если открыты ВСЕ порты (принтер: 80+631+8443);
  // any — достаточно одного (Immich: 2283)
  const match = body.match === 'all' ? 'all' : 'any';
  const ports = parsePorts(body.ports);
  // К какому порту ведёт «Открыть» — выбирает человек; пусто — кнопки нет
  const raw = body.open_port;
  const open_port = raw === null || raw === undefined || raw === '' || raw === 'none' ? null : Number(raw);
  if (open_port !== null && !ports.includes(open_port)) throw bad('Кнопка «Открыть» должна вести на один из портов программы');
  return { name, ports, color, proto, match, open_port };
}

// Записи, сохранённые до появления «порта кнопки» и «совпадения», дополняем:
// proto 'none' → кнопки нет; нет open_port → первый порт (так и открывалось)
function normalize(a) {
  const none = a.proto === 'none';
  return {
    ...a,
    proto: a.proto === 'https' ? 'https' : 'http',
    match: a.match === 'all' ? 'all' : 'any',
    open_port: none ? null : a.open_port === undefined ? a.ports[0] : a.open_port,
  };
}

function listCustom() {
  const s = readSettings();
  return Array.isArray(s.custom_apps) ? s.custom_apps.map(normalize) : [];
}

function presets() {
  const over = readSettings().preset_overrides || {};
  return PRESETS.map((p) => ({ ...p, ...(over[p.id] || {}), id: p.id, builtin: true, changed: !!over[p.id] }));
}

/** Все правила для поиска: вшитые метки, потом свои. */
function listRules() {
  return [...presets(), ...listCustom()];
}

function list() {
  const colors = readSettings().app_colors || {};
  return {
    builtin: BUILTIN.map((b) => ({
      ...b,
      default_color: b.color,
      color: isColor(colors[b.id]) ? colors[b.id] : b.color,
      changed: isColor(colors[b.id]) && colors[b.id].toLowerCase() !== b.color,
    })),
    presets: presets(),
    custom: listCustom(),
  };
}

/** Цвет встроенного вида; null — вернуть заводской. */
function setBuiltinColor(id, color) {
  if (!BUILTIN.some((b) => b.id === id)) throw Object.assign(new Error('Неизвестный вид'), { status: 404 });
  const s = readSettings();
  s.app_colors = s.app_colors || {};
  if (color === null) delete s.app_colors[id];
  else if (isColor(color)) s.app_colors[id] = color.toLowerCase();
  else throw bad('Цвет — вида #aabbcc');
  writeSettings(s);
}

function add(body) {
  const app = { id: crypto.randomBytes(4).toString('hex'), ...cleanApp(body) };
  const s = readSettings();
  s.custom_apps = [...listCustom(), app];
  writeSettings(s);
  return app;
}

function update(id, body) {
  const s = readSettings();
  if (PRESETS.some((p) => p.id === id)) {
    s.preset_overrides = { ...(s.preset_overrides || {}), [id]: cleanApp(body) };
    writeSettings(s);
    return;
  }
  const apps = listCustom();
  const i = apps.findIndex((a) => a.id === id);
  if (i < 0) throw Object.assign(new Error('Программа не найдена'), { status: 404 });
  apps[i] = { id, ...cleanApp(body) };
  s.custom_apps = apps;
  writeSettings(s);
  return apps[i];
}

/** Вернуть вшитую метку к заводским настройкам. */
function resetPreset(id) {
  const s = readSettings();
  if (s.preset_overrides) delete s.preset_overrides[id];
  writeSettings(s);
}

function remove(id) {
  if (PRESETS.some((p) => p.id === id)) throw bad('Вшитую метку удалить нельзя — только изменить или сбросить');
  const s = readSettings();
  s.custom_apps = listCustom().filter((a) => a.id !== id);
  writeSettings(s);
}

module.exports = { list, listCustom, listRules, setBuiltinColor, add, update, remove, resetPreset };
