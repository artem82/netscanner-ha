'use strict';

// «Настройки → программы и порты»: общие для обычной программы и приложения Home Assistant.

const scan = require('./scan');
const apps = require('./apps');

const sendError = (res, err) =>
  res.status(err.status || 500).json({ error: { message: err.message || 'Ошибка' } });

function mountApps(app) {
  app.get('/api/apps', (req, res) => res.json(apps.list()));

  // Все порты, которые сканер проверяет на каждом адресе, и кто их использует:
  // встроенные виды, вшитые метки, свои программы. Порт из поля «ещё порт»
  // добавляет страница — сервер его не знает
  app.get('/api/apps/ports', (req, res) => {
    const cfg = apps.list();
    const rows = new Map();
    const put = (port, name) => {
      if (!rows.has(port)) rows.set(port, []);
      if (name && !rows.get(port).includes(name)) rows.get(port).push(name);
    };
    for (const p of scan.PROBE_PORTS) put(p, null);
    for (const b of cfg.builtin) for (const m of b.ports.match(/\d+/g) || []) put(Number(m), b.name);
    for (const a of [...cfg.presets, ...cfg.custom]) for (const p of a.ports) put(p, a.name);
    res.json({ ports: [...rows].map(([port, who]) => ({ port, who })).sort((x, y) => x.port - y.port) });
  });

  // Цвет встроенного вида; { color: null } — вернуть заводской
  app.put('/api/apps/builtin/:id', (req, res) => {
    try {
      apps.setBuiltinColor(req.params.id, (req.body || {}).color ?? null);
      res.json(apps.list());
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/apps', (req, res) => {
    try {
      apps.add(req.body);
      res.json(apps.list());
    } catch (err) {
      sendError(res, err);
    }
  });

  app.put('/api/apps/:id', (req, res) => {
    try {
      apps.update(req.params.id, req.body);
      res.json(apps.list());
    } catch (err) {
      sendError(res, err);
    }
  });

  app.delete('/api/apps/:id', (req, res) => {
    try {
      apps.remove(req.params.id);
      res.json(apps.list());
    } catch (err) {
      sendError(res, err);
    }
  });

  // Вшитая метка (Принтер) — к заводским настройкам
  app.post('/api/apps/:id/reset', (req, res) => {
    apps.resetPreset(req.params.id);
    res.json(apps.list());
  });
}

module.exports = { mountApps };
