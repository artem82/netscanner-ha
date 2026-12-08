'use strict';

// Net Scanner внутри Home Assistant: только «Сеть», «Снифер» и «Настройки».
// Заказчиков, камер, вкладки «Роутер», Proxmox и VPN здесь нет вовсе — их маршруты не
// подключаются: HA стоит у заказчика, и чужие данные там лежать не должны. Из паролей
// хранится один — от роутера Keenetic, который человек сам вписал в «Снифере».
// Что сюда копируется при сборке и чем две программы отличаются — md/HA.md.

process.env.NET_HA = '1'; // до require: модули данных смотрят на это при запуске

const fs = require('fs');
const path = require('path');
const express = require('express');
const { mountScan } = require('./scanRoutes');
const { mountApps } = require('./appsRoutes');
const { mountSniffer } = require('./snifferRoutes');
const sniffer = require('./sniffer');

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
mountSniffer(app);

// Остановка или перезапуск приложения: выйти из роутера, иначе сессия висит на нём до часа,
// а их число у Keenetic ограничено
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    setTimeout(() => process.exit(0), 5000).unref(); // роутер не отвечает — не держим остановку
    sniffer.stopAll().finally(() => process.exit(0));
  });
}

process.on('unhandledRejection', (err) => {
  console.error('Необработанная ошибка (сервер продолжает работу):', err && err.message ? err.message : err);
});

app.listen(PORT, () => console.log(`Net Scanner для Home Assistant запущен, порт ${PORT}`));
