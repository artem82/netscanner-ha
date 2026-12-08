'use strict';

// Снифер (раздел «Снифер» в верхнем ряду): кто в сети куда подключается прямо сейчас.
// Это не перехват пакетов, а таблица соединений самого роутера Keenetic (`show ip conntrack`):
// устройство → адрес и порт назначения, протокол, байты в обе стороны, через какой канал ушло.
// Ничего на роутер не ставится и не пишется, на диск тоже ничего не сохраняется.
//
// Сессия: пока страница опрашивает (раз в 3 с), держим ОДИН вход — входить на каждый опрос значило бы
// 20 входов в минуту. Выходим по «Стоп» или сами через минуту без опроса: брошенная сессия висит
// на роутере до часа, а их число ограничено (см. logout в keenetic.js — так роутеры «уходили в себя»).

const dns = require('dns');
const keenetic = require('./keenetic');

const IDLE_MS = 60 * 1000;
const sessions = new Map(); // `${адрес}|${логин}` → { base, cookie, timer, via, clients, loadedAt }

const keyOf = (url, username) => `${String(url || '').trim()}|${username}`;

/**
 * Строка conntrack → соединение. Формат сверен на NC-3910 (5.2 Beta 4):
 * «TCP 6 src=A dst=B sport=1 dport=2 packets=N bytes=N src=B dst=NAT sport=2 dport=1 packets=N bytes=N [ASSURED] [FASTNAT] … mac=…»
 * Первая четвёрка — «туда» (от устройства), вторая — ответ. dst ответа — адрес, на который роутер
 * подменил отправителя (NAT): по нему видно канал (провайдер или конкретный WireGuard).
 */
function parseLine(line) {
  const proto = (line.match(/^\s*(\w+)/) || [])[1];
  const pairs = [...line.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]);
  const first = {};
  const reply = {};
  for (const [k, v] of pairs) {
    const into = first[k] === undefined ? first : reply[k] === undefined ? reply : null;
    if (into) into[k] = v;
  }
  if (!proto || !first.src || !first.dst) return null;
  return {
    proto,
    src: first.src,
    dst: first.dst,
    sport: Number(first.sport) || null,
    dport: Number(first.dport) || null,
    tx: Number(first.bytes) || 0, // от устройства
    rx: Number(reply.bytes) || 0, // к устройству
    nat: reply.dst || null,
    mac: first.mac || null,
    unreplied: /\[UNREPLIED\]/.test(line),
    fast: /\[FASTNAT\]/.test(line), // аппаратное ускорение: счётчик байт может отставать
  };
}

/** Адрес интерфейса → его подпись: «Подключение Ethernet», имя WireGuard и т. п. */
function channelsOf(interfaces) {
  const map = {};
  for (const v of Object.values(interfaces && typeof interfaces === 'object' ? interfaces : {})) {
    if (!v || !v.address) continue;
    map[v.address] = {
      name: String(v.description || '').trim() || v.id,
      vpn: /^(Wireguard|OpenVPN|L2TP|PPTP|SSTP|IPsec|Ipip|Gre|EoIP|Proxy)/i.test(v.type || ''),
      lan: v['security-level'] === 'private',
    };
  }
  return map;
}

// ---- Имена внешних адресов (обратный DNS) ----
// Кэш на всё время работы сервера; спрашиваем понемногу и в фоне — опрос их не ждёт,
// имя появится на следующем обновлении. Нет имени — остаётся IP.
const ptr = new Map(); // ip → имя | null
const ptrPending = new Set();
const resolver = new dns.promises.Resolver({ timeout: 1500, tries: 1 });
const PRIVATE = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|22[4-9]\.|2[3-5]\d\.)/;

function lookupNames(ips) {
  for (const ip of ips) {
    if (ptrPending.size >= 16) break;
    if (ptr.has(ip) || ptrPending.has(ip) || PRIVATE.test(ip) || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) continue;
    ptrPending.add(ip);
    resolver
      .reverse(ip)
      .then((names) => ptr.set(ip, names[0] || null))
      .catch(() => ptr.set(ip, null))
      .finally(() => ptrPending.delete(ip));
  }
}

function closeLater(key) {
  const s = sessions.get(key);
  if (!s) return;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => stop({ key }), IDLE_MS);
}

/** Сессия для опроса: живая — та же, нет — вход и разовое чтение интерфейсов и имён клиентов. */
async function session(params, key) {
  let s = sessions.get(key);
  if (s) return s;
  const { base, cookie } = await keenetic.connect(params);
  s = { base, cookie, timer: null, channels: {}, clients: {}, macIp: {}, vpn: [], vpnAt: 0 };
  sessions.set(key, s);
  try {
    s.channels = channelsOf(await keenetic.rci(base, cookie, 'show/interface'));
  } catch {
    // без подписей каналов — покажем адрес NAT как есть
  }
  try {
    const data = await keenetic.rci(base, cookie, 'show/ip/hotspot');
    const list = Array.isArray(data) ? data : data && Array.isArray(data.host) ? data.host : [];
    for (const h of list) {
      const name = String(h.name || h.hostname || '').trim();
      if (h.ip && name) s.clients[h.ip] = name;
      if (h.ip && h.mac) s.macIp[String(h.mac).toLowerCase()] = h.ip;
    }
  } catch {
    // без имён устройств — только адреса
  }
  return s;
}

/** Один опрос: таблица соединений роутера, разобранная. Сессия продлевается ещё на минуту. */
async function poll(params) {
  const key = keyOf(params.via === 'ext' ? params.url_ext : params.url || params.url_ext, params.username);
  let s = await session(params, key);
  let data;
  try {
    data = await keenetic.rci(s.base, s.cookie, 'show/ip/conntrack');
  } catch (err) {
    if (err.status !== 401) throw err;
    // Роутер закрыл сессию сам (простой, перезагрузка) — один повторный вход
    sessions.delete(key);
    clearTimeout(s.timer);
    s = await session(params, key);
    data = await keenetic.rci(s.base, s.cookie, 'show/ip/conntrack');
  }
  closeLater(key);

  const items = String((data && data.ipv4) || '')
    .split('\n')
    .map(parseLine)
    .filter((c) => c && !c.src.startsWith('127.'));
  for (const c of items) {
    const ch = c.nat && c.nat !== c.src ? s.channels[c.nat] : null;
    // nat совпадает с адресом устройства — роутер адрес не подменял: соединение внутри сети
    c.via = ch ? ch.name : c.nat && c.nat !== c.src ? c.nat : 'внутри сети';
    c.vpn = !!(ch && ch.vpn);
  }
  lookupNames([...new Set(items.map((c) => c.dst))]);
  const names = {};
  for (const c of items) if (ptr.get(c.dst)) names[c.dst] = ptr.get(c.dst);
  return {
    at: Date.now(),
    host: new URL(s.base).hostname,
    items,
    clients: s.clients,
    names,
    devices: await devicesOf(s),
    vpn: await vpnOf(s),
  };
}

const VPN_EVERY_MS = 10000;

/**
 * Кто подключён к VPN-серверу роутера. В `show ip hotspot` их нет: у VPN-клиента нет MAC, адрес — из своего
 * пула (например 192.168.5.x), поэтому телефон через L2TP не был виден в списке (сверено на NC-3910 30.11.2026).
 * L2TP/IPsec лежит в `show crypto map` (status.tunnel[]: clientaddress, username; внешний адрес — phase1.remote_addr),
 * PPTP/SSTP — в `show vpn-server`. Ищем объекты с clientaddress обходом: структура у прошивок плавает.
 * Подключения меняются редко — читаем раз в 10 с, а не каждый опрос.
 */
async function vpnOf(s) {
  if (Date.now() - s.vpnAt < VPN_EVERY_MS) return s.vpn;
  s.vpnAt = Date.now();
  s.vpn = await readVpn(s.base, s.cookie);
  return s.vpn;
}

async function readVpn(base, cookie) {
  const found = new Map();
  const walk = (o, ctx) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, ctx));
    const here = { ...ctx };
    if (o.phase1 && o.phase1.remote_addr) here.from = o.phase1.remote_addr;
    if (o.config && o.config.l2tp === 'yes') here.type = 'L2TP/IPsec';
    if (o.clientaddress) {
      found.set(o.clientaddress, {
        ip: String(o.clientaddress),
        user: String(o.username || o.user || '').trim(),
        type: String(o.type || o.protocol || here.type || 'VPN'),
        from: String(o.remote || o.endpoint || o['remote-address'] || here.from || ''),
        uptime: Number(o.uptime) || 0,
      });
      return;
    }
    for (const v of Object.values(o)) walk(v, here);
  };
  for (const [what, type] of [['show/crypto/map', 'IPsec'], ['show/vpn-server', 'VPN']]) {
    try {
      walk(await keenetic.rci(base, cookie, what), { type });
    } catch {
      // нет компонента (IPsec или VPN-сервер не установлен) — просто без этих подключений
    }
  }
  return [...found.values()];
}

/**
 * «Скан сети» снифера: список клиентов роутера (в сети и нет) и VPN-подключения — для выбора устройства.
 * Порты не перебирает: это не поиск с вкладки «Сканировать», а то, что роутер и так знает о своих клиентах.
 * Идёт наблюдение — берём его сессию; нет — вход, чтение, выход сразу (брошенные сессии вешали Keenetic).
 */
async function scan(params) {
  const key = keyOf(params.via === 'ext' ? params.url_ext : params.url || params.url_ext, params.username);
  const live = sessions.get(key);
  const { base, cookie } = live || (await keenetic.connect(params));
  try {
    const data = await keenetic.rci(base, cookie, 'show/ip/hotspot');
    const list = Array.isArray(data) ? data : data && Array.isArray(data.host) ? data.host : [];
    const devices = list
      .filter((h) => h.ip && h.ip !== '0.0.0.0')
      .map((h) => ({
        ip: String(h.ip),
        // name — имя, данное в роутере; hostname — что прислало само устройство
        name: String(h.name || '').trim() || String(h.hostname || '').trim(),
        mac: h.mac ? String(h.mac).toLowerCase() : '',
        active: h.active === true || h.active === 'true',
      }));
    return { at: Date.now(), host: new URL(base).hostname, devices, vpn: await readVpn(base, cookie) };
  } finally {
    if (!live) await keenetic.logout(base, cookie);
  }
}

/**
 * Счётчики байт по устройствам — то же, что «Монитор трафика → Топ устройств» в веб-интерфейсе роутера
 * (`show ip hotspot summary`, сверено на NC-3910). Берём байты, а не готовую скорость `sumspeed`: её единицы
 * со счётчиком не сошлись (похоже на среднее за длинное окно), поэтому скорость страница считает сама —
 * по приросту байт между опросами. Строка без MAC (`type: unregistered`) — все незарегистрированные разом.
 */
async function devicesOf(s) {
  try {
    const data = await keenetic.rci(s.base, s.cookie, 'show/ip/hotspot/summary?attribute=sumbytes');
    return (data && Array.isArray(data.host) ? data.host : []).map((h) => {
      const mac = h.mac ? String(h.mac).toLowerCase() : null;
      return {
        mac,
        ip: mac ? s.macIp[mac] || null : null,
        name: h.mac ? String(h.name || '').trim() || mac : 'Незарегистрированные устройства',
        active: h.active !== false,
        rx: Number(h.rxbytes) || 0, // к устройству
        tx: Number(h.txbytes) || 0, // от устройства
        sum: Number(h.sumbytes) || 0,
      };
    });
  } catch {
    return null; // старая прошивка без монитора трафика — только соединения
  }
}

/** «Стоп»: выход из сессии сразу, не дожидаясь минуты простоя. */
async function stop({ key, url, url_ext, via, username }) {
  const k = key || keyOf(via === 'ext' ? url_ext : url || url_ext, username);
  const s = sessions.get(k);
  if (!s) return { stopped: false };
  sessions.delete(k);
  clearTimeout(s.timer);
  await keenetic.logout(s.base, s.cookie);
  return { stopped: true };
}

/** При остановке сервера — выйти из всех сессий. */
async function stopAll() {
  await Promise.all([...sessions.keys()].map((key) => stop({ key })));
}

module.exports = { poll, scan, stop, stopAll, parseLine };
