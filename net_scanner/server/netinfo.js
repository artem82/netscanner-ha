'use strict';

// MAC, производитель и имя найденного устройства — как в обычных сканерах сети.
//
// MAC берём из ARP-таблицы системы: поиск уже стучался на адрес по TCP, и система
// запомнила, кто на нём сидит. Это работает только в той же сети, что и сам
// компьютер. За роутером или VPN запись в ARP — это MAC роутера, поэтому для чужих
// подсетей MAC не отдаём совсем: MAC роутера вместо устройства был бы враньём.
//
// Производитель — по первым трём байтам MAC (OUI) из таблицы IEEE, лежит рядом
// (server/oui.json, MA-L), интернет не нужен.

const os = require('os');
const dns = require('dns');
const { execFile } = require('child_process');

let OUI = {};
try {
  OUI = require('./oui.json');
} catch {
  // Без таблицы поиск работает как раньше, просто без производителя
}

/** Подсети самой машины, у которых есть общий канал (ARP честный): «192.168.1» → true. */
function localSubnets() {
  const set = new Set();
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const a of addresses || []) {
      // Туннель (/32) — не общий канал: адреса за ним по ARP не видны
      if (a.family === 'IPv4' && !a.internal && a.netmask !== '255.255.255.255') {
        set.add(a.address.split('.').slice(0, 3).join('.'));
      }
    }
  }
  return set;
}

// Таблица ARP читается целиком и живёт секунду: на каждый найденный адрес
// запускать arp заново — лишняя нагрузка
let arpCache = { at: 0, map: new Map(), pending: null };

function readArp() {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    execFile('arp', [win ? '-a' : '-an'], { timeout: 4000, windowsHide: true }, (err, out) => {
      const map = new Map();
      if (!err) {
        // Windows: «192.168.1.1   d4-9c-53-27-3c-a5   динамический»; macOS/Linux: «(192.168.1.1) at d4:9c:…»
        for (const m of String(out).matchAll(/(\d{1,3}(?:\.\d{1,3}){3})\)?\s+(?:at\s+)?([0-9a-f]{1,2}(?:[-:][0-9a-f]{1,2}){5})/gi)) {
          const mac = m[2].toLowerCase().split(/[-:]/).map((x) => x.padStart(2, '0')).join(':');
          if (mac === 'ff:ff:ff:ff:ff:ff' || mac === '00:00:00:00:00:00') continue;
          map.set(m[1], mac);
        }
      }
      resolve(map);
    });
  });
}

async function arpTable() {
  if (Date.now() - arpCache.at < 1000) return arpCache.map;
  if (!arpCache.pending) {
    arpCache.pending = readArp().then((map) => {
      arpCache = { at: Date.now(), map, pending: null };
      return map;
    });
  }
  return arpCache.pending;
}

// Сокращения длинных имён из таблицы IEEE (слово пользователя). Сам oui.json не правим —
// это выгрузка IEEE, при обновлении правка пропала бы
const SHORT_VENDOR = {
  'Proxmox Server Solutions GmbH': 'Proxmox Server',
};

/** Производитель по MAC; null — таблицы нет или адрес не из таблицы или локальный MAC. */
function vendorOf(mac) {
  if (!mac) return null;
  const key = mac.replace(/:/g, '').slice(0, 6);
  if (OUI[key]) return SHORT_VENDOR[OUI[key]] || OUI[key];
  // Второй бит первого байта — «MAC назначен локально»: телефоны с «приватным» MAC, виртуалки.
  // Производителя у такого адреса нет, и сказать об этом честнее, чем промолчать
  return parseInt(key.slice(0, 2), 16) & 2 ? 'локальный MAC (виртуалка или частный адрес телефона)' : null;
}

/** Имя по адресу через систему (getnameinfo): DNS роутера, NetBIOS, mDNS — что есть. */
function hostnameOf(host) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 1500);
    dns.lookupService(host, 80, (err, name) => {
      clearTimeout(timer);
      // Если имя не нашлось, система возвращает сам адрес
      resolve(err || !name || name === host ? null : name);
    });
  });
}

/**
 * Дополнение к результату поиска: { mac, mac_vendor, hostname }.
 * В чужой подсети (за VPN) mac остаётся null — в интерфейсе это пишется
 * как «недоступно через VPN», а не как пустое поле.
 */
async function describe(host) {
  const local = localSubnets().has(host.split('.').slice(0, 3).join('.'));
  const [arp, hostname] = await Promise.all([local ? arpTable() : null, hostnameOf(host)]);
  const mac = (arp && arp.get(host)) || null;
  return { mac, mac_vendor: vendorOf(mac), hostname, mac_available: local };
}

/** Один ping: true, только если пришёл настоящий ответ (TTL). Windows при «узел недоступен» тоже выходит с кодом 0. */
function ping(host) {
  const win = process.platform === 'win32';
  const args = win ? ['-n', '1', '-w', '700', host] : process.platform === 'darwin' ? ['-c', '1', '-W', '1000', host] : ['-c', '1', '-W', '1', host];
  return new Promise((resolve) => {
    execFile('ping', args, { timeout: 4000, windowsHide: true }, (err, out) => resolve(!err && /ttl=/i.test(String(out))));
  });
}

/**
 * Жив ли адрес, хотя ни один из проверяемых портов не открыт: в ARP-таблице (своя подсеть; ловит и тех,
 * кто молчит на ping) или отвечает на ping (работает и за VPN). Возвращает 'arp' | 'ping' | null.
 */
async function alive(host) {
  if (localSubnets().has(host.split('.').slice(0, 3).join('.'))) {
    const arp = await arpTable();
    if (arp.has(host)) return 'arp';
  }
  return (await ping(host)) ? 'ping' : null;
}

module.exports = { describe, vendorOf, alive };
