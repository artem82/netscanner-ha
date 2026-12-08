'use strict';

// Net Scanner внутри Home Assistant: только «Сеть» и «Настройки».
// Заказчиков, паролей, камер, роутера и VPN здесь нет вовсе — эти модули даже не
// подключаются и в приложение не копируются: HA стоит у заказчика, и чужие данные
// там лежать не должны.

const fs = require('fs');
const path = require('path');
const express = require('express');
const { mountScan } = require('./scanRoutes');
const { mountApps } = require('./appsRoutes');

const PORT = process.env.PORT || 8099;
// Приложение работает в сети хоста, и без этой проверки любой в локальной сети открыл бы
// сканер в обход пароля Home Assistant. 172.30.32.2 — прокси HA (ingress).
// HA_ALLOW — только для проверки на своём компьютере
const ALLOWED = (process.env.HA_ALLOW || '172.30.32.2').split(',');
const PUBLIC = path.join(__dirname, '..', 'public');
const VERSION = require('../package.json').version;
const STARTED_AT = new Date().toISOString();

const app = express();

app.use((req, res, next) => {
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!ALLOWED.includes(ip)) return res.status(403).send('Откройте Net Scanner из меню Home Assistant');
  next();
});
app.use(express.json());

app.use('/vendor/mdi', express.static(path.join(__dirname, '..', 'node_modules', '@mdi', 'font'), { maxAge: '30d' }));

// Метка data-ha говорит странице спрятать разделы, которых здесь нет
app.get(['/', '/index.html'], (req, res) => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  res.set('Cache-Control', 'no-cache').type('html').send(html.replace('<html lang="ru"', '<html lang="ru" data-ha'));
});
app.use(express.static(PUBLIC, { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

app.get('/api/version', (req, res) => res.json({ version: VERSION, started_at: STARTED_AT }));

// Внутренние сети Docker в подсказках подсетей только путали бы
mountScan(app, { interfaceOk: (name) => !/^(docker|hassio|veth|br-)/.test(name) });
mountApps(app);

process.on('unhandledRejection', (err) => {
  console.error('Необработанная ошибка (сервер продолжает работу):', err && err.message ? err.message : err);
});

app.listen(PORT, () => console.log(`Net Scanner для Home Assistant запущен, порт ${PORT}`));
