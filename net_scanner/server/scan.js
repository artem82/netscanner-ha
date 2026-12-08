'use strict';

// Поиск устройств объекта в локальной сети: контроллеры Wiren Board,
// серверы Home Assistant и их соседи.
//
// Перенесён из HA Studio (там была самая полная версия: Modbus, «ещё порт»)
// в отдельное приложение, чтобы не дорабатывать две копии в WB Studio
// и HA Studio по отдельности — они уже успели разойтись.
//
// Зачем: объект есть, а его адрес забыт или сменился по DHCP. Перебирать
// подсеть руками через ping и веб-браузер — занятие на полчаса.
//
// Как отличаем Wiren Board от любого другого прибора в сети. На контроллере
// предустановлен mosquitto: он слушает 1883 и по умолчанию пускает без
// пароля. Контроллер публикует туда свой паспорт retained-топиками
// /devices/system/controls/* — они приходят сразу при подписке, ждать
// нечего. Такого набора топиков у постороннего устройства не будет.
//
// Заодно узнаём соседей контроллера на объекте: UniFi OS (8443, 11443),
// Proxmox (8006), камеры и регистраторы (554, 8000). Без этого они попадали
// бы в список одинаковыми строками «отвечает SSH».
//
// По одному номеру порта судить нельзя: у камеры Hikvision тоже бывает
// открыт 8443, и она показывалась как UniFi. Где порт не отвечает
// однозначно — спрашиваем само устройство коротким HTTP-запросом.
//
// Только чтение: ничего никуда не публикуем и не записываем.

const net = require('net');
const dgram = require('dgram');
const http = require('http');
const https = require('https');
const mqtt = require('mqtt');
const apps = require('./apps');
const netinfo = require('./netinfo');

const MQTT_PORT = 1883;
const SSH_PORT = 22;

// Порты, по которым узнаются соседи контроллера на объекте. На объектах
// рядом с Wiren Board живут те же несколько вещей, и различать их полезно:
// иначе в списке будет десяток одинаковых строк «отвечает SSH».
//
//   UniFi OS  — 8443 (контроллер сети) и 11443 (UniFi OS на Dream Machine)
//   Proxmox   — 8006, веб-интерфейс гипервизора
//   Камеры    — 554 (RTSP) и 8000 (служебный порт Hikvision)
//   Home Assistant — 8123
//
// ВАЖНО: по одному порту 8443 судить нельзя. У камеры Hikvision он тоже
// бывает открыт, и такая камера показывалась как UniFi. Разделяет их
// не порт, а связка: 554 и 8000 у камеры есть, у контроллера сети — нет,
// а Hikvision вдобавок опознаётся по своему ISAPI.
const UNIFI_PORTS = [8443, 11443];
const PROXMOX_PORT = 8006;
const RTSP_PORT = 554;
const CAMERA_SDK_PORT = 8000;
// Dahua: собственный порт их SDK (SmartPSS, регистраторы)
const DAHUA_SDK_PORT = 37777;
const HTTP_PORT = 80;
const HTTPS_PORT = 443;

// Home Assistant — 8123. Порт занят им почти всегда, но подтверждаем
// ответом: мало ли что ещё повесили на то же число
const HA_PORT = 8123;

// Modbus TCP — 502, стандартный порт промышленных контроллеров и ПЛК
// (шлюзы Modbus/TCP, счётчики, частотники). 503 — тот же протокол, второй
// узел на устройствах с несколькими шлюзами Modbus на борту. Проверить
// протоколом смысла нет: устройств с этими портами много разных
// производителей, а сам факт открытого порта уже достаточно узнаваем
// в списке рядом с остальным
const MODBUS_PORTS = [502, 503];

// Видеонаблюдение на сервере (docs.frigate.video):
//   1984 — веб-интерфейс и API go2rtc (стоит и сам по себе, аддоном HA,
//          и внутри Frigate)
//   5000 — Frigate без авторизации (HTTP), 8971 — Frigate с авторизацией
//          (в новых версиях HTTPS)
//   8554 — RTSP-рестрим go2rtc, 8555 — WebRTC (TCP; UDP так не проверить)
// По номеру 5000 судить нельзя: на нём же AirPlay у маков (Server:
// AirTunes) и веб-интерфейс Synology. Поэтому Frigate подтверждается
// заголовком страницы, go2rtc — ответом своего API
const GO2RTC_PORT = 1984;
const FRIGATE_HTTP_PORT = 5000;
const FRIGATE_HTTPS_PORT = 8971;
const GO2RTC_RTSP_PORT = 8554;
const WEBRTC_PORT = 8555;

// Порты без программы — проверяются всегда, как «ещё порт» из формы: вида
// за ними нет, но открытый порт стоит показать. Сейчас: 8080 (альтернативный
// HTTP — веб-интерфейсы роутеров, NAS, самодельных служб) и его соседи
// 8081, 8082, 8083, 8088, 8090 — частые вторые веб-интерфейсы, 8022 — SSH
// аддона Home Assistant (слово пользователя); 11080 — веб-интерфейс Denon/Marantz
// (слово пользователя: «добавь, чтобы проверялся всегда»); 8008 и 8009 — Google Cast
// (Chromecast, умные колонки и усилители), тоже по слову пользователя;
// 9443 — Portainer (https), 9118 — Lampac (мультимедиа-сервер), 5678 — n8n (автоматизации),
// 8642 — API Hermes Agent, 9119 — его панель (слушает только внутри контейнера, из сети не видна), все по слову пользователя
const PLAIN_PORTS = [8080, 8081, 8082, 8083, 8088, 8090, 11080, 8008, 8009, 8022, 9443, 9118, 5678, 8642, 9119];

const APPLE_PORTS = [7000, 7100, 49152, 49153, 62078];

// Все порты проверяем за один заход, а не лесенкой: соединения идут
// параллельно, и восемь проверок занимают столько же времени, сколько одна
const PROBE_PORTS = [
  MQTT_PORT,
  PROXMOX_PORT,
  ...UNIFI_PORTS,
  RTSP_PORT,
  CAMERA_SDK_PORT,
  DAHUA_SDK_PORT,
  HA_PORT,
  HTTP_PORT,
  // 443 раньше не проверялся вовсе (только 80): на Cloud Key с UniFi OS вход живёт именно на нём, а в списке портов его не было
  HTTPS_PORT,
  SSH_PORT,
  ...MODBUS_PORTS,
  GO2RTC_PORT,
  FRIGATE_HTTP_PORT,
  FRIGATE_HTTPS_PORT,
  GO2RTC_RTSP_PORT,
  WEBRTC_PORT,
  ...PLAIN_PORTS,
  // Apple TV / HomePod / Mac: AirPlay и служебные порты. Видом сами не делаем (7000 есть и у Synology) —
  // только показываются в списке портов устройства
  ...APPLE_PORTS,
];

// Сколько ждать ответа от адреса. В локальной сети живой хост отвечает
// за единицы миллисекунд, а мёртвый не ответит никогда — дольше ждать
// незачем, это только растягивает перебор
const TCP_TIMEOUT_MS = 800;

// Брокеру даём больше: тут не только соединение, но и подписка с ответом
const MQTT_TIMEOUT_MS = 2500;

// Сколько адресов проверяем одновременно. Больше — быстрее, но на слабом
// Wi-Fi пачка из сотни соединений сама себе создаёт потери и ложные
// «не отвечает»
const CONCURRENCY = 24;

/** Открыт ли TCP-порт. Ответ «да» означает, что служба на нём живая. */
function probePort(host, port, timeoutMs = TCP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

/**
 * Паспорт контроллера из MQTT.
 *
 * Возвращает { ok, info, authRequired, error }:
 *   ok           — топики /devices/system/ получены, это Wiren Board
 *   authRequired — брокер есть, но требует пароль (тоже почти наверняка WB)
 */
function readSystemTopics(host) {
  return new Promise((resolve) => {
    const info = {};
    let settled = false;

    const client = mqtt.connect(`mqtt://${host}:${MQTT_PORT}`, {
      connectTimeout: MQTT_TIMEOUT_MS,
      // Переподключаться не нужно: это разовая проверка, а не работа
      reconnectPeriod: 0,
      clientId: `net-scanner-${Math.random().toString(16).slice(2, 10)}`,
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.end(true);
      resolve(result);
    };

    // Ответ ждём ограниченное время: брокер мог подключиться, но оказаться
    // не от Wiren Board — тогда топиков /devices/system/ просто не будет
    const timer = setTimeout(() => {
      finish(
        Object.keys(info).length
          ? { ok: true, info }
          : { ok: false, error: 'брокер ответил, но паспорта контроллера в нём нет' }
      );
    }, MQTT_TIMEOUT_MS);

    client.on('connect', () => {
      client.subscribe('/devices/system/controls/+', (err) => {
        if (err) finish({ ok: false, error: 'не удалось подписаться' });
      });
    });

    client.on('message', (topic, payload) => {
      const name = String(topic).split('/').pop();
      info[name] = payload.toString('utf8');

      // Как только пришло главное — серийник, — ждать остальное незачем:
      // retained-топики приходят пачкой, и к этому моменту всё уже здесь
      if (info['Short SN']) {
        setTimeout(() => finish({ ok: true, info }), 150);
      }
    });

    client.on('error', (err) => {
      const text = String(err && err.message ? err.message : err);
      // Брокер закрыт паролем — но сам факт, что там mosquitto, говорит
      // о контроллере не меньше, чем его паспорт
      const authRequired = /not authorized|bad user name or password|connack/i.test(text);
      finish({ ok: false, authRequired, error: text });
    });
  });
}

/**
 * Короткий HTTP-запрос — чтобы отличить одно устройство от другого по ответу,
 * а не по номеру порта.
 *
 * Тело читаем обрезанным: опознавательные признаки лежат в первых строках,
 * а тянуть целиком страницу веб-интерфейса незачем.
 *
 * `secure` — запрос по HTTPS. Сертификат не проверяем: у устройств
 * в локальной сети он самоподписанный (Frigate на 8971), а мы только
 * смотрим, кто ответил, и ничего не передаём.
 * `maxBody` — сколько тела читать: у Frigate `<title>` стоит после
 * полутора килобайт скрипта, двух килобайт по умолчанию впритык.
 */
function httpProbe(host, port, requestPath, timeoutMs = 1500, { secure = false, maxBody = 2048 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };

    const lib = secure ? https : http;
    const req = lib.request(
      {
        host,
        port,
        path: requestPath,
        method: 'GET',
        timeout: timeoutMs,
        ...(secure ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk.toString('utf8');
          if (body.length > maxBody) {
            res.destroy();
            finish({ ok: true, status: res.statusCode, headers: res.headers, body });
          }
        });
        res.on('end', () => finish({ ok: true, status: res.statusCode, headers: res.headers, body }));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false });
    });
    req.on('error', () => finish({ ok: false }));
    req.end();
  });
}

/**
 * Камера ли это и чья.
 *
 * Hikvision отвечает на ISAPI своим пространством имён даже без пароля —
 * в ответе 403 видно `hikvision.com`. Это надёжнее любого перебора портов:
 * заводской адрес и набор портов у разных производителей совпадают.
 */
async function identifyCamera(host, open) {
  if (open.has(HTTP_PORT)) {
    const res = await httpProbe(host, HTTP_PORT, '/ISAPI/System/deviceInfo');
    if (res.ok && /hikvision\.com/i.test(res.body || '')) {
      return { vendor: 'Hikvision', sure: true };
    }
    // Dahua: служебный magicBox.cgi без пароля отвечает 401 с вызовом
    // `Digest realm="Login to <32 hex>"` — так подписывается только Dahua
    // (и прошивки на её основе). Проверено на IPC-K42
    const dahua = await httpProbe(host, HTTP_PORT, '/cgi-bin/magicBox.cgi?action=getDeviceType');
    if (dahua.ok && /realm="Login to /i.test(String((dahua.headers || {})['www-authenticate'] || ''))) {
      return { vendor: 'Dahua', sure: true };
    }
    // Hikvision с новыми прошивками: ISAPI есть, но без пароля отвечает
    // голым 401 без hikvision.com в теле (так на одном из объектов,
    // 192.168.1.50 и .59). Сам адрес /ISAPI/... у других производителей
    // отвечает 404; вместе с открытым 8000 (порт SDK Hikvision) — уверенно
    if (res.ok && res.status === 401 && (res.headers || {})['www-authenticate'] && open.has(CAMERA_SDK_PORT)) {
      return { vendor: 'Hikvision', sure: true };
    }
    // Вызывная панель домофона BAS-IP: RTSP есть, и это та же «камера»,
    // но API другой — главная страница называется «BAS-IP Panel»
    // (так на одном из объектов)
    const page = await httpProbe(host, HTTP_PORT, '/', 1500, { maxBody: 4096 });
    if (page.ok && /<title>[^<]*BAS-IP/i.test(page.body || '')) {
      return { vendor: 'BAS-IP', sure: true };
    }
    const server = String((res.headers || {}).server || '');
    // Прошивки на базе того же веб-сервера ставят и другие производители
    if (/app-webs|dnvrs-webs|hipcam/i.test(server)) {
      return { vendor: null, sure: true };
    }
  }

  // Без ответа по HTTP судим по связке портов: RTSP вместе со служебным
  // портом видеонаблюдения — это камера или регистратор, но не роутер
  if (open.has(RTSP_PORT) && open.has(CAMERA_SDK_PORT)) return { vendor: null, sure: true };
  // 37777 — собственный порт Dahua (их программы и регистраторы)
  if (open.has(DAHUA_SDK_PORT)) return { vendor: 'Dahua', sure: true };
  if (open.has(RTSP_PORT)) return { vendor: null, sure: false };
  return null;
}

/**
 * Паспорт Home Assistant по mDNS: имя, UUID, версия — без пароля.
 *
 * HA объявляет себя службой `_home-assistant._tcp.local`, в TXT-записи —
 * `location_name`, `uuid`, `version`. Спрашиваем сам хост напрямую
 * (unicast на его 5353, с флагом QU «ответь мне, а не в группу»): так
 * работает и через VPN, куда multicast не доходит. Проверено на живом HA.
 *
 * UUID — то, ради чего это затеяно: адреса на объектах одинаковые
 * (192.168.1.10 — почти везде HA), а UUID у установки свой. По нему
 * и только по нему можно сказать, какой это экземпляр.
 */
const MDNS_PORT = 5353;
const MDNS_TIMEOUT_MS = 1200;
const HA_SERVICE = '_home-assistant._tcp.local';

function readHaMdns(host) {
  return new Promise((resolve) => {
    const labels = HA_SERVICE.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)]));
    // Заголовок: один вопрос; тип PTR (12), класс IN с битом QU (0x8001)
    const query = Buffer.concat([
      Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
      ...labels,
      Buffer.from([0, 0, 12, 0x80, 0x01]),
    ]);
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* уже закрыт */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish(null), MDNS_TIMEOUT_MS);
    socket.on('error', () => finish(null));
    socket.on('message', (msg, rinfo) => {
      if (rinfo.address !== host) return;
      const txt = parseTxt(msg, ['location_name', 'uuid', 'version']);
      if (txt.uuid) finish({ name: txt.location_name || null, uuid: txt.uuid, version: txt.version || null });
    });
    socket.send(query, MDNS_PORT, host, (err) => err && finish(null));
  });
}

/**
 * Значения из TXT-записи DNS: каждая строка там — `ключ=значение`
 * с байтом длины впереди. Полный разбор DNS-пакета (сжатие имён и т. д.)
 * ради трёх полей не нужен: ищем `ключ=` и берём длину из байта перед ним.
 */
function parseTxt(buf, keys) {
  const out = {};
  for (const key of keys) {
    const needle = Buffer.from(`${key}=`);
    const at = buf.indexOf(needle);
    if (at < 1) continue;
    const len = buf[at - 1];
    if (len < needle.length || at + len > buf.length) continue;
    out[key] = buf.slice(at + needle.length, at + len).toString('utf8');
  }
  return out;
}

/**
 * Видеосервисы на адресе: Frigate и go2rtc.
 *
 * Это не отдельное «устройство», а то, что крутится на сервере: Frigate
 * чаще всего стоит на том же Home Assistant или Proxmox, go2rtc — аддоном
 * HA или внутри Frigate. Поэтому результат — список пометок, который
 * дописывается к строке любого вида, а не ещё одна ветка старшинства.
 *
 * Сверено с живыми: go2rtc на `GET /api` порта 1984 отвечает JSON
 * с `version` и `rtsp`; Frigate на 5000 (HTTP) и 8971 (HTTPS) отдаёт
 * страницу с `<title>Frigate</title>`. На 5000 у маков отвечает AirTunes —
 * его заголовок страницы, понятно, другой.
 */
async function identifyVideo(host, open) {
  const services = [];
  const [frigate, go2rtc] = await Promise.all([
    (async () => {
      const isFrigate = (res) => res.ok && /<title>\s*Frigate\s*<\/title>/i.test(res.body || '');
      if (open.has(FRIGATE_HTTP_PORT)) {
        const res = await httpProbe(host, FRIGATE_HTTP_PORT, '/', 1500, { maxBody: 8192 });
        if (isFrigate(res)) return true;
      }
      if (open.has(FRIGATE_HTTPS_PORT)) {
        const res = await httpProbe(host, FRIGATE_HTTPS_PORT, '/', 1500, { secure: true, maxBody: 8192 });
        if (isFrigate(res)) return true;
      }
      return false;
    })(),
    (async () => {
      if (!open.has(GO2RTC_PORT)) return null;
      const res = await httpProbe(host, GO2RTC_PORT, '/api');
      if (!res.ok) return null;
      try {
        const info = JSON.parse(res.body);
        // Оба поля разом — подпись go2rtc; просто JSON с version мог бы
        // отдать кто угодно
        if (info && typeof info.version === 'string' && info.rtsp) return { version: info.version };
      } catch {
        // не JSON — не go2rtc
      }
      return null;
    })(),
  ]);
  if (frigate) services.push('Frigate');
  if (go2rtc) services.push(`go2rtc ${go2rtc.version}`);
  return { frigate, go2rtc, services };
}

/**
 * Проверяет один адрес.
 *
 * Порты опрашиваются разом, а разбираются по старшинству: брокер Wiren Board
 * важнее прочего, дальше узнаваемые соседи, и только в конце «просто живой
 * SSH». Так в ответе видно, что именно нашлось, а не только «хост есть».
 *
 * Видеосервисы (Frigate, go2rtc) — пометкой `services` к любой строке:
 * Home Assistant с go2rtc остаётся Home Assistant'ом. Но если сам хост
 * больше ничем не опознан (только SSH или свой порт), строка получает
 * вид «Frigate» / «go2rtc» — это и есть главное, что на нём стоит.
 *
 * `extraPort` — порт, который пользователь добавил руками на этот запуск
 * (форма «Поиск в сети», поле «ещё порт»): опрашивается наравне со всеми,
 * найденный открытым виден в списке портов у любого устройства, а если
 * ничего другого не опознано — устройство всё равно попадает в список.
 */
async function probeHost(host, extraPort, customApps = []) {
  // Порты своих программ (вкладка «Настройки») — к общему списку, без повторов
  const probePorts = [...new Set([
    ...PROBE_PORTS,
    ...(extraPort ? [extraPort] : []),
    ...customApps.flatMap((a) => a.ports),
  ])];
  const states = await Promise.all(probePorts.map((port) => probePort(host, port)));
  const open = new Set(probePorts.filter((_, i) => states[i]));
  const ports = [...open];

  const [base, video] = await Promise.all([
    classifyHost(host, open, ports, extraPort),
    identifyVideo(host, open),
  ]);

  let result = base;
  if (video.services.length) {
    if (!result.found || result.kind === 'ssh' || result.kind === 'custom-port') {
      result = {
        host,
        found: true,
        kind: video.frigate ? 'frigate' : 'go2rtc',
        ports,
        serial: null,
        // Вид уже в названии строки — в пометках остаётся только версия go2rtc
        services: video.frigate ? video.services.filter((s) => s !== 'Frigate') : [],
        note: video.go2rtc && !video.frigate ? `версия ${video.go2rtc.version}` : null,
      };
    } else {
      result = { ...result, services: video.services };
    }
  }

  // Свои программы: порт открыт — программа тут (ответ не проверяется).
  // Встроенное опознание не перебиваем: на Home Assistant с Immich строка
  // остаётся Home Assistant, а Immich — плашкой. Своим видом строка
  // становится, только если хост больше ничем не опознан
  const mine = customApps
    .map((a) => ({
      a,
      // «все порты» — подходит, только если открыты все; «любой» — хватит одного
      port: a.match === 'all' ? a.ports.every((p) => open.has(p)) : a.ports.some((p) => open.has(p)),
    }))
    .filter((m) => m.port)
    .map(({ a }) => ({
      id: a.id, name: a.name, color: a.color, proto: a.proto,
      // Кнопка «Открыть» — на порт, выбранный в настройках, и только если он открыт
      open_port: a.open_port && open.has(a.open_port) ? a.open_port : null,
      ports: a.ports.filter((p) => open.has(p)),
      // Набор из нескольких портов сразу — точный признак, точнее одного 8443
      strong: a.match === 'all' && a.ports.length > 1,
    }));
  if (!mine.length) return result;

  // Принтер (80+631+8443) совпал бы с UniFi по одному 8443 — а набор из трёх
  // портов говорит о принтере точнее. Такая программа перебивает встроенный вид
  // и становится первой в строке (по ней — название, цвет, «Открыть»)
  mine.sort((x, y) => Number(y.strong) - Number(x.strong));
  if (!result.found || mine[0].strong || ['ssh', 'custom-port'].includes(result.kind)) {
    return { host, found: true, kind: 'custom', ports, serial: null, note: null, custom_apps: mine };
  }
  return { ...result, custom_apps: mine };
}

/**
 * Контроллер UniFi Network: https://адрес:порт/status без входа отвечает
 * {"meta":{"rc":"ok","up":true,"server_version":"10.0.162","uuid":"…"}}.
 * Проверено на живом контроллере (.11); у точек доступа и прочих устройств
 * на тех же портах ответа нет.
 */
/**
 * UniFi OS Server (в виртуалке, не на железе Ubiquiti): /status отдаёт не JSON, а страницу входа,
 * но её <title> — «UniFi OS». Проверено на 192.168.1.6 (MAC bc:24:11 — виртуалка Proxmox, порт 11443).
 */
async function identifyUnifiOs(host, ports) {
  for (const port of ports) {
    const res = await httpProbe(host, port, '/', 2000, { secure: true, maxBody: 4096 });
    if (res.ok && /<title>\s*UniFi OS\s*<\/title>/i.test(res.body || '')) return true;
  }
  return false;
}

async function identifyUnifiController(host, ports) {
  for (const port of ports) {
    const res = await httpProbe(host, port, '/status', 2000, { secure: true, maxBody: 4096 });
    if (!res.ok) continue;
    try {
      const meta = (JSON.parse(res.body) || {}).meta || {};
      if (meta.server_version) return { version: String(meta.server_version) };
    } catch {
      // не JSON — не контроллер
    }
  }
  return null;
}

/**
 * Музыкальные плееры и усилители на платформе Linkplay (WiiM, Arylic и др.):
 * https://адрес/httpapi.asp?command=getStatusEx отдаёт JSON с проектом и
 * прошивкой «Linkplay…». Проверено на WiiM Amp (192.168.1.193): project
 * «WiiM_Amp_4layer», firmware «Linkplay.5.2.830149».
 */
async function identifyLinkplay(host) {
  const res = await httpProbe(host, 443, '/httpapi.asp?command=getStatusEx', 2000, { secure: true, maxBody: 8192 });
  if (!res.ok) return null;
  try {
    const info = JSON.parse(res.body);
    if (!info || !/linkplay/i.test(String(info.firmware || ''))) return null;
    const project = String(info.project || '');
    const vendor = /^wiim/i.test(project) ? 'WiiM' : null;
    return { vendor, note: `прошивка ${info.firmware}` };
  } catch {
    return null;
  }
}

/** Опознание по открытым портам — по старшинству, первое совпадение. */
async function classifyHost(host, open, ports, extraPort) {

  // Home Assistant — ПЕРВЫМ, до брокера. У HA свой Mosquitto на 1883
  // и всегда под паролем; если проверять брокер раньше, HA уезжал
  // в «Wiren Board (брокер под паролем)». Порт 8123 у контроллера
  // Wiren Board не бывает — этого достаточно, чтобы решить
  if (open.has(HA_PORT)) {
    const [res, ha] = await Promise.all([httpProbe(host, HA_PORT, '/'), readHaMdns(host)]);
    const server = String((res.headers || {}).server || '');
    // Home Assistant работает на aiohttp — это и есть его подпись. Саму
    // страницу увидеть удаётся не всегда: за обратным прокси он отвечает
    // редиректом, и в теле только «307 Temporary Redirect»
    const sure =
      ha || (res.ok && (/home\s*assistant|hass/i.test(res.body || '') || /aiohttp/i.test(server)));
    return {
      host,
      found: true,
      kind: 'homeassistant',
      ports,
      serial: null,
      ha,
      note: sure ? null : 'порт 8123 открыт, но страница не представилась',
    };
  }

  // HA бывает и без 8123: после смены `server_port` в настройках или за
  // прокси он отвечает на 80 (живой случай: 8123 закрыт, на 80 страница
  // «Home Assistant»). Опознаём по заголовку страницы, а не по порту: на 80
  // сидят и камеры, и Wiren Board. Проверка ДО брокера — по той же причине,
  // что и выше: у HA свой Mosquitto под паролем
  if (open.has(80)) {
    const res = await httpProbe(host, 80, '/');
    // Keenetic/Netcraze сам называет себя в заголовке `Ndm-Sysmode: router`
    // (ndm — их прошивка). Раньше такой хост не опознавался и выпадал
    // из списка целиком, хотя 192.168.1.1 отвечал на 80 и 443
    const ndm = res.ok && (res.headers || {})['ndm-sysmode'];
    if (ndm) {
      return {
        host,
        found: true,
        kind: 'router',
        // Режим устройства: router — роутер; extender — Keenetic работает
        // как точка доступа (ретранслятор), а не как роутер. Подпись выбирает страница
        mode: String(ndm),
        ports,
        serial: null,
        note: null,
      };
    }
    if (res.ok && /<title>\s*Home Assistant\s*<\/title>/i.test(res.body || '')) {
      return {
        host,
        found: true,
        kind: 'homeassistant',
        ports,
        serial: null,
        ha: await readHaMdns(host),
        note: 'работает на порту 80, а не на 8123',
      };
    }
  }

  if (open.has(MQTT_PORT)) {
    const res = await readSystemTopics(host);
    if (res.ok) {
      const info = res.info || {};
      return {
        host,
        found: true,
        kind: 'wb',
        ports,
        serial: info['Short SN'] || null,
        hw: info['HW Revision'] || null,
        release: info['Release name'] || null,
        batch: info['Batch No'] || null,
        note: null,
      };
    }
    // Брокер с паролем без паспорта — это НЕ основание писать «Wiren Board»:
    // так же выглядит любой Mosquitto с авторизацией. Говорим ровно то,
    // что знаем, — широкое совпадение здесь было бы тихой ложью
    if (res.authRequired) {
      return {
        host,
        found: true,
        kind: 'mqtt-auth',
        ports,
        serial: null,
        note: 'MQTT-брокер под паролем — паспорт прочитать нельзя; может быть и Wiren Board с закрытым брокером',
      };
    }
    return {
      host,
      found: true,
      kind: 'mqtt',
      ports,
      serial: null,
      note: 'на 1883 есть MQTT-брокер, но это не Wiren Board',
    };
  }

  // Камеру проверяем раньше UniFi: у Hikvision бывает открыт тот же 8443,
  // и по одному порту она уезжала в «UniFi OS»
  const camera = await identifyCamera(host, open);
  if (camera && camera.sure) {
    return {
      host,
      found: true,
      kind: 'camera',
      ports,
      serial: null,
      vendor: camera.vendor,
      // Имя производителя уже стоит в названии строки — повторять его
      // в пояснении незачем
      note: camera.vendor ? null : 'камера или видеорегистратор',
    };
  }

  // Гипервизор Proxmox: его веб-интерфейс на 8006 больше ни у кого не стоит
  if (open.has(PROXMOX_PORT)) {
    return { host, found: true, kind: 'proxmox', ports, serial: null, note: null };
  }

  // UniFi: 8443 у контроллера сети, 11443 у UniFi OS на Dream Machine
  const unifi = UNIFI_PORTS.filter((p) => open.has(p));
  if (unifi.length) {
    // Порты 8443/8080 открыты и у контроллера, и у других устройств UniFi (сверено
    // на живой сети: четыре адреса с одинаковым набором портов, контроллер из них один).
    // Отличает ответ /status: только у UniFi Network он отдаёт версию сервера
    const controller = await identifyUnifiController(host, unifi);
    // UniFi OS на Cloud Key / консолях Ubiquiti отдаёт страницу «UniFi OS» на 443 (сверено на UCK-G2-Plus 6.0.19), не только на 11443
    const unifiOs = !controller && (await identifyUnifiOs(host, open.has(HTTPS_PORT) ? [...unifi, HTTPS_PORT] : unifi));
    if (!controller && !unifiOs) {
      const player = await identifyLinkplay(host);
      if (player) {
        return {
          host,
          found: true,
          kind: 'player',
          vendor: player.vendor,
          ports,
          serial: null,
          note: player.note,
        };
      }
    }
    return {
      host,
      found: true,
      kind: 'unifi',
      role: controller ? 'controller' : unifiOs ? 'os' : 'device',
      ports,
      serial: null,
      note: controller ? `версия ${controller.version}` : null,
    };
  }

  // Modbus TCP: порт узнаваем сам по себе, протокол не опрашиваем —
  // устройств с 502/503 много разных, а до конкретного производителя
  // добираться не нужно, достаточно показать «тут ПЛК или шлюз»
  const modbusPorts = MODBUS_PORTS.filter((p) => open.has(p));
  if (modbusPorts.length) {
    return {
      host,
      found: true,
      kind: 'modbus',
      ports,
      serial: null,
      note: `порт ${modbusPorts.join(', ')} (Modbus TCP) открыт — вероятно, ПЛК или шлюз`,
    };
  }

  // RTSP есть, но остальных признаков нет — видеопоток раздаёт что-то,
  // и это стоит показать, пусть и без имени
  if (camera) {
    return {
      host,
      found: true,
      kind: 'camera',
      ports,
      serial: null,
      vendor: null,
      note: 'отдаёт RTSP — камера или регистратор',
    };
  }

  // Ничего узнаваемого, но живой SSH означает, что хост всё-таки есть
  if (open.has(SSH_PORT)) {
    return {
      host,
      found: true,
      kind: 'ssh',
      ports,
      serial: null,
      note: null,
    };
  }

  // Свой порт пользователь добавил специально — раз он открыт, хост
  // стоит показать, даже если больше ничего не откликнулось
  const plain = [extraPort, ...PLAIN_PORTS].find((p) => p && open.has(p));
  if (plain) {
    return {
      host,
      found: true,
      kind: 'custom-port',
      ports,
      serial: null,
      note: `порт ${plain} открыт`,
    };
  }

  // Порты отдаём и у «не найден»: если адрес окажется живым (ping/ARP), они покажутся в строке
  return { host, found: false, ports };
}

/**
 * Открытый 8443/11443 — не доказательство UniFi: тот же порт у плееров WiiM,
 * камер, принтеров (живой случай: музыкальный усилитель WiiM Amp в списке
 * подписался «UniFi OS»). Контроллер подтверждён ответом /status, а остальное
 * считаем устройством UniFi, только если MAC принадлежит Ubiquiti. Нет MAC
 * (чужая подсеть, VPN) или MAC другой — это просто «открыт порт».
 */
function demoteFakeUnifi(r) {
  if (r.kind !== 'unifi' || r.role === 'controller' || r.role === 'os') return;
  if (/ubiquiti/i.test(r.mac_vendor || '')) return;
  const web = r.ports.filter((p) => UNIFI_PORTS.includes(p));
  r.kind = 'custom-port';
  delete r.role;
  r.note = `порт ${web.join(', ')} открыт`;
}

/**
 * Хост, который ничем не опознан (только SSH или «свой порт»), но MAC у него Apple, —
 * «Устройство Apple» (слово пользователя: Apple должен быть в списке видов). Тип по MAC не
 * определить (Apple TV, Mac, HomePod), поэтому вид общий; имя устройства — в строке из mDNS.
 * Без MAC (чужая подсеть, VPN) и у iPhone с частным адресом Wi-Fi вид не появится.
 */
function markApple(r) {
  if (!r.found || !['ssh', 'custom-port', 'alive'].includes(r.kind)) return;
  if (!/^apple\b/i.test(r.mac_vendor || '')) return;
  r.kind = 'apple';
  if (r.note === 'отвечает на ping' || r.note === 'виден в сети (ARP)') r.note = null;
}

/**
 * Перебирает диапазон адресов, отдавая результаты по мере готовности.
 *
 * `onResult` вызывается на каждый проверенный адрес — и на найденный,
 * и на пустой: по вторым считается прогресс.
 *
 * `shouldStop` спрашивается перед каждым адресом: перебор сотни адресов
 * бывает долгим, и человек должен иметь возможность его прервать.
 */
async function scanRange({ subnet, from, to, extraPort }, { onResult, shouldStop } = {}) {
  const hosts = [];
  for (let i = from; i <= to; i++) hosts.push(`${subnet}.${i}`);

  // Свои программы читаем один раз на поиск, а не на каждый адрес
  const customApps = apps.listRules();

  let next = 0;
  let stopped = false;

  const worker = async () => {
    for (;;) {
      if (stopped || (shouldStop && shouldStop())) {
        stopped = true;
        return;
      }
      const index = next++;
      if (index >= hosts.length) return;

      let result = await probeHost(hosts[index], extraPort, customApps);
      // Ни один порт не опознан, но адрес живой (слово пользователя: показывать все устройства,
      // которые есть в сети, — иначе телефоны, Apple TV, лампочки невидимы и человек о них не знает)
      if (!result.found) {
        const how = await netinfo.alive(result.host).catch(() => null);
        if (how) {
          result = {
            host: result.host,
            found: true,
            kind: 'alive',
            ports: result.ports || [],
            serial: null,
            note: how === 'arp' ? 'виден в сети (ARP)' : 'отвечает на ping',
          };
        }
      }
      // MAC, производитель и имя — только найденным: у пустых адресов спрашивать нечего
      if (result.found) Object.assign(result, await netinfo.describe(result.host).catch(() => ({})));
      demoteFakeUnifi(result);
      markApple(result);
      if (onResult) onResult(result);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, hosts.length) }, () => worker())
  );

  return { total: hosts.length, stopped };
}

/** Разбор и проверка диапазона: числа приходят из формы, им верить нельзя. */
function parseRange({ subnet, from, to, extraPort }) {
  const base = String(subnet || '').trim();
  // Три первых октета: 192.168.1 — маска /24, единственная, с которой
  // перебор имеет смысл по времени
  if (!/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(base)) {
    throw Object.assign(new Error('Подсеть указывается тремя числами, например 192.168.1'), {
      code: 'BAD_REQUEST',
    });
  }
  if (base.split('.').some((part) => Number(part) > 255)) {
    throw Object.assign(new Error('В подсети есть число больше 255'), { code: 'BAD_REQUEST' });
  }

  const start = Number(from);
  const end = Number(to);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 254 || start > end) {
    throw Object.assign(new Error('Диапазон адресов должен быть от 1 до 254, начало не больше конца'), {
      code: 'BAD_REQUEST',
    });
  }

  // Порт из поля «ещё порт» — не обязателен; пустое значение не проверяем.
  // Если указан — целое число в допустимом диапазоне TCP-портов
  let port;
  if (extraPort !== undefined && extraPort !== null && String(extraPort).trim() !== '') {
    port = Number(extraPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error('Порт должен быть целым числом от 1 до 65535'), {
        code: 'BAD_REQUEST',
      });
    }
  }

  return { subnet: base, from: start, to: end, extraPort: port };
}

/**
 * Производитель камеры по одному адресу — для камеры, добавленной руками:
 * те же проверки ответом, что и при поиске (ISAPI Hikvision, magicBox Dahua).
 */
async function cameraVendor(host) {
  const ports = [HTTP_PORT, RTSP_PORT, CAMERA_SDK_PORT, DAHUA_SDK_PORT];
  const states = await Promise.all(ports.map((p) => probePort(host, p)));
  const cam = await identifyCamera(host, new Set(ports.filter((_, i) => states[i])));
  return cam && cam.vendor ? cam.vendor.toLowerCase() : null; // dahua | hikvision | bas-ip
}

module.exports = { PROBE_PORTS, scanRange, probeHost, parseRange, cameraVendor, CONCURRENCY };
