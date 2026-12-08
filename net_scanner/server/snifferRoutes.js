'use strict';

// Снифер и «IP-приложения»: общие для обычной программы и приложения Home Assistant.

const express = require('express');
const sniffer = require('./sniffer');
const snifferRouter = require('./snifferRouter');
const ipApps = require('./ipApps');

const sendError = (res, err) =>
  res.status(err.status || 500).json({ error: { message: err.message || 'Ошибка' } });

// Один разбор ошибок на все маршруты — и для обычных, и для долгих (опрос роутера)
const route = (handler) => async (req, res) => {
  try {
    res.json(await handler(req));
  } catch (err) {
    sendError(res, err);
  }
};

function mountSniffer(app) {
  // IP-приложения: подсеть → название; список целиком (server/ipApps.js)
  app.get('/api/ip-apps', route(() => ipApps.list()));
  app.put('/api/ip-apps', route((req) => ipApps.save(req.body)));

  // Роутер снифера — свой, не из заказчика (server/snifferRouter.js); сохраняется кнопкой «Сохранить»
  app.get('/api/sniffer/router', route(() => snifferRouter.get()));
  app.put('/api/sniffer/router', route((req) => snifferRouter.save(req.body)));

  // «Скан сети» снифера: клиенты роутера и VPN-подключения — для списка «Устройство»
  app.post('/api/sniffer/scan', route((req) => sniffer.scan(req.body || {})));

  // Один опрос таблицы соединений
  app.post('/api/router/conntrack', route((req) => sniffer.poll(req.body || {})));

  // «Стоп» — выйти из сессии роутера сразу (иначе выйдет сам через минуту без опроса).
  // sendBeacon при закрытии страницы шлёт тело текстом — разбираем сами
  app.post('/api/router/conntrack/stop', express.text({ type: '*/*' }), route((req) =>
    sniffer.stop(typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {})));
}

module.exports = { mountSniffer };
