'use strict';

// Поиск по сети: подсказки подсетей, сам перебор и последний результат.
// Отдельный модуль, чтобы одним кодом пользовались обычная программа (index.js)
// и приложение Home Assistant (ha.js), где заказчиков и камер нет.

const os = require('os');
const scan = require('./scan');
const lastScan = require('./lastScan');

/**
 * hooks — то, что есть только в полной программе:
 *   known()         подсети объектов из студий;
 *   interfaceOk(n)  показывать ли интерфейс в подсказках;
 *   currentId()     чей это поиск (id заказчика);
 *   begin()         на каждый поиск: { result(r), extra(), failed() }.
 */
function mountScan(app, hooks = {}) {
  const known = hooks.known || (() => ({ subnets: [], studios: [] }));
  const interfaceOk = hooks.interfaceOk || (() => true);
  const currentId = hooks.currentId || (() => null);
  const begin = hooks.begin || (() => ({}));

  /**
   * Подсказки для формы: подсети, которые видит сама машина, и подсети
   * объектов из обеих студий.
   *
   * VPN-подключение (SSTP, OpenVPN) попадает сюда отдельным интерфейсом
   * с маской /32. Его собственная подсеть для поиска бесполезна: у туннеля
   * адрес вида 172.16.x.x, а объект стоит за ним в 192.168.x.x. Поэтому
   * подсети объектов идут первыми — они и есть правильная подсказка.
   */
  app.get('/api/scan/interfaces', (req, res) => {
    const list = [];
    for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
      if (!interfaceOk(name)) continue;
      for (const addr of addresses || []) {
        if (addr.family !== 'IPv4' || addr.internal) continue;
        const parts = addr.address.split('.');
        list.push({
          name,
          address: addr.address,
          subnet: parts.slice(0, 3).join('.'),
          point_to_point: addr.netmask === '255.255.255.255',
        });
      }
    }
    const sites = known();
    res.json({ interfaces: list, known_subnets: sites.subnets, studios: sites.studios });
  });

  app.post('/api/scan', async (req, res) => {
    let range;
    try {
      range = scan.parseRange(req.body || {});
    } catch (err) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: err.message } });
    }

    // Перебор сотни адресов идёт минуту и больше — находки отдаются потоком
    // NDJSON, чтобы появлялись по мере обнаружения, а не разом в конце.
    // Тип — text/event-stream, хотя внутри строки NDJSON (страница читает их сама):
    // всё с «json» в типе Home Assistant сжимает, сжатие копит мелкие порции, и внутри
    // HA результаты приходили только после конца поиска
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    const send = (msg) => {
      res.write(JSON.stringify(msg) + '\n');
      if (typeof res.flush === 'function') res.flush();
    };

    // Закрыли вкладку или нажали «Остановить» — продолжать перебор незачем.
    // Слушаем ответ, а не запрос: у `req` close срабатывает сразу после
    // прочтения тела, у `res` — при действительно разорванном соединении
    let aborted = false;
    res.on('close', () => {
      aborted = true;
    });

    const session = begin();
    const customerId = currentId();
    const found = [];
    const startedAt = Date.now();
    send({ type: 'start', total: range.to - range.from + 1, ...range });
    try {
      const result = await scan.scanRange(range, {
        shouldStop: () => aborted,
        onResult: (r) => {
          // Закрытая вкладка тоже конец поиска: уже найденное не теряем (см. ниже)
          if (aborted) return;
          if (session.result) session.result(r);
          if (r.found) found.push(r);
          send({ type: 'result', ...r });
        },
      });
      // Останов тоже сохраняем (с пометкой «неполный»): камеры уже стёрты, и
      // без записи после «Остановить» остался бы пустой список
      lastScan.save(customerId, {
        range: { subnet: range.subnet, from: range.from, to: range.to },
        complete: !aborted && !result.stopped,
        devices: found,
        duration_ms: Date.now() - startedAt,
        ...(session.extra ? session.extra() : {}),
      });
      if (!aborted) {
        send({ type: 'done', ...result });
        res.end();
      }
    } catch (err) {
      if (session.failed) session.failed();
      if (!aborted) {
        send({ type: 'error', message: err.message || 'Поиск не удался' });
        res.end();
      }
    }
  });

  // Последний поиск выбранного заказчика — страница показывает его, пока
  // человек не запустил новый
  app.get('/api/scan/last', (req, res) => {
    const s = lastScan.load(currentId());
    res.json(s ? { saved_at: s.saved_at, range: s.range, complete: s.complete, duration_ms: s.duration_ms, devices: s.devices || [] } : {});
  });
}

module.exports = { mountScan };
