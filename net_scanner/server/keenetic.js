'use strict';

// Считывание настроек роутера Keenetic (Netcraze) через веб-API RCI. Только чтение:
// пишем в роутер ничего не умеем, запросы — только GET и вход.
//
// Вход у Keenetic свой: GET /auth отвечает 401 с realm и challenge в заголовках
// X-NDM-*, в ответ шлётся POST /auth с sha256(challenge + md5(login:realm:password)).
// Сессия держится на cookie, которую fetch сам не хранит, поэтому передаём её руками.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomic } = require('./atomicWrite');

const DATA_DIR = process.env.NET_DATA_DIR || path.join(__dirname, '..', 'data');
const SNAP_DIR = path.join(DATA_DIR, 'keenetic');

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/** «192.168.100.1», «http://…», «https://x.netcraze.pro/» → база без хвостового слэша. */
function baseUrl(raw) {
  const u = String(raw || '').trim();
  if (!u) throw fail('В строке «Роутер» не указан адрес');
  // Без схемы: IP — http (в локальной сети https у роутера нет), имя (router.netcraze.pro) — https. Раньше было всегда http:
  // облачное имя перенаправляло http → https, а при перенаправлении POST превращается в GET, и первый шаг входа NDW4
  // получал 401 без соли — «роутер не начал обмен». Так не считывались внешние адреса новых заказчиков
  const isIp = /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(u);
  return (/^https?:\/\//i.test(u) ? u : `${isIp ? 'http' : 'https'}://${u}`).replace(/\/+$/, '');
}

/** Cookie из Set-Cookie ответа → строка для заголовка Cookie. */
function cookieOf(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return list.map((c) => c.split(';')[0]).join('; ');
}

async function request(base, url, { cookie, method = 'GET', body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body) headers['Content-Type'] = 'application/json';
  try {
    return await fetch(base + url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    throw fail(`Роутер ${base} не отвечает: ${err.cause && err.cause.code ? err.cause.code : err.message}`, 502);
  }
}

// ---- Вход NDW4 (новые прошивки, например Netcraze Challenger) ----
// Схема SCRAM, прочитана из JS веб-интерфейса самого роутера (main-*.js): три POST на /auth.
// Пароль в открытом виде не уходит: клиент доказывает знание пароля, а роутер — знание того же пароля
// (подпись сервера проверяем, иначе подставной роутер мог бы выманить сессию).
const hmac3 = (key, data) => crypto.createHmac('sha3-512', key).update(data).digest();
const sha3 = (data) => crypto.createHash('sha3-512').update(data).digest();
const xorBuf = (a, b) => Buffer.from(a.map((x, i) => x ^ b[i]));
const dataOf = (res) => {
  const h = res.headers.get('x-ndm-data');
  return h ? JSON.parse(Buffer.from(h, 'base64').toString('utf8')) : null;
};

async function loginNdw4(base, username, password, cookie) {
  const { argon2id } = require('hash-wasm');
  const post = (body) => request(base, '/auth', { cookie, method: 'POST', body });

  const nonce1 = crypto.randomBytes(16).toString('base64');
  const r1 = await post({ login: username, nonce: nonce1 });
  const p1 = r1.status === 401 ? dataOf(r1) : null;
  if (!p1 || !p1.salt || p1.iter === undefined || p1.memcost === undefined) {
    // Раньше было голое «не начал обмен» — по нему нельзя понять причину. Живая проверка с этого же ПК (192.168.1.1 и
    // по облачному имени netcraze) первый шаг проходит, значит на объекте роутер ответил иначе: чаще всего вход закрыт после
    // неудачных попыток или заняты все сессии. Пишем HTTP-код и в консоль сырой ответ — по ним видно, что именно
    const raw = await r1.text().catch(() => '');
    console.warn(`[keenetic] NDW4 шаг 1 ${base}: HTTP ${r1.status}, x-ndm-data=${r1.headers.get('x-ndm-data') || '—'}, тело=${raw.slice(0, 200)}`);
    throw fail(
      `Роутер ответил на вход неожиданно (HTTP ${r1.status}, шаг 1 из 3). Возможно, вход временно закрыт после неудачных попыток или заняты все сессии — подождите 15 минут или перезагрузите роутер и повторите`,
      502
    );
  }
  cookie = cookieOf(r1) || cookie;

  const C = Buffer.from(
    await argon2id({
      password,
      salt: Buffer.from(p1.salt, 'base64'),
      iterations: p1.iter,
      memorySize: p1.memcost, // КБ
      hashLength: 64,
      parallelism: 1,
      outputType: 'binary',
    })
  );
  const S = hmac3(C, 'NDW4 Interactive Client Key'); // clientKey
  const D = sha3(S); // storedKey
  const R = hmac3(C, 'NDW4 Interactive Server Key'); // serverKey
  const authMessage =
    `login1=${username},nonce1=${nonce1};` +
    `iter2=${p1.iter},memcost2=${p1.memcost},nonce2=${p1.nonce},salt2=${p1.salt};` +
    `login3=${username},nonce3=${p1.nonce}`;
  const proof = xorBuf(S, hmac3(D, authMessage));

  const r2 = await request(base, '/auth', { cookie, method: 'POST', body: { login: username, nonce: p1.nonce, proof: proof.toString('base64') } });
  const p2 = r2.status === 401 ? dataOf(r2) : null;
  if (!p2 || !p2.signature) throw fail('Роутер не принял логин или пароль', 401);
  cookie = cookieOf(r2) || cookie;

  const expected = hmac3(R, authMessage);
  const got = Buffer.from(p2.signature, 'base64');
  if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) {
    // Сверено на 192.168.1.1: на неверный пароль NDW4 отвечает подписью, которая не сходится, — это и есть
    // «неверный пароль» (подставной роутер дал бы то же, но чаще причина — опечатка)
    throw fail('Роутер не принял логин или пароль', 401);
  }

  const finalProof = xorBuf(S, hmac3(D, `${authMessage};signature4=${p2.signature}`));
  const r3 = await request(base, '/auth', {
    cookie,
    method: 'POST',
    body: { login: username, nonce: p1.nonce, 'signature-proof': finalProof.toString('base64') },
  });
  if (r3.status !== 200) throw fail(`Вход в роутер не удался (NDW4, HTTP ${r3.status})`, 502);
  return cookieOf(r3) || cookie;
}

// Пароли, которые роутер уже отверг: ключ «адрес|логин|хеш пароля» → когда. Keenetic после 5 неудач
// закрывает вход с этого компьютера на 15 минут, а программа входит сама (подписи имён после каждого поиска) —
// так неверный пароль быстро доводил роутер до блокировки. Тот же пароль повторно не пробуем 15 минут;
// новый пароль у заказчика — другой ключ, пробуется сразу
const REFUSED_MS = 15 * 60 * 1000;
const refused = new Map();
const refusedKey = (base, username, password) => `${base}|${username}|${sha256(password)}`;

async function login(base, username, password) {
  const key = refusedKey(base, username, password);
  const when = refused.get(key);
  if (when && Date.now() - when < REFUSED_MS) {
    const left = Math.ceil((REFUSED_MS - (Date.now() - when)) / 60000);
    throw fail(`Роутер уже не принял этот логин и пароль. Повторно не пробую ещё ${left} мин, чтобы роутер не заблокировал вход — проверьте пароль`, 401);
  }
  try {
    return await loginOnce(base, username, password);
  } catch (err) {
    if (err.status === 401) refused.set(key, Date.now());
    throw err;
  }
}

/**
 * Выход из сессии — как кнопка «Выход» веб-интерфейса: DELETE /auth (прочитано в main-*.js Netcraze Challenger).
 * Без выхода каждое «Считать» и каждая подпись имён после поиска оставляли на роутере открытую сессию;
 * сессий у Keenetic ограниченное число, и веб-интерфейс переставал отвечать до перезагрузки.
 * Ошибки глушим: выход — уборка, он не должен портить уже прочитанное.
 */
async function logout(base, cookie) {
  if (!cookie) return;
  try {
    await fetch(base + '/auth', { method: 'DELETE', headers: { Cookie: cookie }, signal: AbortSignal.timeout(5000) });
  } catch {
    // роутер не ответил на выход — сессия истечёт сама
  }
}

async function loginOnce(base, username, password) {
  const first = await request(base, '/auth');
  let cookie = cookieOf(first);
  if (first.status === 200) return cookie; // уже пускает без входа
  const realm = first.headers.get('x-ndm-realm');
  const challenge = first.headers.get('x-ndm-challenge');
  if (first.status !== 401 || !realm || !challenge) {
    throw fail(`${base} не похож на Keenetic: нет запроса авторизации RCI`, 502);
  }
  // Новые прошивки заявляют x-ndw4-interactive — браузер входит именно так, старая схема там отвергается
  // Роутер с NDW4 входит только так: раньше при сбое пробовали ещё и старую схему — это вторая попытка входа
  // на одно нажатие, которую роутер всё равно отвергает и засчитывает в блокировку. Теперь — честная ошибка
  if (/x-ndw4-interactive/i.test(first.headers.get('www-authenticate') || '')) {
    return loginNdw4(base, username, password, cookie);
  }
  const answer = sha256(challenge + md5(`${username}:${realm}:${password}`));
  const res = await request(base, '/auth', { cookie, method: 'POST', body: { login: username, password: answer } });
  if (res.status === 401) throw fail('Роутер не принял логин или пароль', 401);
  if (res.status !== 200) throw fail(`Вход в роутер не удался (HTTP ${res.status})`, 502);
  return cookieOf(res) || cookie;
}

async function rci(base, cookie, what) {
  const res = await request(base, `/rci/${what}`, { cookie });
  // status — чтобы снифер отличал «сессия истекла» (401) от прочих сбоев
  if (res.status !== 200) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

// Пароли и общие ключи в сохранённую копию не кладём: файл лежит открытым текстом
// и им делятся с коллегами. Структура настроек при этом читается целиком
function maskSecrets(line) {
  return String(line)
    .replace(/(preshared-key\s+)\S+/gi, '$1***')
    .replace(/(\bpassword\s+(?:md5\s+|sha\S*\s+)?)\S+/gi, '$1***')
    .replace(/(\b(?:secret|key|psk)\s+)\S+/gi, '$1***');
}

/** Имя папки заказчика: чистим от символов, запрещённых в именах папок Windows. */
function folderOf(customer) {
  return String(customer || '').replace(/[\\/:*?"<>|]+/g, '-').trim().slice(0, 60) || 'без заказчика';
}

/** Сохранённые файлы заказчика, новые сверху. */
function listFiles(customer) {
  const dir = path.join(SNAP_DIR, folderOf(customer));
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const st = fs.statSync(path.join(dir, name));
      return {
        name,
        size: st.size,
        modified: st.mtime.toISOString(),
        // startup-config — главный файл: из него роутер восстанавливается
        kind: /startup-config/.test(name) ? 'startup' : name.endsWith('.json') ? 'json' : 'config',
      };
    })
    .sort((a, b) => b.modified.localeCompare(a.modified))
    .map((f, _i, all) => {
      // Одно считывание = json + txt + startup-config, записанные подряд. json пишется первым, поэтому
      // файл принадлежит самому свежему json, который не новее его самого
      const owner = all.filter((j) => j.kind === 'json' && j.modified <= f.modified)[0];
      return { ...f, group: owner ? owner.name : f.name };
    });
}

// Сколько последних считываний хранить на заказчика (слово пользователя: минимум 3, максимум 5)
const KEEP_READS = 5;

/**
 * Удаляет файлы старше пятого с конца считывания. Json пишется первым в считывании, поэтому
 * все файлы пятого считывания не старше его json, а файлы более ранних — старше.
 */
function pruneOld(customer) {
  const dir = path.join(SNAP_DIR, folderOf(customer));
  const files = listFiles(customer);
  const jsons = files.filter((f) => f.kind === 'json');
  if (jsons.length <= KEEP_READS) return;
  const border = jsons[KEEP_READS - 1].modified;
  for (const f of files) {
    if (f.modified < border) {
      try {
        fs.unlinkSync(path.join(dir, f.name));
      } catch {
        // файл занят или уже удалён — не мешаем считыванию
      }
    }
  }
}

/** Полный путь к файлу заказчика; имя только из списка папки — никаких «../». */
function filePath(customer, name) {
  const dir = path.join(SNAP_DIR, folderOf(customer));
  if (!name || name !== path.basename(name) || !fs.existsSync(path.join(dir, name))) {
    throw fail('Файл не найден', 404);
  }
  return path.join(dir, name);
}

/**
 * Внешний адрес из ответа `show/ndns` (KeenDNS): имя + домен → «https://имя.домен».
 * Формат ответа взят по памяти о прошивке и на живом роутере не сверен, поэтому
 * разбор осторожный: нет имени или домена — просто null, ничего не выдумываем.
 */
function externalUrl(ndns) {
  const name = ndns && String(ndns.name || '').trim();
  const domain = ndns && String(ndns.domain || '').trim();
  return name && domain ? `https://${name}.${domain}` : null;
}

// Типы интерфейсов, которые в веб-интерфейсе Keenetic лежат в «Другие подключения» (VPN и туннели)
const VPN_TYPES = new Set(['Wireguard', 'PPPoE', 'L2TP', 'PPTP', 'SSTP', 'OpenVPN', 'IPsec', 'Ipip', 'Gre', 'EoIP', 'Proxy']);

/**
 * Соединения роутера из `show/interface`: провайдер (интерфейс с уровнем «public», обычно Ethernet/WAN)
 * и VPN. Формат WireGuard сверен вживую на Keenetic (поля wireguard.peer[]: rxbytes, txbytes,
 * last-handshake, remote-endpoint-address, remote-port, online). Остальные VPN-типы взяты
 * по названиям из прошивки и без пира показываются только состоянием и адресом.
 * Считается при показе, а не хранится: старые копии настроек тоже подходят.
 */
function connectionsOf(interfaces) {
  const list = [];
  for (const v of Object.values(interfaces && typeof interfaces === 'object' ? interfaces : {})) {
    if (!v || typeof v !== 'object' || !v.type) continue;
    const isVpn = VPN_TYPES.has(v.type);
    const isProvider = !isVpn && v['security-level'] === 'public' && /^(GigabitEthernet|Ethernet|UsbLte|UsbQmi|WifiStation|Vlan)/i.test(v.type);
    if (!isVpn && !isProvider) continue;
    // Wi-Fi-клиент (WifiStation) у большинства роутеров выключен и только засоряет список
    if (v.type === 'WifiStation' && v.state !== 'up') continue;
    const wg = v.wireguard || null;
    list.push({
      id: v.id || v['interface-name'],
      kind: v.type === 'Wireguard' ? 'wireguard' : isVpn ? 'vpn' : 'provider',
      type: v.type,
      name: String(v.description || '').trim() || v.id || v['interface-name'],
      up: v.state === 'up' && v.link !== 'down',
      address: v.address || null,
      uptime: Number.isFinite(v.uptime) ? v.uptime : null,
      listen_port: wg ? wg['listen-port'] || null : null,
      peers: wg && Array.isArray(wg.peer)
        ? wg.peer.map((p) => ({
            name: String(p.description || '').trim(),
            endpoint: p['remote-endpoint-address'] || null,
            port: p['remote-port'] || null,
            rx: Number.isFinite(p.rxbytes) ? p.rxbytes : null,
            tx: Number.isFinite(p.txbytes) ? p.txbytes : null,
            handshake: Number.isFinite(p['last-handshake']) ? p['last-handshake'] : null, // секунд назад
            online: !!p.online,
            enabled: p.enabled !== false,
          }))
        : [],
    });
  }
  const order = { provider: 0, wireguard: 1, vpn: 2 };
  return list.sort((a, b) => order[a.kind] - order[b.kind] || String(a.id).localeCompare(String(b.id), 'en', { numeric: true }));
}

/** Маска «255.255.255.0» → 24 (null, если маска кривая). */
function prefixOf(mask) {
  const parts = String(mask || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const bits = parts.map((n) => n.toString(2).padStart(8, '0')).join('');
  if (!/^1*0*$/.test(bits)) return null;
  return bits.indexOf('0') === -1 ? 32 : bits.indexOf('0');
}

/** Маска из длины префикса: 24 → 255.255.255.0. */
function maskOfPrefix(n) {
  if (!Number.isInteger(n) || n < 0 || n > 32) return null;
  return [0, 1, 2, 3].map((i) => {
    const b = Math.max(0, Math.min(8, n - i * 8));
    return 256 - 2 ** (8 - b);
  }).join('.');
}

/** Адрес сети: 192.168.100.1 + 255.255.255.0 → 192.168.100.0. */
function networkOf(ip, mask) {
  const a = String(ip || '').split('.').map(Number);
  const m = String(mask || '').split('.').map(Number);
  if (a.length !== 4 || m.length !== 4 || [...a, ...m].some((n) => !Number.isInteger(n))) return null;
  return a.map((n, i) => n & m[i]).join('.');
}

/**
 * Сегменты (Bridge) с параметрами IP и DHCP — как «Сегменты» в веб-интерфейсе роутера.
 * IP и маска — из show/interface; DHCP — из show/ip/dhcp/pool (сверено на NC-3910): пул,
 * привязанный к сегменту = сервер включён. Нет пула — выключен. Relay: формат строки в настройках
 * на живом роутере не сверен, поэтому Relay показываем только если в настройках есть строка
 * «dhcp relay» с именем сегмента; иначе честно «Выключен».
 * Нет списка пулов (старая копия) — dhcp: null, показываем «считайте заново».
 */
function segmentsOf(interfaces, pools, config) {
  const lines = Array.isArray(config) ? config : [];
  const poolList = pools && typeof pools === 'object' ? Object.entries(pools).filter(([, p]) => p && typeof p === 'object') : null;
  const out = [];
  for (const v of Object.values(interfaces && typeof interfaces === 'object' ? interfaces : {})) {
    if (!v || v.type !== 'Bridge') continue;
    const id = v.id || v['interface-name'];
    const pool = poolList ? poolList.find(([, p]) => p.interface && p.interface.interface === id) : null;
    const p = pool ? pool[1] : null;
    // у выключенного сегмента адреса в show/interface нет — берём из сети пула («10.1.30.1/24»)
    let ip = v.address || null;
    let mask = v.mask || null;
    if (!ip && p && typeof p.network === 'string' && p.network.includes('/')) {
      const [addr, bits] = p.network.split('/');
      ip = addr;
      mask = maskOfPrefix(Number(bits));
    }
    let dhcp = null;
    if (poolList) {
      const relay = lines.some((l) => /dhcp relay/i.test(l) && l.split(/\s+/).includes(id));
      dhcp = p ? 'on' : relay ? 'relay' : 'off';
    }
    const leaseRaw = p && p.lease && typeof p.lease === 'object' ? p.lease.lease : p ? p.lease : null;
    out.push({
      id,
      name: String(v.description || '').trim() || id,
      up: v.state === 'up',
      ip,
      mask,
      prefix: prefixOf(mask),
      network: networkOf(ip, mask),
      dhcp,
      range: p && p.begin && p.end ? { from: p.begin, to: p.end } : null,
      used: p && Number.isFinite(p.used) ? p.used : null,
      size: p && Number.isFinite(p.size) ? p.size : null,
      lease: Number.isFinite(Number(leaseRaw)) && leaseRaw !== null ? Number(leaseRaw) : null,
    });
  }
  return out.sort((a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true }));
}

/** Серийный номер роутера — из `show/identification` (поле `serial`, сверено на живом NC-3910). */
function serialOf(identification) {
  const serial = identification && String(identification.serial || '').trim();
  return serial || null;
}

/**
 * Не записан ли этот роутер у другого заказчика: сверяем CID и серийный номер с самой свежей копией
 * каждого заказчика (кроме текущего). У копий, снятых до 24.11.2026, этих полей нет — их не сравнить,
 * они «проявятся» при следующем считывании.
 */
function findTwin(customer, identification) {
  const cid = cidOf(identification);
  const serial = serialOf(identification);
  if (!cid && !serial) return null;
  const own = folderOf(customer);
  let folders = [];
  try {
    folders = fs.readdirSync(SNAP_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== own);
  } catch {
    return null;
  }
  for (const d of folders) {
    const newest = listFiles(d.name).find((f) => f.kind === 'json');
    if (!newest) continue;
    let snap;
    try {
      snap = JSON.parse(fs.readFileSync(path.join(SNAP_DIR, d.name, newest.name), 'utf8'));
    } catch {
      continue;
    }
    const otherCid = cidOf(snap.identification);
    const otherSerial = serialOf(snap.identification);
    if (cid && otherCid === cid) return { customer: d.name, by: 'cid', value: cid };
    if (serial && otherSerial === serial) return { customer: d.name, by: 'serial', value: serial };
  }
  return null;
}

/** CID облачной службы для мобильных приложений — из `show/identification` (сверено на живом NC-3910). */
function cidOf(identification) {
  const cid = identification && String(identification.cid || '').trim();
  return cid || null;
}

/** Самая свежая сохранённая копия заказчика (без файлов и настроек целиком) — для показа при заходе на вкладку. */
function readLast(customer) {
  const dir = path.join(SNAP_DIR, folderOf(customer));
  const newest = listFiles(customer).find((f) => f.kind === 'json');
  if (!newest) return null;
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(path.join(dir, newest.name), 'utf8'));
  } catch {
    return null;
  }
  const v = snap.version || {};
  const hotspot = snap.clients && (snap.clients.host || snap.clients);
  return {
    read_at: snap.read_at,
    host: snap.host,
    model: v.model || v.device || null,
    firmware: v.title || v.release || null,
    clients: Array.isArray(hotspot) ? hotspot.length : null,
    external_url: externalUrl(snap.ndns),
    cid: cidOf(snap.identification),
    serial: serialOf(snap.identification),
    segments: segmentsOf(snap.interfaces, snap.dhcp_pool, snap.config),
    connections: connectionsOf(snap.interfaces),
  };
}

/**
 * Входит в роутер, читает версию, настройки, интерфейсы и клиентов,
 * сохраняет копию в data/keenetic/ и возвращает краткую сводку.
 */
async function readAndSave({ url, url_ext, via, username, password, customer }) {
  const { base, cookie } = await connect({ url, url_ext, via, username, password });
  // Всё чтение — в одной сессии, и в конце выходим при любом исходе (см. logout)
  try {
    return await readWithSession(base, cookie, customer);
  } finally {
    await logout(base, cookie);
  }
}

/** Вход по внутреннему, затем по внешнему адресу (или только по выбранному) → { base, cookie }. */
async function connect({ url, url_ext, via, username, password }) {
  if (!username) throw fail('Впишите логин роутера (поле «Логин роутера» у заказчика)');
  // Сначала внутренний адрес, не ответил — внешний. Неверный пароль перебор адресов не лечит — сразу стоп
  // via: 'local' — только внутренний, 'ext' — только внешний (выбор пользователя), иначе по очереди
  const wanted = via === 'local' ? [url] : via === 'ext' ? [url_ext] : [url, url_ext];
  const candidates = wanted.filter((u) => String(u || '').trim());
  if (!candidates.length) throw fail(via === 'local' ? 'Не указан внутренний адрес роутера' : via === 'ext' ? 'Не указан внешний адрес роутера' : 'Не указан ни внутренний, ни внешний адрес роутера');
  let base;
  let cookie;
  let lastErr;
  for (const candidate of candidates) {
    try {
      base = baseUrl(candidate);
      cookie = await login(base, username, password || '');
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (err.status !== 502) throw err;
    }
  }
  if (lastErr) throw candidates.length > 1 ? fail(`Роутер не ответил ни по внутреннему, ни по внешнему адресу (${lastErr.message})`, 502) : lastErr;
  return { base, cookie };
}

async function readWithSession(base, cookie, customer) {
  const parts = {};
  const errors = {};
  for (const [key, what] of [
    ['version', 'show/version'],
    ['config', 'show/running-config'],
    ['interfaces', 'show/interface'],
    ['clients', 'show/ip/hotspot'],
    ['ndns', 'show/ndns'], // имя KeenDNS — из него получается внешний адрес
    ['identification', 'show/identification'], // CID для мобильного приложения, серийный номер
    ['dhcp_pool', 'show/ip/dhcp/pool'], // пулы DHCP по сегментам
  ]) {
    try {
      parts[key] = await rci(base, cookie, what);
    } catch (err) {
      errors[key] = err.message; // у разных прошивок часть разделов недоступна — остальное сохраняем
    }
  }
  if (!Object.keys(parts).length) throw fail('Роутер впустил, но ни один раздел не прочитался', 502);

  // Тот же роутер уже записан у другого заказчика — считан не тот адрес (живой случай: «Авто» из чужой сети
  // попало на домашний 192.168.1.1 и сохранило его как роутер заказчика). Ничего не пишем.
  const twin = findTwin(customer, parts.identification);
  if (twin) {
    const what = twin.by === 'cid' ? `CID ${twin.value}` : `серийный номер ${twin.value}`;
    throw fail(`Это роутер заказчика «${twin.customer}» (совпал ${what}), а не «${customer || 'этого заказчика'}». Проверьте адрес роутера и выберите «Внешний» адрес. Ничего не сохранено.`, 409);
  }

  // startup-config — тот самый файл, который веб-интерфейс роутера отдаёт кнопкой «скачать»
  // (Системные файлы). Сохраняем как есть, без маски: иначе его нельзя загрузить обратно.
  // Лежит в data/ рядом с остальными доступами, секретности здесь нет сознательно
  let startup = null;
  try {
    const res = await request(base, '/ci/startup-config', { cookie });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    startup = await res.text();
  } catch (err) {
    errors.startup_config = err.message;
  }

  const lines = parts.config && Array.isArray(parts.config.message) ? parts.config.message.map(maskSecrets) : [];
  const read_at = new Date().toISOString();
  const host = new URL(base).hostname;
  const stamp = read_at.slice(0, 19).replace('T', '_').replace(/:/g, '-');
  const name = `${host}_${stamp}`;

  // Папка на заказчика: адреса роутеров на объектах одинаковые (192.168.1.1), по адресу копии не различить.
  // Имя чистим от символов, запрещённых в именах папок Windows
  const folder = folderOf(customer);
  const dir = path.join(SNAP_DIR, folder);
  fs.mkdirSync(dir, { recursive: true });
  const snapshot = { host, read_at, version: parts.version, interfaces: parts.interfaces, clients: parts.clients, ndns: parts.ndns, identification: parts.identification, dhcp_pool: parts.dhcp_pool, config: lines, errors };
  writeFileAtomic(path.join(dir, `${name}.json`), JSON.stringify(snapshot, null, 2));
  if (lines.length) writeFileAtomic(path.join(dir, `${name}.txt`), lines.join('\n'));

  const v = parts.version || {};
  let startupFile = null;
  if (startup) {
    // Имя как у файла из веб-интерфейса: модель_прошивка_router_startup-config_дата
    const safe = (s) => String(s || '').replace(/[^\w.-]+/g, '-');
    const model = safe(v.hw_id || v.model || v.device || host);
    const fw = safe(v.release || v.title || '');
    startupFile = `${model}${fw ? `_${fw}` : ''}_router_startup-config_${read_at.replace(/:/g, '-')}.txt`;
    writeFileAtomic(path.join(dir, startupFile), startup);
  }
  pruneOld(customer);
  const hotspot = parts.clients && (parts.clients.host || parts.clients);
  return {
    file: path.join('keenetic', folder, `${name}.json`),
    read_at,
    model: v.model || v.device || null,
    firmware: v.title || v.release || null,
    startup_file: startupFile ? path.join('keenetic', folder, startupFile) : null,
    config_lines: lines.length,
    clients: Array.isArray(hotspot) ? hotspot.length : null,
    external_url: externalUrl(parts.ndns),
    cid: cidOf(parts.identification),
    serial: serialOf(parts.identification),
    segments: segmentsOf(parts.interfaces, parts.dhcp_pool, lines),
    host,
    connections: connectionsOf(parts.interfaces),
    errors,
    config: lines.join('\n'),
  };
}

/**
 * Имена клиентов роутера (show/ip/hotspot): адрес → имя. Нужны сканеру, чтобы
 * подписать устройства, которые сами имени не отдают (Proxmox, камеры).
 * Файлов не пишет — только чтение. Имя, заданное человеком в роутере (`name`),
 * важнее того, что сообщило само устройство (`hostname`).
 */
async function readClientNames({ url, username, password }) {
  if (!username) throw fail('Не указан логин роутера');
  const base = baseUrl(url);
  const cookie = await login(base, username, password || '');
  let data;
  try {
    data = await rci(base, cookie, 'show/ip/hotspot');
  } finally {
    await logout(base, cookie);
  }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.host) ? data.host : [];
  const names = {};
  for (const h of list) {
    const name = String(h.name || h.hostname || '').trim();
    if (h.ip && name) names[h.ip] = name;
  }
  return { names };
}

// login, logout, rci — наружу для проверок на живом роутере (список сессий show/authentication/session)
// connect — для снифера (server/sniffer.js): тот же вход с перебором внутреннего и внешнего адреса
module.exports = { KEEP_READS, readAndSave, readClientNames, listFiles, filePath, readLast, login, logout, rci, connect };
