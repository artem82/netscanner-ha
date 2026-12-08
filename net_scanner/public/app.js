'use strict';

// Net Scanner — поиск устройств объекта в сети. Вынесен из WB Studio
// и HA Studio в отдельное приложение, чтобы дорабатывать в одном месте.
//
// Перебор идёт TCP-соединениями по таблице маршрутов — работает и через
// VPN, куда широковещательные запросы обычных сканеров не попадают.

const el = (id) => document.getElementById(id);

// Период обновления NTP по умолчанию, минут (слово пользователя: 700) — должен совпадать с NTP_PERIOD_DEFAULT в cameras.js.
// Объявлен здесь, а не рядом с окном настроек камеры: поле на вкладке «Камеры» читает его при загрузке страницы,
// и объявление ниже по файлу роняло весь скрипт («Cannot access before initialization»)
const DEFAULT_NTP_PERIOD = 700;

let scanAbort = null;

// ---------- Утилиты ----------

function showToast(kind, text) {
  const toast = document.createElement('div');
  toast.className = `toast toast-${kind}`;
  toast.textContent = text;
  const remove = () => {
    toast.classList.add('toast-hiding');
    setTimeout(() => toast.remove(), 200);
  };
  toast.addEventListener('click', remove);
  el('toasts').appendChild(toast);
  setTimeout(remove, kind === 'error' ? 8000 : 4000);
}

async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    if (res.status === 404) {
      throw new Error('Сервер не знает этого запроса — он запущен до обновления программы. Перезапустите Net Scanner.');
    }
    throw new Error(`Сервер ответил не по делу (код ${res.status}). Проверьте, что он запущен.`);
  }
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function copyToClipboard(text, okMessage = 'Скопировано') {
  try {
    await navigator.clipboard.writeText(text);
    showToast('success', okMessage);
  } catch {
    if (copyByField(text)) showToast('success', okMessage);
    else showToast('error', 'Не удалось скопировать — выделите текст вручную');
  }
}

// По http (Home Assistant в локальной сети) navigator.clipboard браузер не даёт —
// копируем старым способом, через выделенное скрытое поле
function copyByField(text) {
  const field = document.createElement('textarea');
  field.value = text;
  field.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(field);
  field.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    // браузер запретил — скажем об этом выше
  }
  field.remove();
  return ok;
}

async function readNdjson(res, onMessage) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n');
    buffer = parts.pop();
    for (const line of parts) {
      if (line.trim()) onMessage(JSON.parse(line));
    }
  }
  if (buffer.trim()) onMessage(JSON.parse(buffer));
}

/** «Имя объекта (WB Studio)» — объект и программа, где он заведён. */
function siteLabel(ref) {
  return `${ref.name} (${ref.studio})`;
}

// Страница внутри Home Assistant (server/ha.js): есть только «Сеть» и «Настройки»
const IN_HA = document.documentElement.hasAttribute('data-ha');

// ---------- Подсказки подсетей ----------

async function fillScanSubnet() {
  const field = el('scan-subnet');
  const hints = el('scan-hints');
  hints.innerHTML = '';
  try {
    const res = await fetch('api/scan/interfaces');
    const body = await readJson(res);
    const interfaces = body.interfaces || [];
    const known = body.known_subnets || [];

    // Подсети объектов первыми: у VPN-туннеля свой адрес, а объект стоит
    // за ним в другой подсети — подсказка по интерфейсу там бесполезна
    const options = [];
    const seen = new Set();
    const add = (subnet, title) => {
      if (seen.has(subnet)) return;
      seen.add(subnet);
      options.push({ subnet, title });
    };
    for (const k of known) add(k.subnet, k.sites.map(siteLabel).join('\n'));
    for (const i of interfaces.filter((x) => !x.point_to_point)) add(i.subnet, `интерфейс ${i.name}, ${i.address}`);
    for (const i of interfaces.filter((x) => x.point_to_point)) add(i.subnet, `туннель ${i.name}, ${i.address}`);

    if (!field.value.trim() && options.length) field.value = options[0].subnet;
    for (const opt of options.slice(0, 12)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'scan-chip';
      chip.textContent = `${opt.subnet}.x`;
      chip.title = opt.title;
      chip.addEventListener('click', () => {
        field.value = opt.subnet;
        field.focus();
      });
      hints.appendChild(chip);
    }

    // Студия не нашлась — подсказок меньше; пусть будет видно почему
    const missing = (body.studios || []).filter((s) => !s.ok);
    el('net-studios').textContent = missing.length
      ? `Нет объектов из: ${missing.map((s) => `${s.name} — ${s.error}`).join('; ')}`
      : '';
  } catch {
    // Не вышло — человек впишет подсеть сам
  }
}

// ---------- Заказчики ----------
// Подсеть, диапазон, «ещё порт» и логин камер хранятся на сервере по
// заказчикам (data/customers.json): не вбивать заново на каждом объекте.
// Панель справа от полей поиска: список, под ним — правка выбранного.

let customerList = [];
let activeCustomer = null;
let creatingCustomer = false; // «+ Новый»: форма открыта, записи ещё нет

const currentCustomer = () => customerList.find((c) => c.id === activeCustomer) || null;

/** «192.168.1 · 2–251 · порт 8081» — то, что запоминается из полей поиска. */
function rangeText(v) {
  const parts = [];
  if (v.subnet) parts.push(v.subnet);
  if (v.from || v.to) parts.push(`${v.from || '?'}–${v.to || '?'}`);
  if (v.port) parts.push(`порт ${v.port}`);
  return parts.join(' · ') || 'подсеть не задана';
}

/** Поля поиска → то, что запоминается у заказчика. */
function scanFormValues() {
  return {
    subnet: el('scan-subnet').value.trim(),
    from: el('scan-from').value,
    to: el('scan-to').value,
    port: el('scan-port').value.trim(),
  };
}

/** Диапазон заказчика — из полей карточки «Диапазон поиска». */
function readCustomerRange() {
  return {
    subnet: el('cust-subnet').value.trim(),
    from: el('cust-from').value,
    to: el('cust-to').value,
    port: el('cust-port').value.trim(),
  };
}

/** Поля диапазона — из заказчика; у нового (записи ещё нет) — из полей поиска. */
function fillCustomerRange() {
  const v = currentCustomer() || scanFormValues();
  el('cust-subnet').value = v.subnet || '';
  el('cust-from').value = v.from || '';
  el('cust-to').value = v.to || '';
  el('cust-port').value = v.port ?? '';
}

// Состояние сохранения рядом с обеими кнопками «Сохранить»: пользователь вводил
// адреса и не видел, что их надо сохранить, — правки терялись при смене вкладки
let saveStateTimer = null;
let customerDirty = false;

function setSaveState(state) {
  customerDirty = state === 'dirty';
  clearTimeout(saveStateTimer);
  for (const node of document.querySelectorAll('[data-save-state]')) {
    node.className = `net-save-state${state ? ` is-${state}` : ''}`;
    node.textContent = state === 'dirty' ? '● есть несохранённые изменения' : state === 'saved' ? '✓ Сохранено' : '';
  }
  if (state === 'saved') saveStateTimer = setTimeout(() => setSaveState(''), 4000);
}

/** Несохранённые правки есть — спросить, прежде чем их затирать. */
function confirmDiscard() {
  return !customerDirty || window.confirm('Есть несохранённые изменения заказчика. Отбросить их?');
}

/** По алфавиту (русские буквы, без учёта регистра и цифр как чисел: «Дом 400» перед «Дом 600»). */
const customersSorted = () =>
  [...customerList].sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true, sensitivity: 'base' }));

/** Все слова запроса есть в имени или примечании; «е» и «ё» не различаем. */
function matchCustomer(c, query) {
  const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');
  const text = norm(`${c.name} ${c.note || ''}`);
  return norm(query).split(/\s+/).every((word) => text.includes(word));
}

/** Список слева на «Заказчиках» — с учётом строки поиска. */
function renderCustomerList() {
  const list = el('cust-list');
  const found = customersSorted().filter((x) => matchCustomer(x, el('cust-search').value));
  list.innerHTML = !customerList.length
    ? '<div class="net-cust-empty">Заказчиков пока нет. «+ Новый» — запомнить подсеть, диапазон и логин камер.</div>'
    : found.length
      ? ''
      : '<div class="net-cust-empty">Никого не нашлось.</div>';
  for (const x of found) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'net-cust-item' + (x.id === activeCustomer ? ' net-cust-active' : '');
    item.innerHTML =
      `<span class="net-cust-top"><span class="net-cust-name">${escapeHtml(x.name)}</span>` +
      (x.note ? `<span class="net-cust-note" title="${escapeHtml(x.note)}">${escapeHtml(x.note)}</span>` : '') +
      '</span>' +
      `<span class="net-cust-meta">${escapeHtml(rangeText(x))}${x.username ? ` · логин ${escapeHtml(x.username)}` : ''}</span>`;
    item.addEventListener('click', () => selectCustomer(x.id));
    list.appendChild(item);
  }
}

el('cust-search').addEventListener('input', renderCustomerList);

function renderCustomers() {
  const c = currentCustomer();
  renderCustomerList();
  syncCustomerPickers();
  el('cust-edit').classList.toggle('hidden', !c && !creatingCustomer);
  el('cust-links-card').classList.toggle('hidden', !c && !creatingCustomer);
  el('cust-range-card').classList.toggle('hidden', !c && !creatingCustomer);
  el('cust-savebar').classList.toggle('hidden', !c && !creatingCustomer);
  el('cust-delete').classList.toggle('hidden', !c);
  el('cam-owner').innerHTML = c
    ? `<span class="net-cam-owner-label">Заказчик</span> ${escapeHtml(c.name)}`
    : '<span class="net-cam-owner-label">Заказчик не выбран</span> камеры входят под общим логином';
}

// Адреса и доступы объекта — как в таблице «Адреса объектов». Типы и порядок
// те же, плюс отдельная строка локального Home Assistant (всегда две: внешний
// и локальный); у типа может быть несколько строк (три Wiren Board) — тогда подписи
// «Wiren Board (1)», «(2)», «(3)»
const LINK_TYPES = [
  // Роутер — две строки, как Home Assistant: внешний (имя.keenetic.pro, netcraze.pro)
  // и локальный (цифрами)
  { type: 'routerext', label: 'Роутер · внешний', icon: 'router-wireless' },
  { type: 'router', label: 'Роутер · локальный', icon: 'router-wireless' },
  { type: 'ha', label: 'Home Assistant · внешний', icon: 'home-assistant', color: '#4f8cff' },
  { type: 'halocal', label: 'Home Assistant · локальный', icon: 'home-assistant', color: '#a672f0' },
  { type: 'wb', label: 'Wiren Board', icon: 'lightning-bolt', color: '#3fb950' },
  { type: 'unifi', label: 'UniFi Controller', icon: 'wifi' },
  { type: 'proxmox', label: 'Proxmox', icon: 'server', color: '#e0a03e' },
  { type: 'nvr', label: 'Регистратор', icon: 'cctv' },
];
const LINK_META = Object.fromEntries(LINK_TYPES.map((t) => [t.type, t]));

/**
 * Куда вести «Открыть». В таблице бывают голые адреса (192.168.1.5:8006):
 * Proxmox и UniFi отвечают по https, остальным ставим http.
 */
function linkHref(type, url) {
  const u = String(url || '').trim();
  if (!u) return null;
  if (/^https?:\/\//i.test(u)) return u;
  return `${type === 'proxmox' || type === 'unifi' ? 'https' : 'http'}://${u}`;
}

const emptyLinks = () => LINK_TYPES.map((t) => ({ type: t.type, url: '', username: '', password: '' }));

/** Подписи строк: если у типа несколько строк — с номером в скобках. */
function relabelLinkRows() {
  const lines = [...el('cust-links').querySelectorAll('.net-link-row')];
  for (const line of lines) {
    const same = lines.filter((l) => l.dataset.type === line.dataset.type);
    const meta = LINK_META[line.dataset.type];
    const n = same.indexOf(line) + 1;
    line.querySelector('.net-link-text').textContent = same.length > 1 ? `${meta.label} (${n})` : meta.label;
  }
}

// Справа от заголовка «Адреса и доступы» мелко — когда объект сканировали последний раз
function renderCustScan(c) {
  const ls = c?.last_scan;
  const when = el('cust-links-scan');
  when.classList.toggle('hidden', !c);
  when.innerHTML = !c
    ? ''
    : ls
      ? `<i class="mdi mdi-radar"></i> последний поиск ${escapeHtml(new Date(ls.at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }))}` +
        `${ls.range?.subnet ? ` · ${escapeHtml(`${ls.range.subnet}.${ls.range.from}–${ls.range.to}`)}` : ''} · найдено ${ls.found}` +
        (ls.complete ? '' : ' · <span class="net-cam-warn">неполный</span>')
      : '<i class="mdi mdi-radar"></i> поиска ещё не было';
}

// При входе на вкладку «Заказчики» освежаем только дату поиска (поиск мог пройти
// на вкладке «Сеть»); поля карточки не перерисовываем — правки не теряются
async function refreshCustScans() {
  try {
    const data = await readJson(await fetch('api/customers'));
    for (const fresh of data.customers || []) {
      const mine = customerList.find((x) => x.id === fresh.id);
      if (mine) mine.last_scan = fresh.last_scan;
    }
    renderCustScan(currentCustomer());
  } catch {
    // не получилось — останется прежняя дата
  }
}

// links — готовый список строк (когда добавили строку руками и перерисовываем с несохранёнными правками); без него — из заказчика
function renderCustomerLinks(links) {
  const c = currentCustomer();
  el('cust-links-card').classList.toggle('hidden', !c && !creatingCustomer);
  // Имя объекта — своим цветом и с иконкой: это объект, а не часть заголовка
  el('cust-links-title').innerHTML = c
    ? `Адреса и доступы <span class="net-cust-obj">— <i class="mdi mdi-home-city-outline"></i> ${escapeHtml(c.name)}</span>`
    : 'Адреса и доступы';
  renderCustScan(c);
  const box = el('cust-links');
  box.innerHTML = '';
  for (const v of links || (c && c.links) || emptyLinks()) {
    const meta = LINK_META[v.type];
    const line = document.createElement('div');
    line.className = 'net-link-row';
    line.dataset.type = v.type;
    if (v.type === 'router') line.classList.add('net-link-row-router'); // логин и пароль роутера — в шестерёнке
    // Цвет — и значку, и надписи: так строки с цветом читаются из списка сразу
    line.innerHTML =
      `<span class="net-link-name"${meta.color ? ` style="color:${meta.color}"` : ''}><i class="mdi mdi-${meta.icon}"></i><span class="net-link-text"></span></span>` +
      `<input type="text" class="lk-url" placeholder="адрес" spellcheck="false" autocomplete="off" value="${escapeHtml(v.url || '')}" />` +
      `<input type="text" class="lk-user" placeholder="логин" spellcheck="false" autocomplete="off" value="${escapeHtml(v.username || '')}" />` +
      `<input type="text" class="lk-pass" placeholder="пароль" spellcheck="false" autocomplete="off" value="${escapeHtml(v.password || '')}" />` +
      `<span class="lk-actions">` +
      `<a class="btn btn-secondary btn-small lk-open" target="_blank" rel="noopener">→ Открыть</a>` +
      // Шестерёнка у каждой строки — одинаково красиво и на вырост; рабочие настройки пока только у роутера
      // Удаление строки — только в окне настроек (красная «Удалить»): лишняя кнопка в строке
      // сдвигала поле адреса и строки выходили неровно
      `<button type="button" class="btn btn-secondary btn-small lk-gear" title="Настройки">⚙</button></span>`;
    const open = line.querySelector('.lk-open');
    const refresh = () => {
      const href = linkHref(v.type, line.querySelector('.lk-url').value);
      if (href) open.href = href;
      else open.removeAttribute('href');
      open.classList.toggle('lk-off', !href);
    };
    line.querySelector('.lk-url').addEventListener('input', refresh);
    refresh();
    box.appendChild(line);
  }
  relabelLinkRows();
  updateGears();
}

/**
 * Шестерёнка светится жёлтым, если у строки записан логин или пароль: сразу видно,
 * где доступ уже есть. У роутера (обе строки) логин и пароль общие, лежат у заказчика;
 * у остальных — в самой строке
 */
function updateGears() {
  const routerFilled = Boolean(el('cust-router-user').value.trim() || el('cust-router-pass').value);
  for (const line of el('cust-links').querySelectorAll('.net-link-row')) {
    const isRouter = line.dataset.type === 'router' || line.dataset.type === 'routerext';
    const filled = isRouter ? routerFilled : Boolean(line.querySelector('.lk-user').value.trim() || line.querySelector('.lk-pass').value);
    line.querySelector('.lk-gear').classList.toggle('lk-gear-filled', filled);
  }
}

/** Строки адресов на странице → список для сохранения. */
function readCustomerLinks() {
  return [...el('cust-links').querySelectorAll('.net-link-row')].map((line) => ({
    type: line.dataset.type,
    url: line.querySelector('.lk-url').value.trim(),
    username: line.querySelector('.lk-user').value.trim(),
    password: line.querySelector('.lk-pass').value,
  }));
}

/** Поля правки — из выбранного заказчика (или пустые у нового). */
function fillCustomerEditor() {
  const c = currentCustomer();
  el('cust-name').value = c ? c.name : '';
  el('cust-note').value = c ? c.note || '' : '';
  el('cust-user').value = c ? c.username || '' : '';
  el('cust-pass').value = c ? c.password || '' : '';
  el('cust-router-user').value = c ? c.router_username || '' : '';
  el('cust-router-pass').value = c ? c.router_password || '' : '';
  renderCustomerLinks();
  fillCustomerRange();
  setSaveState('');
}

function applyCustomerToForm() {
  const c = currentCustomer();
  if (!c) return;
  if (c.subnet) el('scan-subnet').value = c.subnet;
  if (c.from) el('scan-from').value = c.from;
  if (c.to) el('scan-to').value = c.to;
  el('scan-port').value = c.port ?? '';
}

async function customersRequest(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error?.message || 'Не удалось выполнить');
  customerList = data.customers || [];
  activeCustomer = data.active || null;
  renderCustomers();
}

async function loadCustomers() {
  if (IN_HA) return;
  try {
    const res = await fetch('api/customers');
    const data = await readJson(res);
    customerList = data.customers || [];
    activeCustomer = data.active || null;
  } catch {
    // Список не загрузился — работаем как без заказчиков
  }
  renderCustomers();
  fillCustomerEditor();
}

/** Другой заказчик — другой логин камер: показать его и снять «стоп» с плиток. */
function afterCustomerChanged() {
  for (const t of tiles.values()) t.stopped = false;
  probeErrors.clear();
  loadCameras();
  showLastScan();
  loadRouterLast();
}

async function selectCustomer(id) {
  if (!confirmDiscard()) {
    syncCustomerPickers(); // вернуть в поле прежнего заказчика
    return;
  }
  creatingCustomer = false;
  try {
    await customersRequest('PUT', 'api/customers/active', { id });
    applyCustomerToForm();
    fillCustomerEditor();
    afterCustomerChanged();
  } catch (err) {
    showToast('error', err.message);
  }
}

/**
 * Быстрая смена заказчика с поиском (вкладки «Сеть» и «Роутер»): заказчиков много,
 * в обычном выпадающем списке нужного приходилось выискивать глазами.
 */
function createCustomerPicker(box) {
  const input = box.querySelector('input');
  const list = box.querySelector('.cust-pick-list');
  let items = [];
  let cursor = 0;
  let typed = false; // до первой буквы показываем всех, хотя в поле уже стоит имя

  const isOpen = () => !list.classList.contains('hidden');
  const sync = () => {
    if (!isOpen()) input.value = currentCustomer()?.name || '';
  };
  const close = () => {
    list.classList.add('hidden');
    sync();
  };
  const mark = () => {
    [...list.querySelectorAll('.cust-pick-item')].forEach((node, i) => node.classList.toggle('on', i === cursor));
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  const render = () => {
    const query = typed ? input.value.trim() : '';
    items = customersSorted().filter((x) => matchCustomer(x, query));
    if (!query) items = [{ id: null, name: '— без заказчика —' }, ...items];
    const at = query ? 0 : items.findIndex((x) => x.id === activeCustomer);
    cursor = Math.max(at, 0);
    list.innerHTML = items.length
      ? items
          .map((x) => `<div class="cust-pick-item"><span>${escapeHtml(x.name)}</span>` +
            (x.note ? `<span class="cust-pick-note">${escapeHtml(x.note)}</span>` : '') + '</div>')
          .join('')
      : '<div class="cust-pick-empty">Никого не нашлось</div>';
    list.classList.remove('hidden');
    mark();
  };
  const choose = (i) => {
    const item = items[i];
    if (!item) return;
    input.blur(); // закрывает список и ставит прежнее имя, пока сервер не ответил
    if (item.id !== activeCustomer) {
      input.value = item.id ? item.name : '';
      selectCustomer(item.id);
    }
  };
  const open = () => {
    typed = false;
    render();
    input.select();
  };

  input.addEventListener('focus', open);
  input.addEventListener('click', () => { if (!isOpen()) open(); });
  input.addEventListener('input', () => { typed = true; render(); });
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return input.blur();
    if (e.key === 'Enter') {
      e.preventDefault();
      return isOpen() ? choose(cursor) : open();
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (!isOpen()) return open();
    cursor = Math.min(Math.max(cursor + (e.key === 'ArrowDown' ? 1 : -1), 0), items.length - 1);
    mark();
  });
  // mousedown, а не click: иначе поле потеряет фокус и список закроется раньше выбора
  list.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const node = e.target.closest('.cust-pick-item');
    if (node) choose([...list.children].indexOf(node));
  });
  return { sync };
}

const customerPickers = ['scan-customer', 'rt-customer'].map((id) => createCustomerPicker(el(id)));

function syncCustomerPickers() {
  for (const picker of customerPickers) picker.sync();
}

el('cust-new').addEventListener('click', async () => {
  if (!confirmDiscard()) return;
  creatingCustomer = true;
  el('cust-search').value = ''; // иначе новый заказчик мог не попасть под старый запрос и не показаться
  try {
    // Выбор снимаем: пока записи нет, логин камер — общий
    await customersRequest('PUT', 'api/customers/active', { id: null });
  } catch (err) {
    showToast('error', err.message);
  }
  fillCustomerEditor();
  renderCustomers();
  el('cust-name').focus();
});

el('cust-close').addEventListener('click', async () => {
  if (!confirmDiscard()) return;
  creatingCustomer = false;
  try {
    await customersRequest('PUT', 'api/customers/active', { id: null });
    afterCustomerChanged();
  } catch (err) {
    showToast('error', err.message);
  }
  fillCustomerEditor();
  renderCustomers();
});

// Одна запись на всё: название, логин камер, адреса и диапазон. Две кнопки
// (над полями и под адресами) делают одно и то же
async function saveCustomer() {
  const c = currentCustomer();
  const body = {
    name: el('cust-name').value.trim(),
    note: el('cust-note').value.trim(),
    username: el('cust-user').value.trim(),
    password: el('cust-pass').value,
    router_username: el('cust-router-user').value.trim(),
    router_password: el('cust-router-pass').value,
    links: readCustomerLinks(),
    ...readCustomerRange(),
  };
  try {
    if (c) {
      await customersRequest('PUT', `api/customers/${c.id}`, body);
      showToast('success', `Сохранено: «${body.name}»`);
    } else {
      await customersRequest('POST', 'api/customers', body);
      creatingCustomer = false;
      showToast('success', `Заказчик «${body.name}» добавлен`);
    }
    applyCustomerToForm(); // новый диапазон сразу встаёт в поля вкладки «Сеть»
    fillCustomerEditor();
    setSaveState('saved');
    afterCustomerChanged();
  } catch (err) {
    showToast('error', err.message);
  }
}

el('cust-save').addEventListener('click', saveCustomer);
el('cust-save2').addEventListener('click', saveCustomer);

// Любая правка в карточке заказчика — «есть несохранённые изменения»
el('cust-edit').addEventListener('input', () => setSaveState('dirty'));
el('cust-links-card').addEventListener('input', () => setSaveState('dirty'));
el('cust-range-card').addEventListener('input', () => setSaveState('dirty'));
el('cust-links').addEventListener('click', (e) => {
  const gear = e.target.closest('.lk-gear');
  if (gear) openDevModal(gear.closest('.net-link-row'));
});

// ---------- Окно настроек устройства: шестерёнка в любой строке адресов ----------
//
// Слово пользователя: настройки на каждом устройстве (роутер, Home Assistant, Wiren Board, UniFi…) —
// отдельным всплывающим окном со своей кнопкой «Сохранить». Окно правит ту самую строку,
// из которой открыто; у роутера сверху ещё внешний адрес и «Сканировать настройки».
// Логин и пароль роутера лежат у заказчика (поля под логином камер), у остальных — в своей строке.
let devLine = null;
let devIndex = -1;
const devIsRouter = () => !!devLine && devLine.dataset.type === 'router';
const devRows = () => [...el('cust-links').querySelectorAll('.net-link-row')];
// Внешний адрес роутера — отдельная строка «Роутер · внешний»; окно роутера правит её же
const extRow = () => devRows().find((l) => l.dataset.type === 'routerext') || null;

function devSyncOpen() {
  const pairs = [['router-url', 'router-url-open']];
  if (devIsRouter()) pairs.push(['router-url-ext', 'router-url-ext-open']);
  for (const [input, open] of pairs) {
    const href = linkHref(devLine.dataset.type, el(input).value);
    if (href) el(open).href = href;
    else el(open).removeAttribute('href');
    el(open).classList.toggle('lk-off', !href);
  }
}

function devFill() {
  const router = devIsRouter();
  const meta = LINK_META[devLine.dataset.type];
  el('dev-icon').className = `mdi mdi-${meta.icon}`;
  el('dev-title').textContent = `Настройки: ${devLine.querySelector('.net-link-text').textContent}`;
  const owner = (currentCustomer() || {}).name;
  el('router-modal-customer').textContent = owner ? `· ${owner}` : '';
  el('dev-addr-label').textContent = router ? 'Локальный адрес' : 'Адрес';
  for (const node of document.querySelectorAll('#router-read .rm-router-only')) node.classList.toggle('hidden', !router);
  el('router-read-config').classList.add('hidden');
  el('router-url').value = devLine.querySelector('.lk-url').value;
  if (router) el('router-url-ext').value = extRow() ? extRow().querySelector('.lk-url').value : '';
  el('router-user').value = router ? el('cust-router-user').value : devLine.querySelector('.lk-user').value;
  el('router-pass').value = router ? el('cust-router-pass').value : devLine.querySelector('.lk-pass').value;
  el('router-save-state').textContent = '';
  // CID — из последнего считывания роутера этого заказчика; сам не редактируется
  el('router-cid').value = '';
  const cidFor = devLine;
  if (router && owner) {
    fetch(`api/router/last?customer=${encodeURIComponent(owner)}`).then((r) => r.json()).then((d) => {
      if (devLine === cidFor && d && d.cid) el('router-cid').value = d.cid;
    }).catch(() => {});
  }
  // Удалить можно лишнюю строку; последнюю строку типа убирать нельзя — пропадёт сам тип
  el('dev-delete').classList.toggle('hidden', devRows().filter((l) => l.dataset.type === devLine.dataset.type).length < 2);
  // Ещё одну строку такого же типа (второй контроллер UniFi, второй Proxmox…) — у роутера строки по одной, внешняя и локальная
  el('dev-add').classList.toggle('hidden', devLine.dataset.type === 'router' || devLine.dataset.type === 'routerext');
  el('dev-add').textContent = `+ Ещё «${meta.label}»`;
  devSyncOpen();
}

function openDevModal(line) {
  // Шестерёнка внешней строки роутера открывает то же окно роутера: логин, пароль и «Сканировать настройки» одни
  if (line.dataset.type === 'routerext') line = devRows().find((l) => l.dataset.type === 'router') || line;
  devLine = line;
  devIndex = devRows().indexOf(line);
  el('router-read-status').textContent = '';
  devFill();
  el('router-read').classList.remove('hidden');
  el('router-url').focus();
}

function closeDevModal() {
  el('router-read').classList.add('hidden');
  devLine = null;
}

// Что набрали в окне — сразу в строку (а логин роутера — в поля заказчика): «Сохранить» одна на всё
for (const id of ['router-url', 'router-url-ext', 'router-user', 'router-pass']) {
  el(id).addEventListener('input', () => {
    if (!devLine) return;
    const router = devIsRouter();
    if (id === 'router-url') devLine.querySelector('.lk-url').value = el(id).value;
    else if (id === 'router-url-ext') {
      const ext = extRow();
      if (ext) {
        ext.querySelector('.lk-url').value = el(id).value;
        ext.querySelector('.lk-url').dispatchEvent(new Event('input')); // «Открыть» в строке следом
      }
    }
    else if (id === 'router-user') (router ? el('cust-router-user') : devLine.querySelector('.lk-user')).value = el(id).value;
    else (router ? el('cust-router-pass') : devLine.querySelector('.lk-pass')).value = el(id).value;
    devSyncOpen();
    updateGears();
    setSaveState('dirty');
    el('router-save-state').textContent = '● есть несохранённые изменения';
  });
}

el('router-save').addEventListener('click', async () => {
  await saveCustomer();
  // После сохранения строки перерисованы: окно должно править новые, а не старые
  if (devLine) {
    devLine = devRows()[devIndex] || null;
    el('router-save-state').textContent = devLine ? '✓ Сохранено' : '';
  }
});
el('dev-delete').addEventListener('click', () => {
  if (!devLine) return;
  const name = devLine.querySelector('.net-link-text').textContent;
  if (!window.confirm(`Удалить строку «${name}»?`)) return;
  devLine.remove();
  relabelLinkRows();
  setSaveState('dirty'); // строку убрали — тоже правка, нужно «Сохранить»
  closeDevModal();
});
// Добавить строку того же типа сразу после текущей. Раньше вторая строка появлялась только из сверки после поиска —
// вручную добавить второй контроллер было нельзя (слово пользователя: «у меня два контроллера, видно только один»)
el('dev-add').addEventListener('click', () => {
  if (!devLine) return;
  const type = devLine.dataset.type;
  const rows = readCustomerLinks(); // берём из полей: несохранённые правки не теряем
  const at = devRows().indexOf(devLine) + 1;
  rows.splice(at, 0, { type, url: '', username: '', password: '' });
  renderCustomerLinks(rows);
  setSaveState('dirty');
  closeDevModal();
  const fresh = devRows()[at];
  if (fresh) fresh.querySelector('.lk-url').focus();
});
el('router-close').addEventListener('click', closeDevModal);
el('router-close2').addEventListener('click', closeDevModal);
el('router-read').addEventListener('click', (e) => {
  if (e.target === el('router-read')) closeDevModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !el('router-read').classList.contains('hidden')) closeDevModal();
});
el('router-read-btn').addEventListener('click', () => readRouter(el('router-read-btn')));

// Скопировать логин или пароль из окна настроек. Пустое поле не копируем: молча положить в буфер пустоту — хуже, чем сказать
for (const btn of document.querySelectorAll('.dev-copy')) {
  btn.addEventListener('click', () => {
    const value = el(btn.dataset.for).value;
    if (!value) return showToast('error', `${btn.dataset.what} не заполнен`);
    copyToClipboard(value, `${btn.dataset.what} скопирован`);
  });
}

// ---------- Сохранённые файлы роутера: посмотреть или скачать ----------
// Список — по запросу (раскрыли раздел), чтобы окно не показывало файлы, пока они не нужны
const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} МБ` : n >= 1024 ? `${Math.round(n / 1024)} КБ` : `${n} Б`);
const FILE_KINDS = {
  startup: ['Резервная копия (для загрузки обратно в роутер)', 'content-save'],
  config: ['Настройки для просмотра (пароли скрыты)', 'file-document-outline'],
  json: ['Всё считанное: версия, интерфейсы, клиенты', 'code-json'],
};

async function loadRouterFiles() {
  const box = el('router-files-list');
  const customer = (currentCustomer() || {}).name || '';
  try {
    const { files, keep } = await readJson(await fetch(`api/router/files?customer=${encodeURIComponent(customer)}`));
    // Файлы одного считывания (json + настройки + startup) приходят с общим group — показываем одной карточкой
    const groups = new Map();
    for (const f of files) {
      if (!groups.has(f.group)) groups.set(f.group, []);
      groups.get(f.group).push(f);
    }
    el('router-files-count').textContent = groups.size ? `· ${groups.size} из ${keep}` : '';
    if (!groups.size) {
      box.textContent = 'Копий пока нет — нажмите «Считать роутер».';
      return;
    }
    box.innerHTML = '';
    for (const list of groups.values()) {
      const when = new Date(list.reduce((m, f) => (f.modified < m ? f.modified : m), list[0].modified));
      const row = document.createElement('div');
      row.className = 'rt-read';
      const links = ['startup', 'config', 'json'].map((kind) => {
        const file = list.find((f) => f.kind === kind);
        if (!file) return '';
        const [hint, icon] = FILE_KINDS[kind];
        const q = `customer=${encodeURIComponent(customer)}&name=${encodeURIComponent(file.name)}`;
        return `<div class="rt-file rt-file-${kind}">
          <i class="mdi mdi-${icon}"></i>
          <div class="rt-file-text"><b>${escapeHtml(hint)}</b><span>${fmtSize(file.size)}</span></div>
          <a class="btn btn-secondary btn-small" href="api/router/file?${q}" target="_blank" rel="noopener">Смотреть</a>
          <a class="btn btn-secondary btn-small" href="api/router/file?${q}&download=1">Скачать</a>
        </div>`;
      }).join('');
      row.innerHTML = `<div class="rt-read-date">${escapeHtml(when.toLocaleString('ru-RU'))}</div>${links}`;
      box.appendChild(row);
    }
  } catch (err) {
    box.textContent = `Не удалось получить список: ${err.message}`;
  }
}

// Считать роутер Keenetic (вкладка «Роутер»): адрес и логин — из строки заказчика, до «Сохранить»
async function readRouter(btn) {
  const line = devRows().find((l) => l.dataset.type === 'router' && l.querySelector('.lk-url').value.trim())
    || devRows().find((l) => l.dataset.type === 'router');
  const status = el('router-read-status');
  const cfg = el('router-read-config');
  cfg.classList.add('hidden');
  const localUrl = line ? line.querySelector('.lk-url').value.trim() : '';
  const extUrl = extRow() ? extRow().querySelector('.lk-url').value.trim() : '';
  const via = el('rt-via').value;
  if ((via === 'local' && !localUrl) || (via === 'ext' && !extUrl) || (!localUrl && !extUrl)) {
    status.textContent = `✗ На вкладке «Заказчики» не указан ${via === 'local' ? 'внутренний' : via === 'ext' ? 'внешний' : ''} адрес роутера`.replace('  ', ' ');
    return;
  }
  status.textContent = 'Считываю роутер…';
  btn.disabled = true;
  try {
    const res = await fetch('api/router/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: line.querySelector('.lk-url').value,
        url_ext: extRow() ? extRow().querySelector('.lk-url').value : '',
        via: el('rt-via').value,
        customer: (currentCustomer() || {}).name || '',
        username: el('cust-router-user').value.trim(),
        password: el('cust-router-pass').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error((data.error && data.error.message) || 'Не удалось считать настройки');
    // Внешний адрес из настроек роутера — в пустую строку «Роутер · внешний» (записанный не трогаем)
    const ext = extRow();
    if (data.external_url && ext && !ext.querySelector('.lk-url').value.trim()) {
      ext.querySelector('.lk-url').value = data.external_url;
      ext.querySelector('.lk-url').dispatchEvent(new Event('input'));
      el('router-url-ext').value = data.external_url;
      setSaveState('dirty');
    }
    const failed = Object.keys(data.errors || {});
    status.textContent = '✓ Считано и сохранено' + (failed.length ? `. Не прочитано: ${failed.join(', ')}` : '');
    renderRouter(data);
    loadRouterFiles();
    if (data.config) {
      el('router-read-text').textContent = data.config;
      cfg.classList.remove('hidden');
    }
  } catch (err) {
    status.textContent = '✗ ' + err.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------- Вкладка «Роутер»: соединения ----------

/** «63» → «00:01:03» (последнее рукопожатие WireGuard, как в веб-интерфейсе роутера). */
function fmtHandshake(sec) {
  if (!Number.isFinite(sec)) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(sec / 3600))}:${p(Math.floor((sec % 3600) / 60))}:${p(sec % 60)}`;
}

/** Трафик: «382 КБ», «13,4 МБ» (fmtBytes — гигабайты для дисков, для трафика грубо). */
function fmtTraffic(n) {
  if (!Number.isFinite(n)) return '—';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${i && n < 100 ? n.toFixed(1).replace('.', ',') : Math.round(n)} ${units[i]}`;
}

const RT_KIND = {
  provider: ['Подключение к интернету', 'earth'],
  wireguard: ['WireGuard', 'vpn'],
  vpn: ['Другие VPN и туннели', 'transit-connection-variant'],
};

function renderRouter(d) {
  const body = el('rt-body');
  if (!d) {
    const c = currentCustomer();
    body.innerHTML = `<div class="rt-empty"><i class="mdi mdi-alert-circle-outline"></i> ${c ? `У заказчика «${escapeHtml(c.name)}» роутер ещё не считывался` : 'Заказчик не выбран'} — нажмите «Считать роутер».</div>`;
    return;
  }
  const when = d.read_at ? new Date(d.read_at).toLocaleString('ru-RU') : '—';
  // Плитка факта: цветная иконка, подпись, значение (html — уже экранированное, ссылки)
  const fact = (icon, tone, label, html, extra = '') => (html
    ? `<div class="rt-fact rt-tone-${tone}"><i class="mdi mdi-${icon}"></i><div class="rt-fact-body"><span>${label}</span>${html}${extra}</div></div>`
    : '');
  const link = (url, text) => `<a class="rt-link" href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(text)} <i class="mdi mdi-open-in-new"></i></a>`;
  const has = (v) => v !== null && v !== undefined && v !== '';
  const facts = `<section class="rt-card rt-card-main"><div class="rt-facts">
      ${fact('router-wireless', 'orange', 'Модель', has(d.model) ? `<b>${escapeHtml(d.model)}</b>` : '')}
      ${fact('chip', 'green', 'Прошивка', has(d.firmware) ? `<b>${escapeHtml(d.firmware)}</b>` : '')}
      ${fact('lan', 'teal', 'Адрес в сети', d.host ? link('http://' + d.host, d.host) : '')}
      ${fact('earth', 'blue', 'Внешний адрес', d.external_url ? link(d.external_url, d.external_url.replace('https://', '').replace('http://', '')) : '')}
      ${fact('devices', 'violet', 'Клиентов', has(d.clients) ? `<b>${escapeHtml(String(d.clients))}</b>` : '')}
      ${fact('barcode', 'teal', 'Серийный номер', d.serial ? `<b>${escapeHtml(d.serial)}</b>` : '')}
      ${fact('cellphone-link', 'orange', 'CID · облачная служба для мобильных приложений', d.cid ? `<b class="rt-cid">${escapeHtml(d.cid)}</b>` : '<b class="rt-muted">нет в старой копии — нажмите «Считать роутер»</b>', d.cid ? '<button type="button" class="btn btn-secondary btn-small rt-cid-copy"><i class="mdi mdi-content-copy"></i> Скопировать</button>' : '')}
    </div><div class="rt-when"><i class="mdi mdi-clock-outline"></i> Считано ${escapeHtml(when)}</div></section>`;
  const dot = (on) => `<span class="rt-dot ${on ? 'rt-on' : 'rt-off'}"></span>`;
  // Сегменты: IP, маска, подсеть и DHCP (включён / выключен / Relay)
  const DHCP = { on: ['Включён', 'rt-dhcp-on'], off: ['Выключен', 'rt-dhcp-off'], relay: ['Relay', 'rt-dhcp-relay'] };
  const segRows = (d.segments || []).map((g) => {
    const [dhcpText, dhcpCls] = g.dhcp ? DHCP[g.dhcp] : ['считайте заново', 'rt-dhcp-none'];
    const range = g.range ? `${escapeHtml(g.range.from)} – ${escapeHtml(g.range.to)}` : '';
    const used = g.used !== null && g.size !== null ? `${g.used} из ${g.size}` : '';
    const pre = g.prefix !== null ? `/${g.prefix}` : '';
    return `<tr>
      <td>${dot(g.up)} <b>${escapeHtml(g.name)}</b><div class="rt-sub">${escapeHtml(g.id)}${g.up ? '' : ' · выключен'}</div></td>
      <td>${g.ip ? escapeHtml(g.ip) : '—'}</td>
      <td>${g.mask ? escapeHtml(g.mask) + (pre ? ` (${pre})` : '') : '—'}</td>
      <td>${g.network ? escapeHtml(g.network) + pre : '—'}</td>
      <td><span class="rt-dhcp ${dhcpCls}">${dhcpText}</span></td>
      <td>${range}</td><td>${used}</td></tr>`;
  }).join('');
  const segments = segRows ? `<section class="rt-card"><h3 class="rt-card-title"><i class="mdi mdi-lan"></i> Сегменты и DHCP <span>· ${d.segments.length}</span></h3>
      <div class="pve-table-wrap"><table class="pve-table">
        <thead><tr><th>Сегмент</th><th>IP-адрес</th><th>Маска подсети</th><th>Подсеть</th><th>DHCP-сервер</th><th>Диапазон выдачи</th><th>Занято</th></tr></thead>
        <tbody>${segRows}</tbody></table></div></section>` : '';
  const groups = Object.keys(RT_KIND).map((kind) => {
    const items = (d.connections || []).filter((c) => c.kind === kind);
    if (!items.length) return '';
    const rows = items.flatMap((c) => {
      const peers = c.peers && c.peers.length ? c.peers : [null];
      return peers.map((p, i) => `<tr>
        <td>${i === 0 ? `${dot(c.up)} <b>${escapeHtml(c.name)}</b><div class="rt-sub">${escapeHtml(c.id)}${c.up ? '' : ' · выключено'}</div>` : ''}</td>
        <td>${i === 0 && c.address ? escapeHtml(c.address) + (c.listen_port ? `:${c.listen_port}` : '') : ''}</td>
        <td>${p ? `${dot(p.online)} ${p.name ? escapeHtml(p.name) : '<i>Без имени</i>'}` : ''}</td>
        <td>${p && p.tx !== null ? fmtTraffic(p.tx) : ''}</td>
        <td>${p && p.rx !== null ? fmtTraffic(p.rx) : ''}</td>
        <td>${p && p.endpoint ? `${escapeHtml(p.endpoint)}${p.port ? `:${p.port}` : ''}` : ''}</td>
        <td>${p ? fmtHandshake(p.handshake) : c.uptime ? `работает ${fmtUptime(c.uptime)}` : ''}</td>
      </tr>`);
    }).join('');
    const [label, icon] = RT_KIND[kind];
    return `<section class="rt-card"><h3 class="rt-card-title"><i class="mdi mdi-${icon}"></i> ${label} <span>· ${items.length}</span></h3>
      <div class="pve-table-wrap"><table class="pve-table">
        <thead><tr><th>Подключение</th><th>Адрес</th><th>Пир</th><th>Отправлено</th><th>Принято</th><th>Адрес и порт пира</th><th>Последнее рукопожатие</th></tr></thead>
        <tbody>${rows}</tbody></table></div></section>`;
  }).join('');
  body.innerHTML = `${facts}${segments}${groups || '<p class="scan-hint">Соединений роутер не отдал.</p>'}
    <p class="scan-hint">Числа — на момент считывания, не живые: чтобы обновить, нажмите «Считать роутер».</p>`;
  const copy = body.querySelector('.rt-cid-copy');
  if (copy) copy.addEventListener('click', () => copyToClipboard(d.cid, 'CID скопирован'));
}

/** Подписи списка «Считывать по адресу» — с самими адресами заказчика; выбор помнится. */
function updateViaOptions() {
  const line = devRows().find((l) => l.dataset.type === 'router');
  const local = line ? line.querySelector('.lk-url').value.trim() : '';
  const ext = extRow() ? extRow().querySelector('.lk-url').value.trim() : '';
  const sel = el('rt-via');
  const prev = sel.value || localStorage.getItem('net-rt-via') || 'auto';
  sel.innerHTML = `<option value="auto">Авто — сначала внутренний, потом внешний</option>` +
    `<option value="local">Внутренний${local ? ` · ${escapeHtml(local)}` : ' · не указан'}</option>` +
    `<option value="ext">Внешний${ext ? ` · ${escapeHtml(ext.replace('https://', '').replace('http://', ''))}` : ' · не указан'}</option>`;
  sel.value = prev;
}
el('rt-via').addEventListener('change', () => localStorage.setItem('net-rt-via', el('rt-via').value));

async function loadRouterLast() {
  updateViaOptions();
  const c = currentCustomer();
  syncCustomerPickers();
  el('router-read-status').textContent = '';
  loadRouterFiles();
  if (!c) return renderRouter(null);
  try {
    renderRouter(await readJson(await fetch(`api/router/last?customer=${encodeURIComponent(c.name)}`)));
  } catch {
    renderRouter(null);
  }
}

el('cust-delete').addEventListener('click', async () => {
  const c = currentCustomer();
  if (!c || !window.confirm(`Удалить заказчика «${c.name}» вместе с логином камер?`)) return;
  try {
    await customersRequest('DELETE', `api/customers/${c.id}`);
    fillCustomerEditor();
    afterCustomerChanged();
  } catch (err) {
    showToast('error', err.message);
  }
});

// Поля поиска помнятся и без заказчика: закрыли страницу, открыли — те же числа.
// Выбранный заказчик при запуске перекрывает их своими
const FORM_KEY = 'net-scan-form';
const FORM_IDS = { subnet: 'scan-subnet', from: 'scan-from', to: 'scan-to', port: 'scan-port' };

function restoreScanForm() {
  try {
    const saved = JSON.parse(localStorage.getItem(FORM_KEY) || '{}');
    for (const [key, id] of Object.entries(FORM_IDS)) {
      if (key in saved) el(id).value = saved[key];
    }
  } catch {
    // Хранилище недоступно — остаются значения по умолчанию
  }
}

for (const id of Object.values(FORM_IDS)) {
  el(id).addEventListener('input', () => {
    try {
      localStorage.setItem(FORM_KEY, JSON.stringify(scanFormValues()));
    } catch {
      // Не вышло запомнить — не страшно
    }
  });
}
for (const id of ['cust-name', 'cust-note', 'cust-user', 'cust-pass', 'cust-router-user', 'cust-router-pass']) {
  el(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') el('cust-save').click();
  });
}
for (const id of ['cust-router-user', 'cust-router-pass']) el(id).addEventListener('input', updateGears);

// ---------- Сверка найденного с адресами заказчика ----------
// После поиска сравниваем найденные Home Assistant, Wiren Board, Proxmox и UniFi
// с внутренними адресами в карточке заказчика. Сами ничего не меняем: показываем
// «было → станет», человек отмечает, что принять. Внешние адреса (netcraze)
// не трогаем — сканер видит только IP объекта. Регистраторы и камеры пока
// не сверяются (решение пользователя)

let foundDevices = [];

const SYNC_KINDS = { homeassistant: 'halocal', wb: 'wb', proxmox: 'proxmox', unifi: 'unifi', router: 'router' };

/** «https://192.168.1.11:11443/x» → «192.168.1.11:11443»; порт 80 не пишется. */
function endpointOf(url) {
  const bare = String(url || '').trim().replace(/^https?:\/\//i, '').split('/')[0];
  return bare.replace(/:80$/, '');
}

const SYNC_TYPES = Object.values(SYNC_KINDS);
const hostOfEndpoint = (ep) => ep.split(':')[0];
const isIp = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host);

/** Что поменять в адресах заказчика, чтобы они совпали с найденным. */
function computeLinkChanges(rows, range) {
  const changes = [];
  const inRange = (host) => {
    const m = host.match(/^(\d+\.\d+\.\d+)\.(\d+)$/);
    return Boolean(m) && m[1] === range.subnet && Number(m[2]) >= range.from && Number(m[2]) <= range.to;
  };
  for (const type of Object.values(SYNC_KINDS)) {
    // Найденные устройства этого типа: адрес → «адрес:порт»
    const found = new Map();
    for (const d of foundDevices) {
      if (SYNC_KINDS[d.kind] !== type) continue;
      // Точка доступа — не роутер заказчика: в строку «Роутер» её не предлагаем
      if (d.kind === 'router' && routerMode(d) !== 'router') continue;
      // В «UniFi Controller» записываем только контроллеры, а не точки доступа
      if (d.kind === 'unifi' && d.role !== 'controller' && d.role !== 'os') continue;
      const port = openPort(d);
      found.set(d.host, port && port !== 80 ? `${d.host}:${port}` : d.host);
    }
    const local = rows.filter((r) => r.type === type && isIp(hostOfEndpoint(endpointOf(r.url))));
    const known = new Set();
    const mine = [];
    for (const row of local) {
      const host = hostOfEndpoint(endpointOf(row.url));
      known.add(host);
      if (found.has(host)) {
        if (endpointOf(row.url) !== found.get(host)) mine.push({ op: 'change', type, row, to: found.get(host) });
      } else if (inRange(host)) {
        // Не нашёлся там, где искали — возможно, выключен: по умолчанию не убираем
        mine.push({ op: 'remove', type, row });
      }
    }
    const gone = mine.filter((x) => x.op === 'remove');
    const fresh = [...found].filter(([host]) => !known.has(host)).map(([, ep]) => ep);
    // Пропал один адрес, появился другой — это смена адреса, а не «убрать» и «добавить»
    while (gone.length && fresh.length) {
      const g = gone.shift();
      g.op = 'change';
      g.to = fresh.shift();
    }
    changes.push(...mine, ...fresh.map((to) => ({ op: 'add', type, to })));
  }
  return changes;
}

function changeText(ch) {
  const name = LINK_META[ch.type].label;
  if (ch.op === 'add') return `${name}: добавить ${ch.to}`;
  if (ch.op === 'change') return `${name}: ${endpointOf(ch.row.url)} → ${ch.to}`;
  return `${name}: ${endpointOf(ch.row.url)} не найден в просканированном диапазоне — убрать`;
}

/** Применяет принятые изменения к копии строк и возвращает новый список. */
function applyLinkChanges(rows, accepted) {
  const out = rows.slice();
  for (const ch of accepted) {
    if (ch.op === 'change') {
      ch.row.url = ch.to;
    } else if (ch.op === 'remove') {
      const same = out.filter((r) => r.type === ch.type);
      // Единственная строка типа остаётся (пустой): логин и пароль не теряем
      if (same.length < 2) ch.row.url = '';
      else out.splice(out.indexOf(ch.row), 1);
    } else {
      const empty = out.find((r) => r.type === ch.type && !r.url);
      if (empty) empty.url = ch.to;
      else {
        // После последней строки этого типа или, если их нет, по порядку типов
        const order = LINK_TYPES.map((t) => t.type);
        const rank = order.indexOf(ch.type);
        let at = 0;
        out.forEach((r, i) => {
          if (order.indexOf(r.type) <= rank) at = i + 1;
        });
        out.splice(at, 0, { type: ch.type, url: ch.to, username: '', password: '' });
      }
    }
  }
  return out;
}

function proposeLinkSync(subnet, from, to) {
  const box = el('scan-sync');
  const c = currentCustomer();
  box.classList.add('hidden');
  if (!c || !foundDevices.length) return;
  const rows = (c.links || []).map((r) => ({ ...r }));
  const changes = computeLinkChanges(rows, { subnet, from, to });
  box.classList.remove('hidden');
  // Поиск идёт по той сети, к которой подключён компьютер (VPN), а не по
  // заказчику из списка: выбор только подставляет поля. Если записанные
  // внутренние адреса не нашлись вообще — вероятно, подключены к другому объекту
  const recorded = rows.filter((r) => SYNC_TYPES.includes(r.type) && isIp(hostOfEndpoint(endpointOf(r.url))));
  const confirmed = recorded.filter((r) => foundDevices.some((d) => d.host === hostOfEndpoint(endpointOf(r.url))));
  const foreign = recorded.length >= 2 && !confirmed.length;
  const warn = foreign
    ? `<div class="net-sync-warn">Ни один из ${recorded.length} записанных адресов не нашёлся — возможно, вы подключены к сети другого заказчика. Поиск идёт по текущему подключению, а не по выбранному заказчику.</div>`
    : '';
  if (!changes.length) {
    box.innerHTML = `<span class="net-sync-ok">Адреса заказчика «${escapeHtml(c.name)}» совпадают с найденным.</span>`;
    return;
  }
  box.innerHTML =
    `<div class="net-sync-title">Найденное отличается от записанного у «${escapeHtml(c.name)}»</div>` +
    warn +
    changes
      .map(
        (ch, i) =>
          `<label class="net-sync-row"><input type="checkbox" data-i="${i}"${ch.op === 'remove' ? '' : ' checked'} /> ${escapeHtml(changeText(ch))}</label>`
      )
      .join('') +
    '<div class="net-sync-actions"><button type="button" class="btn btn-primary btn-small" id="sync-apply">Применить отмеченное</button>' +
    '<button type="button" class="btn btn-secondary btn-small" id="sync-skip">Не сейчас</button></div>';
  el('sync-skip').addEventListener('click', () => box.classList.add('hidden'));
  el('sync-apply').addEventListener('click', async () => {
    const accepted = changes.filter((_, i) => box.querySelector(`input[data-i="${i}"]`).checked);
    if (!accepted.length) return box.classList.add('hidden');
    try {
      await customersRequest('PUT', `api/customers/${c.id}`, { links: applyLinkChanges(rows, accepted) });
      fillCustomerEditor();
      box.classList.add('hidden');
      showToast('success', `Адреса заказчика «${c.name}» обновлены: ${accepted.length}`);
    } catch (err) {
      showToast('error', err.message);
    }
  });
}

// ---------- Последний поиск заказчика ----------

/**
 * Выбрали заказчика (или открыли страницу) — показываем его последний
 * сохранённый поиск, пока человек не запустил новый. Во время идущего
 * поиска список не трогаем.
 */
// Машины Proxmox заказчика по MAC — чтобы подписать ими найденные адреса («vaultwarden» вместо «SSH»).
// Берётся из последней считанной статистики; MAC, а не IP, потому что IP на объектах повторяются
let pveByMac = new Map();

async function loadPveMacs() {
  pveByMac = new Map();
  const c = currentCustomer();
  if (!c) return;
  try {
    const d = await readJson(await fetch(`api/proxmox/last?customer=${encodeURIComponent(c.id)}`));
    for (const g of d.guests || []) for (const m of g.macs || []) pveByMac.set(m, g);
  } catch {
    // нет статистики — подписей просто не будет
  }
}

async function showLastScan() {
  if (scanAbort) return;
  await loadPveMacs();
  if (scanAbort) return;
  const results = el('scan-results');
  const status = el('scan-status');
  let last = {};
  try {
    last = await readJson(await fetch('api/scan/last'));
  } catch {
    // нет сохранённого — остаётся пустой список
  }
  if (scanAbort) return; // за время запроса успели запустить поиск
  results.innerHTML = '';
  foundDevices = [];
  el('scan-sync').classList.add('hidden');
  if (!last.saved_at) {
    status.classList.add('hidden');
    return;
  }
  foundDevices = last.devices || [];
  for (const d of foundDevices) addScanResult(d);
  const r = last.range || {};
  const when = new Date(last.saved_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
  status.classList.remove('hidden');
  status.textContent =
    `Последний поиск ${when}${r.subnet ? ` · ${r.subnet}.${r.from}–${r.to}` : ''} · найдено ${foundDevices.length}` +
    (last.duration_ms != null ? ` · за ${durationText(last.duration_ms)}` : '') +
    (last.complete ? '' : ' · неполный (остановлен)');
}

// ---------- Имена из роутера ----------

/**
 * Если в найденном есть Keenetic, а у заказчика записан логин роутера,
 * спрашиваем у роутера имена клиентов и подписываем ими устройства,
 * которые сами имени не отдали. Нет логина или роутер не пустил — молча
 * остаёмся как есть: это подсказка, а не часть поиска.
 */
async function labelFromRouter() {
  const c = currentCustomer();
  const router = foundDevices.find((d) => d.kind === 'router' && routerMode(d) === 'router');
  if (!c || !c.router_username || !router) return null;
  try {
    const res = await fetch('api/router/clients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: router.host, username: c.router_username, password: c.router_password || '' }),
    });
    const data = await readJson(res);
    // Неверный пароль — говорим вслух: молча программа раз за разом входила с ним и доводила роутер до блокировки.
    // Повторно сервер этот пароль 15 минут не пробует (server/keenetic.js, refused)
    if (res.status === 401) return 'имена из роутера не подписаны: роутер не принял пароль заказчика';
    const names = data.names || {};
    let changed = 0;
    for (const d of foundDevices) {
      if (!d.hostname && names[d.host]) {
        d.hostname = names[d.host];
        changed++;
      }
    }
    if (!changed) return null;
    // Перерисовываем: строка вставляется на своё место по IP, порядок не страдает
    el('scan-results').innerHTML = '';
    for (const d of foundDevices) addScanResult(d);
  } catch {
    // роутер не ответил — список остаётся без имён
  }
  return null;
}

// ---------- Поиск ----------

/** «41 с», «1 мин 05 с» — сколько шёл поиск. */
function durationText(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин ${String(s % 60).padStart(2, '0')} с`;
}

el('scan-stop').addEventListener('click', () => {
  if (scanAbort) scanAbort.abort();
});

el('scan-run').addEventListener('click', async () => {
  if (scanAbort) return;
  await loadPveMacs();

  const subnet = el('scan-subnet').value.trim();
  const from = Number(el('scan-from').value);
  const to = Number(el('scan-to').value);
  const extraPortRaw = el('scan-port').value.trim();
  const extraPort = extraPortRaw ? Number(extraPortRaw) : undefined;

  // Искали с этими числами — значит, они и есть нынешние у заказчика.
  // Без этого правка «по 253» терялась бы, если забыть нажать «Сохранить».
  // Ошибку не показываем: сам поиск скажет, что не так с диапазоном
  const active = currentCustomer();
  // Карточка «Диапазон поиска» на вкладке «Заказчики» обновляется следом
  if (active) {
    customersRequest('PUT', `api/customers/${active.id}`, scanFormValues())
      .then(() => {
        if (!customerDirty) fillCustomerRange();
      })
      .catch(() => {});
  }

  const results = el('scan-results');
  const status = el('scan-status');
  results.innerHTML = '';
  status.classList.remove('hidden');
  status.textContent = 'Поиск…';
  el('scan-run').classList.add('hidden');
  el('scan-stop').classList.remove('hidden');

  scanAbort = new AbortController();
  let checked = 0;
  let total = 0;
  let found = 0;
  // Секундомер: пока ответы не пришли, без него кажется, что программа зависла
  const startedAt = Date.now();
  const spent = () => durationText(Date.now() - startedAt);
  const progress = () => {
    status.textContent = total
      ? `Проверено ${checked} из ${total}${found ? ` · найдено ${found}` : ''} · ${spent()}`
      : `Поиск… ${spent()}`;
  };
  const clock = setInterval(progress, 1000);

  try {
    const res = await fetch('api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subnet, from, to, extraPort }),
      signal: scanAbort.signal,
    });
    if (!res.ok) {
      const body = await readJson(res);
      throw new Error(body.error?.message || 'Не удалось запустить поиск');
    }
    await readNdjson(res, (msg) => {
      if (msg.type === 'start') {
        total = msg.total;
        progress();
        // Сервер начал новый список камер — старый на вкладке уже неверен
        probeErrors.clear();
        loadCameras();
        foundDevices = [];
        el('scan-sync').classList.add('hidden');
      } else if (msg.type === 'result') {
        checked++;
        if (msg.found) foundDevices.push(msg);
        if (msg.found) {
          found++;
          addScanResult(msg);
          if (msg.camera_id) loadCameras();
        }
        progress();
      } else if (msg.type === 'error') {
        throw new Error(msg.message);
      }
    });
    // Время — только самого поиска, без запроса имён у роутера после него
    clearInterval(clock);
    const took = spent();
    proposeLinkSync(subnet, from, to);
    const routerNote = await labelFromRouter();
    status.textContent = (found
      ? `Проверено ${checked} из ${total} · найдено ${found}`
      : `Проверено ${checked} из ${total} — ничего не нашлось`) + ` · за ${took}` + (routerNote ? ` · ⚠ ${routerNote}` : '');
  } catch (err) {
    if (err.name === 'AbortError') {
      status.textContent = `Остановлено · проверено ${checked} из ${total} · найдено ${found} · за ${spent()}`;
    } else {
      status.textContent = `Ошибка: ${err.message}`;
      showToast('error', err.message);
    }
  } finally {
    clearInterval(clock);
    scanAbort = null;
    el('scan-run').classList.remove('hidden');
    el('scan-stop').classList.add('hidden');
  }
});

// Enter в любом поле формы — то же, что «Искать»
for (const id of ['scan-subnet', 'scan-from', 'scan-to', 'scan-port']) {
  el(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') el('scan-run').click();
  });
}

const SCAN_KINDS = {
  homeassistant: { label: 'Home Assistant', cls: 'scan-ha' },
  wb: { label: 'Wiren Board', cls: 'scan-wb' },
  'mqtt-auth': { label: 'MQTT-брокер под паролем', cls: 'scan-other' },
  camera: { label: 'Камера', cls: 'scan-camera' },
  unifi: { label: 'UniFi OS', cls: 'scan-unifi' },
  proxmox: { label: 'Proxmox', cls: 'scan-proxmox' },
  router: { label: 'Роутер Keenetic', cls: 'scan-router' },
  modbus: { label: 'Modbus TCP', cls: 'scan-modbus' },
  player: { label: 'Музыкальный плеер', cls: 'scan-other' },
  frigate: { label: 'Frigate', cls: 'scan-video' },
  go2rtc: { label: 'go2rtc', cls: 'scan-video' },
  mqtt: { label: 'MQTT-брокер', cls: 'scan-other' },
  apple: { label: 'Устройство Apple', cls: 'scan-other' },
  alive: { label: 'Устройство в сети', cls: 'scan-alive' },
  ssh: { label: 'SSH', cls: 'scan-other' },
  'custom-port': { label: 'Свой порт', cls: 'scan-other' },
};

// ---------- Иконки перед названием вида ----------
//
// Home Assistant и NAS — из шрифта MDI (он уже подключён, интернет не нужен).
// В MDI нет Proxmox и UniFi, а Synology там представлена только общей иконкой
// NAS: для первых двух — простые собственные знаки (не копии логотипов),
// для Synology — иконка NAS. Остальным видам иконки не просили; слот под
// иконку есть у каждой строки, чтобы названия стояли ровным столбцом
const SVG = (body) => `<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true">${body}</svg>`;
const KIND_ICONS = {
  homeassistant: '<i class="mdi mdi-home-assistant"></i>',
  // две перекрещённые полосы — «X» Proxmox
  proxmox: SVG('<path d="M3 3h4l14 18h-4z"/><path d="M21 3h-4L3 21h4z"/>'),
  // кольцо с точкой — отсылка к знаку UniFi
  unifi: SVG('<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2.6"/><circle cx="12" cy="12" r="2.8"/>'),
  router: '<i class="mdi mdi-router-wireless"></i>',
  // одна иконка на вид, а не на производителя: Dahua, Hikvision и BAS-IP — все «Камера»
  camera: '<i class="mdi mdi-cctv"></i>',
};
// Вшитые метки по портам (Synology) — по id метки
const RULE_ICONS = { synology: '<i class="mdi mdi-nas"></i>' };

/**
 * «Что внутри» — жёлтым, перед остальными фактами: Frigate и go2rtc,
 * подтверждённые по сети, и запущенные аддоны HA из снимка HA Studio
 * (сопоставлены по UUID, а не по адресу — адреса на объектах одинаковые).
 *
 * Аддон, который уже виден по сети (go2rtc, Frigate), второй раз не
 * пишем: сетевая пометка свежее снимка.
 */
// ---------- Открыть в браузере ----------
//
// Порты, у которых есть веб-интерфейс, и протокол для каждого. Протокол —
// тот, что нужен устройству: Proxmox, UniFi и Frigate на 8971 отвечают
// только по https, по http страница не откроется. SSH (22), MQTT (1883),
// RTSP (554, 8554), WebRTC (8555), Modbus (502, 503) и служебный 8000
// камер браузер не откроет — их здесь нет сознательно.
const WEB_PORTS = {
  8123: 'http', // Home Assistant
  8006: 'https', // Proxmox
  11443: 'https', // UniFi OS
  8443: 'https', // UniFi Network
  8971: 'https', // Frigate с авторизацией
  5000: 'http', // Frigate без авторизации
  1984: 'http', // go2rtc
  8080: 'http', // альтернативный HTTP
  8081: 'http',
  8082: 'http',
  8083: 'http',
  8088: 'http',
  8090: 'http',
  11080: 'http', // Denon/Marantz
  9443: 'https', // Portainer
  9118: 'http', // Lampac
  5678: 'http', // n8n
  8642: 'http', // Hermes Agent (API)
  9119: 'http', // Hermes Agent (панель)
  80: 'http', // камеры, роутеры, Wiren Board
  443: 'https', // вход UniFi OS на Cloud Key и других устройствах
};

// Какой веб-порт главный у вида устройства — его и открывает кнопка.
// У Home Assistant открыт ещё 1984 go2rtc, но открывать надо сам HA
const MAIN_WEB_PORT = {
  homeassistant: [8123],
  proxmox: [8006],
  unifi: [11443, 443, 8443],
  frigate: [8971, 5000],
  go2rtc: [1984],
};

function webUrl(host, port, proto) {
  return `${proto || WEB_PORTS[port] || 'http'}://${host}:${port}/`;
}

// Настройки (вкладка «Настройки»): цвета встроенных видов и свои программы.
// Грузятся до первого поиска; не загрузились — строки красятся по CSS
let appsCfg = { builtin: [], custom: [] };

// Таблица всех проверяемых портов. Порт из поля «ещё порт» — тоже: он
// проверяется, даже если за ним нет ни вида, ни правила
async function renderPortsTable() {
  const box = el('set-ports');
  try {
    const { ports } = await readJson(await fetch('api/apps/ports'));
    const extra = Number(el('scan-port').value);
    const rows = ports.map((r) => ({ ...r, field: false }));
    if (Number.isInteger(extra) && extra > 0) {
      const hit = rows.find((r) => r.port === extra);
      if (hit) hit.field = true;
      else rows.push({ port: extra, who: [], field: true });
      rows.sort((a, b) => a.port - b.port);
    }
    box.innerHTML = '';
    for (const r of rows) {
      const row = document.createElement('div');
      row.className = 'net-set-row';
      const who = r.who.length ? r.who.join(', ') : 'без программы';
      const note = r.field ? 'поле «ещё порт» на вкладке «Сеть»' : r.who.length ? '' : 'проверяется всегда, вида нет';
      row.innerHTML = `
        <span class="net-set-ports">${r.port}</span>
        <span class="net-set-name">${escapeHtml(who)}</span>
        <span class="net-set-how">${escapeHtml(note)}</span>`;
      box.appendChild(row);
    }
  } catch {
    box.textContent = 'Не удалось получить список портов';
  }
}

async function loadApps() {
  try {
    appsCfg = await readJson(await fetch('api/apps'));
  } catch {
    // Без настроек поиск работает как раньше
  }
  renderSettings();
}

/** Цвет полосы встроенного вида — только если его меняли, иначе решает CSS. */
function kindColor(kind) {
  const b = appsCfg.builtin.find((x) => x.id === kind);
  return b && b.changed ? b.color : null;
}

/** Порт для кнопки «Открыть»: главный для вида, иначе любой веб-порт. */
function openPort(r) {
  const open = new Set(r.ports || []);
  const main = (MAIN_WEB_PORT[r.kind] || []).find((p) => open.has(p));
  if (main) return main;
  const web = Object.keys(WEB_PORTS).map(Number).find((p) => open.has(p));
  if (web) return web;
  // Свой порт из поля «ещё порт» человек и добавил, чтобы открыть
  if (r.kind === 'custom-port') return (r.ports || []).find((p) => p !== 22) || null;
  return null;
}

function appTags(r) {
  const open = new Set(r.ports || []);
  // Сервисы, найденные по сети, — ссылками на свой веб-интерфейс:
  // go2rtc на 1984 рядом с Home Assistant иначе не открыть одной кнопкой
  const tags = (r.services || []).map((s) => {
    const port = /^go2rtc/i.test(s) ? 1984 : /^frigate/i.test(s) ? [8971, 5000].find((p) => open.has(p)) : null;
    return { text: s, title: 'найдено по сети сейчас', href: port && open.has(port) ? webUrl(r.host, port) : null };
  });
  const seen = tags.map((t) => t.text.toLowerCase().split(' ')[0]);
  if (r.apps) {
    const when = r.apps.seen ? new Date(r.apps.seen).toLocaleDateString('ru-RU') : '—';
    for (const a of r.apps.addons) {
      const name = a.name.toLowerCase();
      if (seen.some((s) => name.includes(s))) continue;
      tags.push({
        text: a.version ? `${a.name} ${a.version}` : a.name,
        title: `аддон Home Assistant — по снимку ${r.apps.studio} от ${when}`,
      });
    }
  }
  // Свои программы с вкладки «Настройки». Если строка названа по первой из
  // них, её второй раз плашкой не повторяем
  const mine = r.kind === 'custom' ? (r.custom_apps || []).slice(1) : r.custom_apps || [];
  for (const a of mine) {
    tags.push({
      text: a.name,
      title: `своя программа — открыты порты ${a.ports.join(', ')}`,
      href: a.open_port ? webUrl(r.host, a.open_port, a.proto) : null,
      color: a.color,
    });
  }
  return tags
    .map((t) => {
      const style = t.color ? ` style="border-left: 3px solid ${escapeHtml(t.color)}"` : '';
      return t.href
        ? `<a class="net-app" href="${escapeHtml(t.href)}" target="_blank" rel="noopener"${style} title="${escapeHtml(`${t.title} — открыть ${t.href}`)}">${escapeHtml(t.text)}</a>`
        : `<span class="net-app"${style} title="${escapeHtml(t.title)}">${escapeHtml(t.text)}</span>`;
    })
    .join('');
}

// За что отвечает порт — для окна «Данные устройства». Номер сам по себе ничего не доказывает
// (на 80 сидят камеры и WB, на 5000 бывает и Frigate, и AirPlay), поэтому описание — «обычно»
const PORT_INFO = {
  22: ['SSH', 'Удалённый вход в консоль. Есть у серверов, Proxmox, Raspberry, роутеров, многих NAS.'],
  80: ['HTTP', 'Веб-интерфейс по http: камеры, роутеры, Wiren Board, принтеры, NAS.'],
  443: ['HTTPS', 'Веб-интерфейс по https.'],
  502: ['Modbus TCP', 'Промышленный протокол: счётчики, частотники, кондиционеры, шлюзы.'],
  503: ['Modbus TCP', 'Второй порт Modbus TCP.'],
  554: ['RTSP', 'Видеопоток камеры или регистратора.'],
  631: ['IPP', 'Печать по сети — принтер.'],
  1883: ['MQTT', 'Брокер сообщений: Wiren Board, Home Assistant (Mosquitto), умный дом.'],
  1984: ['go2rtc', 'Веб-интерфейс и API go2rtc — ретранслятор видео (часто рядом с Frigate и HA).'],
  5000: ['Frigate / NAS', 'Frigate без авторизации или веб-интерфейс Synology DSM по http. Бывает и AirPlay на Mac.'],
  5001: ['Synology DSM', 'Веб-интерфейс Synology по https.'],
  7000: ['Apple AirPlay', 'AirPlay: Apple TV, HomePod, Mac (на Synology этот порт — File Station).'],
  7100: ['Apple (служебный)', 'Служебный порт Apple TV / Mac (не для браузера).'],
  49152: ['Динамический порт', 'Служебный порт устройства (UPnP и т. п.), часто у Apple TV и телевизоров (не для браузера).'],
  49153: ['Динамический порт', 'Служебный порт устройства (UPnP и т. п.), часто у Apple TV и телевизоров (не для браузера).'],
  62078: ['Apple (служебный)', 'Служебный порт устройств Apple (iPhone, iPad, Apple TV) (не для браузера).'],
  8000: ['Hikvision SDK', 'Служебный порт камер и регистраторов Hikvision (не для браузера).'],
  8006: ['Proxmox', 'Веб-интерфейс Proxmox VE (https).'],
  8008: ['Google Cast (HTTP)', 'Служебный порт Chromecast и устройств с Google Cast: колонки, усилители, ТВ (не для браузера).'],
  8009: ['Google Cast (TLS)', 'Управление воспроизведением Chromecast и устройств с Google Cast (не для браузера).'],
  8022: ['SSH (аддон Home Assistant)', 'Доступ по SSH к Home Assistant через аддон Terminal & SSH (не для браузера).'],
  8080: ['HTTP (альтернативный)', 'Второй веб-интерфейс: роутеры, NAS, самодельные службы.'],
  8081: ['HTTP (альтернативный)', 'Ещё один веб-интерфейс: роутеры, NAS, камеры, самодельные службы.'],
  8082: ['HTTP (альтернативный)', 'Ещё один веб-интерфейс: роутеры, NAS, камеры, самодельные службы.'],
  8083: ['HTTP (альтернативный)', 'Ещё один веб-интерфейс: роутеры, NAS, камеры, самодельные службы.'],
  8088: ['HTTP (альтернативный)', 'Ещё один веб-интерфейс: роутеры, NAS, камеры, самодельные службы.'],
  8090: ['HTTP (альтернативный)', 'Ещё один веб-интерфейс: роутеры, NAS, камеры, самодельные службы.'],
  10002: ['Synology Drive', 'Synology Drive (синхронизация файлов), порт клиента.'],
  10003: ['Synology Drive', 'Synology Drive (синхронизация файлов) по https.'],
  11080: ['HTTP (Denon/Marantz)', 'Веб-интерфейс Denon/Marantz (AV-ресиверы, HEOS).'],
  9118: ['Lampac', 'Lampac — мультимедиа-сервер.'],
  5678: ['n8n', 'n8n — веб-интерфейс автоматизаций (workflow).'],
  8642: ['Hermes Agent (API)', 'Hermes Agent — OpenAI-совместимый API (/v1), ключ в /home/hermes/.hermes/.env.'],
  9119: ['Hermes Agent (панель)', 'Панель Hermes Agent: по умолчанию слушает только внутри контейнера, открывается через SSH-туннель.'],
  9443: ['Portainer', 'Веб-интерфейс Portainer (Docker) по https: проекты (Stacks), логи, файлы.'],
  8123: ['Home Assistant', 'Веб-интерфейс Home Assistant.'],
  8443: ['HTTPS (альтернативный) / UniFi', 'Веб-интерфейс UniFi Network, а также Hikvision и принтеры.'],
  8554: ['RTSP (go2rtc)', 'Видеопоток go2rtc.'],
  8555: ['WebRTC (go2rtc)', 'Видео в браузер через WebRTC.'],
  8971: ['Frigate (https)', 'Frigate с авторизацией.'],
  11443: ['UniFi OS', 'Веб-интерфейс UniFi OS (https).'],
  37777: ['Dahua (TCP-порт камеры)', 'Собственный протокол Dahua (DVRIP): SmartPSS, приложение DMSS, регистраторы Dahua. Есть у камер и регистраторов Dahua — значит, устройство Dahua. Не для браузера.'],
};

// Порты не для браузера — в окне это просто номер. Порты с https, которых нет в WEB_PORTS (Synology DSM по https и др.)
const NON_WEB_PORTS = new Set([22, 502, 503, 554, 1883, 7000, 7100, 8000, 8022, 8554, 8555, 37777, 49152, 49153, 62078]);
const HTTPS_PORTS = new Set([443, 5001, 7001, 8006, 8443, 8971, 9443, 10003, 11443]);

/** Окно «Данные устройства»: обзор, MAC, производитель и расшифровка открытых портов. */
function showDeviceDetails(r, kindLabel, tagsHtml = '') {
  const row = (k, v) => `<div class="dev-row"><span class="dev-k">${k}</span><span class="dev-v">${v}</span></div>`;
  const mac = r.mac
    ? escapeHtml(r.mac)
    : r.mac_available === false
      ? '<span class="dev-muted">недоступен: адрес за роутером или VPN (MAC виден только в той же сети)</span>'
      : '<span class="dev-muted">система не запомнила адрес</span>';
  const ports = [...(r.ports || [])].sort((a, b) => a - b);
  // Порты одного вида — одной группой: заголовок, пояснение, ниже плашки с номерами (без линии на каждый порт)
  const groups = new Map();
  const portRows = ports.length
    ? (ports.forEach((p) => {
        // Порт может принадлежать своей программе из «Настроек» (Immich на 2283, наборы Synology и принтера) —
        // тогда называем его по программе, а не «неизвестный»
        const app = (r.custom_apps || []).find((x) => (x.ports || []).includes(p));
        const info = PORT_INFO[p];
        const name = app ? app.name : info ? info[0] : 'Не опознан';
        const text = info
          ? info[1]
          : app
            ? `Порт программы «${app.name}» (вкладка «Настройки»).`
            : 'Открыт, но ни одному виду и ни одной программе не соответствует — добавьте его в «Настройки», если это ваша служба.';
        // Нажимается всё, что браузер может открыть. Порты не для браузера (SSH, MQTT, RTSP, Modbus, SDK камер) — просто номер
        const href = NON_WEB_PORTS.has(p)
          ? null
          : webUrl(r.host, p, HTTPS_PORTS.has(p) ? 'https' : WEB_PORTS[p] || (app && app.ports.length === 1 && app.proto && app.proto !== 'none' ? app.proto : 'http'));
        const num = href
          ? `<a class="dev-port-n dev-port-link" href="${escapeHtml(href)}" target="_blank" rel="noopener" title="Открыть ${escapeHtml(href)}">${p}</a>`
          : `<span class="dev-port-n">${p}</span>`;
        if (!groups.has(name)) groups.set(name, { texts: new Set(), nums: [] });
        const g = groups.get(name);
        g.texts.add(text);
        g.nums.push(num);
      }),
      [...groups].map(([name, g]) => `<div class="dev-group">
          <div class="dev-group-name">${escapeHtml(name)}</div>
          <div class="dev-muted">${[...g.texts].map(escapeHtml).join(' ')}</div>
          <div class="dev-port-list">${g.nums.join('')}</div>
        </div>`).join(''))
    : '<div class="dev-muted">Открытых портов не найдено.</div>';
  const back = document.createElement('div');
  back.className = 'modal-backdrop';
  back.innerHTML = `
    <div class="modal dev-modal" role="dialog" aria-modal="true">
      <div class="modal-head"><h3>Данные устройства · ${escapeHtml(r.host)}</h3><button type="button" class="modal-close" title="Закрыть">✕</button></div>
      <div class="modal-body">
        <h4 class="dev-title">Обзор</h4>
        ${row('Адрес', escapeHtml(r.host))}
        ${row('Имя', r.hostname ? escapeHtml(r.hostname) : '<span class="dev-muted">—</span>')}
        ${row('MAC', mac)}
        ${row('Производитель', r.mac_vendor ? escapeHtml(r.mac_vendor) : '<span class="dev-muted">—</span>')}
        ${row('Опознано как', escapeHtml(kindLabel))}
        ${tagsHtml ? `<h4 class="dev-title">Что внутри</h4><div class="dev-tags">${tagsHtml}</div>` : ''}
        <h4 class="dev-title">Порты и службы</h4>
        ${portRows}
      </div>
      <div class="modal-foot"><button type="button" class="btn btn-primary btn-small dev-ok">Закрыть</button></div>
    </div>`;
  const close = () => { back.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  back.querySelector('.modal-close').addEventListener('click', close);
  back.querySelector('.dev-ok').addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  document.body.appendChild(back);
}

// Режим Keenetic из заголовка Ndm-Sysmode. В поиске, сохранённом до появления
// поля `mode`, он был в пояснении («режим extender») — разбираем и его
function routerMode(r) {
  return r.mode || (/режим (\S+)/.exec(r.note || '') || [])[1] || 'router';
}

// Keenetic в режиме extender — точка доступа, а не роутер
function routerLabel(r) {
  const mode = routerMode(r);
  if (mode === 'router') return 'Роутер Keenetic';
  if (mode === 'extender' || mode === 'ap') return 'Точка доступа Keenetic';
  return `Keenetic (режим ${mode})`;
}

// UniFi: контроллер (отвечает /status с версией) отдельно от остального — точек
// доступа, коммутаторов, шлюзов. Что именно из них, по портам не определить.
// Поиск, сохранённый до появления `role`, — «устройство»: контроллер в нём не угадать
function unifiLabel(r) {
  if (r.kind === 'unifi') {
    if (r.role === 'os') return 'UniFi OS';
    return r.role === 'controller' ? 'UniFi Controller' : 'Устройство UniFi (точка доступа, роутер)';
  }
  // Устройство Ubiquiti, у которого открыт только SSH или свой порт, — тоже оборудование UniFi
  if (['ssh', 'custom-port'].includes(r.kind) && /ubiquiti/i.test(r.mac_vendor || '')) return 'Устройство UniFi (точка доступа, роутер)';
  return null;
}

function addScanResult(r) {
  // Хост, опознанный только по своей программе: название и цвет — её
  const own = r.kind === 'custom' ? (r.custom_apps || [])[0] : null;
  const kind = own
    ? { label: own.name, cls: 'scan-other' }
    : SCAN_KINDS[r.kind] || { label: r.kind, cls: 'scan-other' };
  const color = own ? own.color : kindColor(r.kind);
  const label = r.vendor ? `${kind.label} ${r.vendor}` : r.kind === 'router' ? routerLabel(r) : unifiLabel(r) || kind.label;
  const pveGuest = r.mac ? pveByMac.get(String(r.mac).toLowerCase()) : null;
  const facts = [
    // Имя и версия Home Assistant — из его же mDNS-объявления
    r.ha?.name || null,
    r.ha?.version ? `HA ${r.ha.version}` : null,
    // 37777 — собственный порт Dahua (SmartPSS, регистраторы): в списке портов он просто число, а так сразу видно, чей он
    (r.ports || []).includes(37777) ? 'порт 37777 · Dahua' : null,
    r.serial ? `S/N ${r.serial}` : null,
    r.hw ? `рев. ${r.hw}` : null,
    r.release || null,
    r.note || null,
    r.hostname || null,
    // «Локальный MAC» — пояснение для окна, в строке оно только растягивает её
    // «Proxmox Server» у машины Proxmox повторяет золотистую плашку — не дублируем
    r.mac_vendor && !/^локальный/.test(r.mac_vendor) && !(pveGuest && /proxmox/i.test(r.mac_vendor)) ? r.mac_vendor : null,
  ].filter(Boolean);
  const nPorts = (r.ports || []).length;

  const port = own ? own.open_port : openPort(r);
  const url = own ? (port ? webUrl(r.host, port, own.proto) : null) : port ? webUrl(r.host, port) : null;

  const row = document.createElement('div');
  // Машина Proxmox, которую поиск иначе показал бы серой (SSH, «свой порт», «в сети») — золотистой, как Proxmox.
  // Опознанные виды (Home Assistant, UniFi, камера…) свой цвет сохраняют
  // Машина Proxmox с этим MAC — по имени из статистики вкладки «Proxmox», золотистой плашкой перед остальными фактами
  const pveFact = pveGuest
    ? `<span class="scan-pve-fact">Proxmox: ${pveGuest.kind === 'vm' ? 'виртуалка' : 'контейнер'}</span> <span class="scan-pve-name">${escapeHtml(pveGuest.name)} (${pveGuest.vmid})</span>${facts.length ? ' · ' : ''}`
    : '';
  const goldGuest = Boolean(pveGuest) && ['ssh', 'custom-port', 'custom', 'alive', 'apple', 'mqtt', 'mqtt-auth'].includes(r.kind);
  row.className = `scan-row ${kind.cls}${goldGuest ? ' scan-pve-guest' : ''}`;
  if (color && !goldGuest) {
    row.style.borderLeftColor = color;
    row.style.setProperty('--kind-color', color);
  } else if (!goldGuest) {
    // Цвет иконки — цвет вида по умолчанию. Раньше он брался только из CSS
    // (HA, UniFi, Proxmox, Keenetic), и иконка камеры была серой при красной полосе
    const def = appsCfg.builtin.find((x) => x.id === r.kind)?.default_color;
    if (def) row.style.setProperty('--kind-color', def);
  }
  // «Открыть» есть только там, где есть веб-интерфейс; у чистого SSH
  // или Modbus на его месте пустое место той же ширины — кнопки
  // «Скопировать» стоят ровным столбцом
  row.innerHTML = `
    <span class="scan-host">${escapeHtml(r.host)}</span>
    <span class="scan-kind"><span class="scan-icon">${(own ? RULE_ICONS[own.id] : KIND_ICONS[r.kind]) || ''}</span>${escapeHtml(label)}</span>
    <span class="scan-facts">${pveFact}${escapeHtml(facts.join(' · '))}</span>
    <span class="scan-ports">${
      nPorts ? `<button type="button" class="net-ports-btn" title="Порты, службы и данные устройства">${nPorts} ${nPorts === 1 ? 'порт' : nPorts < 5 ? 'порта' : 'портов'}</button>` : ''
    }</span>
    ${
      url
        ? `<a class="btn btn-secondary btn-small scan-open" href="${escapeHtml(url)}" target="_blank" rel="noopener" title="${escapeHtml(url)}">Открыть :${port}</a>`
        : '<span class="scan-open scan-open-empty"></span>'
    }
    <button type="button" class="btn btn-secondary btn-small scan-use">Скопировать</button>
  `;
  const portsBtn = row.querySelector('.net-ports-btn');
  if (portsBtn) portsBtn.addEventListener('click', () => showDeviceDetails(r, label, appTags(r)));
  row.querySelector('.scan-use').addEventListener('click', () => copyToClipboard(r.host, `Адрес ${r.host} скопирован`));
  // Сервер проверяет адреса параллельно, и результаты приходят в порядке
  // готовности (устройство с 6 портами отвечает позже) — вставляем строку
  // на её место по IP, а не в конец списка
  const key = ipKey(r.host);
  row.dataset.ipKey = key;
  const box = el('scan-results');
  const next = [...box.children].find((x) => Number(x.dataset.ipKey) > key);
  box.insertBefore(row, next || null);
}

// IP -> число для сравнения (192.168.1.10 > 192.168.1.9)
function ipKey(host) {
  const p = String(host).split('.').map(Number);
  return p.length === 4 && p.every((n) => n >= 0 && n <= 255)
    ? ((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3]
    : Number.MAX_SAFE_INTEGER;
}

// ---------- Группы «Сканировать», «Заказчики», «Справочник» и вкладки внутри них ----------

let activeArea = 'scan';
// Вернулись в группу — открывается вкладка, на которой из неё ушли
const lastArea = { scan: 'scan', customers: 'customers', book: 'updates' };

function switchArea(name) {
  activeArea = name;
  for (const btn of document.querySelectorAll('.area-tab')) {
    btn.classList.toggle('area-active', btn.dataset.area === name);
  }
  const group = document.querySelector(`.area-tab[data-area="${name}"]`).closest('[data-tabs]').dataset.tabs;
  lastArea[group] = name;
  for (const bar of document.querySelectorAll('[data-tabs]')) {
    bar.classList.toggle('hidden', bar.dataset.tabs !== group);
  }
  for (const btn of document.querySelectorAll('.area-group')) {
    btn.classList.toggle('area-group-active', btn.dataset.group === group);
  }
  el('area-scan').classList.toggle('hidden', name !== 'scan');
  el('area-cameras').classList.toggle('hidden', name !== 'cameras');
  el('area-settings').classList.toggle('hidden', name !== 'settings');
  el('area-customers').classList.toggle('hidden', name !== 'customers');
  el('area-proxmox').classList.toggle('hidden', name !== 'proxmox');
  el('area-router').classList.toggle('hidden', name !== 'router');
  el('area-sniff').classList.toggle('hidden', name !== 'sniff');
  // Снифер держит сессию роутера — ушли из раздела, выходим из роутера
  if (name !== 'sniff') snStop();
  else snRouterLoad().then(ipaLoad).then(() => { if (!el('sn-pane-ipapps').classList.contains('hidden')) ipaRender(); });
  if (name === 'router') loadRouterLast();
  // У нового заказчика диапазон берётся из полей поиска — они могли смениться
  if (name === 'customers' && creatingCustomer && !customerDirty) fillCustomerRange();
  if (name === 'customers') refreshCustScans();
  if (name === 'proxmox') loadProxmoxLast();
  if (name === 'settings') renderPortsTable(); // порт из поля мог смениться
  // Справочник: одна область, внутри — по странице на вкладку
  el('area-book').classList.toggle('hidden', !['updates', 'vpn', 'paths'].includes(name));
  for (const pane of ['updates', 'vpn', 'paths']) el(`set-pane-${pane}`).classList.toggle('hidden', name !== pane);
  if (name === 'updates') loadUpdates();
  if (name === 'vpn') loadVpn();
  if (name === 'paths') loadPaths();
  // Снимки обновляются, только пока вкладку видно: камеры не дёргаем зря
  if (name === 'cameras') startSnapshots();
  else stopSnapshots();
}

for (const btn of document.querySelectorAll('.area-tab')) {
  btn.addEventListener('click', () => switchArea(btn.dataset.area));
}
for (const btn of document.querySelectorAll('.area-group')) {
  btn.addEventListener('click', () => switchArea(lastArea[btn.dataset.group]));
}

// Глазок в поле пароля: по умолчанию пароль скрыт, по клику показывается (и обратно)
for (const btn of document.querySelectorAll('.pass-eye')) {
  btn.addEventListener('click', () => {
    const input = el(btn.dataset.for);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.classList.toggle('on', show);
    btn.title = show ? 'Скрыть пароль' : 'Показать пароль';
    btn.querySelector('.mdi').className = `mdi mdi-${show ? 'eye-off' : 'eye'}`;
  });
}

// ---------- Proxmox: статистика ----------
//
// Считывается только по кнопке (на объекте может не быть VPN — автоматически вкладка висела бы).
// Адрес, логин и пароль — из строки «Proxmox» заказчика на вкладке «Заказчики» (как у роутера),
// последний результат хранится у заказчика и показывается при заходе на вкладку.

/** Байты → «238 ГБ» / «1,4 ТБ». */
function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const gb = n / 1024 ** 3;
  if (gb >= 1000) return `${(gb / 1024).toFixed(1).replace('.', ',')} ТБ`;
  return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1).replace('.', ',')} ГБ`;
}

function fmtUptime(sec) {
  if (!sec) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return d ? `${d} д ${h} ч` : `${h} ч ${Math.floor((sec % 3600) / 60)} мин`;
}

/** Полоса «занято из всего»: бирюзовая, оранжевая от 75%, красная от 90%. */
function pveBar(used, total) {
  const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  const level = pct >= 90 ? 'pve-crit' : pct >= 75 ? 'pve-warn' : '';
  return `<div class="pve-meter ${level}"><div class="pve-track"><div class="pve-fill" style="width:${pct}%"></div></div><span class="pve-pct">${pct}%</span></div>`;
}

/** Три крупные цифры: занято · свободно · всего. */
function pveNumbers(used, total) {
  return `<div class="pve-nums">
    <div class="pve-num"><i class="mdi mdi-database"></i><div class="pve-num-text"><b>${fmtBytes(used)}</b><span>занято</span></div></div>
    <div class="pve-num"><i class="mdi mdi-check-circle-outline pve-free"></i><div class="pve-num-text"><b class="pve-free">${fmtBytes(total - used)}</b><span>свободно</span></div></div>
    <div class="pve-num"><i class="mdi mdi-harddisk"></i><div class="pve-num-text"><b>${fmtBytes(total)}</b><span>всего</span></div></div>
  </div>`;
}

// Что лежит в хранилище — словами, а не «images,rootdir»
function pveStorageWhat(s) {
  const c = String(s.content || '');
  const what = [];
  if (/images|rootdir/.test(c)) what.push('диски виртуалок и контейнеров');
  if (/backup/.test(c)) what.push('резервные копии');
  if (/iso/.test(c)) what.push('образы ISO');
  if (/vztmpl/.test(c)) what.push('шаблоны контейнеров');
  return what.length ? what.join(', ') : c;
}

function pveDiskRole(d) {
  if (d.system) return { text: 'Системный диск', hint: 'на нём стоит сам Proxmox', cls: 'pve-role-sys' };
  if (d.type === 'usb') return { text: 'Внешний USB-диск', hint: 'подключён снаружи', cls: 'pve-role-ext' };
  return { text: 'Дополнительный диск', hint: 'внутренний, под данные', cls: 'pve-role-add' };
}

// «Ext — Samsung SSD 980 500GB · дополнительный диск»: где физически лежит диск машины
function pveGuestWhere(g, d, diskByDev) {
  const list = (g.storages || []).map((name) => {
    const s = d.storages.find((x) => x.storage === name);
    const k = s && diskByDev[s.on_disk];
    if (!k) return `<div class="pve-where"><b>${escapeHtml(name)}</b></div>`;
    const role = pveDiskRole(k);
    return `<div class="pve-where"><b>${escapeHtml(name)}</b> (${escapeHtml(k.model || k.devpath)})
      <span class="pve-role-tag ${role.cls}">${role.text}</span></div>`;
  });
  return list.join('') || '—';
}

function renderProxmox(d) {
  const body = el('pve-body');
  if (!d || !d.saved_at) {
    body.innerHTML = '<p class="scan-hint">Статистика ещё не считывалась. Нажмите «Считать».</p>';
    el('pve-status').textContent = '';
    return;
  }
  el('pve-status').textContent = `Считано ${new Date(d.saved_at).toLocaleString('ru-RU')} · сервер ${d.host}`;
  const disks = d.disks || [];
  const diskByDev = Object.fromEntries(disks.map((x) => [x.devpath, x]));
  const running = d.guests.filter((g) => g.status === 'running').length;

  // 1. Сервер: память и процессор
  const nodes = d.nodes
    .map((n) => `
      <div class="pve-card pve-card-wide">
        <h4><i class="mdi mdi-server"></i> Сервер ${escapeHtml(n.node)}
          <span class="pve-badge ${n.status === 'online' ? 'pve-badge-ok' : ''}">${n.status === 'online' ? 'в сети' : escapeHtml(n.status || '')}</span>
          <span class="pve-sub">работает без перезагрузки ${fmtUptime(n.uptime)} · виртуалок и контейнеров работает ${running} из ${d.guests.length}</span></h4>
        <div class="pve-two">
          <div>
            <div class="pve-label">Оперативная память</div>
            ${pveBar(n.mem, n.maxmem)}
            ${pveNumbers(n.mem, n.maxmem)}
          </div>
          <div>
            <div class="pve-label">Процессор · ${n.maxcpu} ядер</div>
            ${pveBar((n.cpu || 0) * 100, 100)}
            <div class="pve-note">Сейчас занят на ${Math.round((n.cpu || 0) * 100)}%.</div>
          </div>
        </div>
      </div>`)
    .join('');

  // 2. Физические диски сервера
  const diskCards = disks
    .map((k) => {
      const role = pveDiskRole(k);
      const used = d.storages.filter((s) => s.on_disk === k.devpath).map((s) => s.storage);
      const kind = { nvme: 'NVMe SSD', ssd: 'SSD', hdd: 'жёсткий диск', usb: 'USB' }[k.type] || k.type || '';
      return `
      <div class="pve-card">
        <div class="pve-role ${role.cls}">${role.text}</div>
        <div class="pve-role-hint">${role.hint}</div>
        <div class="pve-disk-name">${escapeHtml(k.model || k.devpath)}</div>
        <div class="pve-note">${kind} · ${fmtBytes(k.size)} · ${escapeHtml(k.devpath)}</div>
        <div class="pve-note">Здоровье: ${k.health === 'PASSED' ? '<b class="pve-good">исправен</b>' : `<b class="pve-bad">${escapeHtml(k.health || 'неизвестно')}</b>`}${
          k.wearout != null ? ` · ресурс SSD: осталось ${k.wearout}%` : ''}</div>
        ${used.length ? `<div class="pve-note">Хранилища на нём: ${used.map(escapeHtml).join(', ')}</div>` : ''}
      </div>`;
    })
    .join('');

  // 3. Хранилища — что это, на каком диске, сколько осталось
  const stores = d.storages
    .filter((s) => s.maxdisk > 0)
    .sort((a, b) => (/images|rootdir/.test(b.content) ? 1 : 0) - (/images|rootdir/.test(a.content) ? 1 : 0))
    .map((s) => {
      const k = diskByDev[s.on_disk];
      const role = k ? pveDiskRole(k) : null;
      const pct = Math.round((s.disk / s.maxdisk) * 100);
      const thin = s.plugintype === 'lvmthin';
      const warn = pct >= 90
        ? `<div class="pve-alert">Почти заполнено.${thin ? ' Тонкий том при 100% останавливает виртуалки — освободите место.' : ' Освободите место.'}</div>`
        : '';
      return `
      <div class="pve-card">
        <h4>${escapeHtml(s.storage)} ${role ? `<span class="pve-role-tag ${role.cls}">${role.text}</span>` : ''}</h4>
        <div class="pve-what">Здесь: ${escapeHtml(pveStorageWhat(s))}</div>
        <div class="pve-note">Лежит на: ${k ? `${escapeHtml(k.model)} (${fmtBytes(k.size)})` : 'не удалось определить диск'}</div>
        <div class="pve-note">${thin ? 'Тонкий том LVM: место выделяется по мере записи' : s.plugintype === 'dir' ? 'Обычная папка на диске' : escapeHtml(s.plugintype || '')}</div>
        ${pveBar(s.disk, s.maxdisk)}
        ${pveNumbers(s.disk, s.maxdisk)}
        ${warn}
      </div>`;
    })
    .join('');

  // 4. Виртуалки и контейнеры
  const rows = d.guests
    .map((g) => {
      const on = g.status === 'running';
      const diskText = g.kind === 'ct' && on ? `${fmtBytes(g.disk)} из ${fmtBytes(g.maxdisk)}` : fmtBytes(g.maxdisk);
      return `
      <tr class="${on ? '' : 'pve-off'}">
        <td class="pve-id">${g.vmid}</td>
        <td><b>${escapeHtml(g.name || '')}</b>${g.template ? ' <span class="pve-badge">шаблон</span>' : ''}</td>
        <td>${g.kind === 'vm' ? 'Виртуалка' : 'Контейнер'}</td>
        <td>${on ? '<span class="pve-on">● работает</span>' : '○ выключена'}</td>
        <td>${(g.ips || []).map((ip) => `<div class="pve-ip">${escapeHtml(ip)}</div>`).join('') || '<span class="pve-sub">нет</span>'}</td>
        <td>${g.maxcpu || '—'}</td>
        <td>${on ? `${fmtBytes(g.mem)} из ${fmtBytes(g.maxmem)}` : `выделено ${fmtBytes(g.maxmem)}`}</td>
        <td>${diskText}</td>
        <td>${pveGuestWhere(g, d, diskByDev)}</td>
      </tr>`;
    })
    .join('');

  body.innerHTML = `
    ${nodes}
    <h3 class="pve-title"><i class="mdi mdi-harddisk"></i> Физические диски сервера</h3>
    <div class="pve-grid">${diskCards || '<p class="scan-hint">Proxmox не отдал список дисков (нужны права на чтение дисков).</p>'}</div>
    <h3 class="pve-title"><i class="mdi mdi-database"></i> Хранилища — куда Proxmox кладёт данные</h3>
    <div class="pve-grid">${stores}</div>
    <h3 class="pve-title"><i class="mdi mdi-monitor-multiple"></i> Виртуалки и контейнеры · ${d.guests.length}, работает ${running}</h3>
    <div class="pve-table-wrap"><table class="pve-table">
      <thead><tr><th>№</th><th>Имя</th><th>Что это</th><th>Состояние</th><th>IP-адрес</th><th>Ядер</th><th>Память</th><th>Диск</th><th>Хранилище (физический диск)</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="scan-hint">«Диск» у контейнера — занято из выделенного; у виртуалки — выделенный размер (сколько занято внутри, Proxmox без guest agent не знает).
    «Память» у выключенной машины — сколько ей выделено.</p>`;
}

async function loadProxmoxLast() {
  const c = currentCustomer();
  el('pve-customer').textContent = c ? `Заказчик «${c.name}»` : 'Заказчик не выбран';
  if (!c) return renderProxmox(null);
  try {
    renderProxmox(await readJson(await fetch(`api/proxmox/last?customer=${encodeURIComponent(c.id)}`)));
  } catch {
    renderProxmox(null);
  }
}

el('pve-read').addEventListener('click', async () => {
  const c = currentCustomer();
  const status = el('pve-status');
  // Берём то, что сейчас в полях заказчика (можно проверить до «Сохранить»)
  const row = devRows().find((l) => l.dataset.type === 'proxmox' && l.querySelector('.lk-url').value.trim());
  if (!row) {
    status.textContent = '✗ На вкладке «Заказчики» в строке «Proxmox» не указан адрес';
    return;
  }
  const btn = el('pve-read');
  btn.disabled = true;
  status.textContent = 'Считываю…';
  try {
    const res = await fetch('api/proxmox/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: row.querySelector('.lk-url').value,
        username: row.querySelector('.lk-user').value.trim(),
        password: row.querySelector('.lk-pass').value,
        customer: c ? c.id : '',
      }),
    });
    const data = await readJson(res);
    if (!res.ok) throw new Error((data.error && data.error.message) || 'Не удалось считать');
    renderProxmox(data);
    // Основная таблица на «Сеть» подписывается машинами Proxmox сразу, без нового поиска
    await loadPveMacs();
    if (!scanAbort) {
      el('scan-results').innerHTML = '';
      for (const d of foundDevices) addScanResult(d);
    }
  } catch (err) {
    status.textContent = `✗ ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

// ---------- Камеры ----------
//
// Список — на сервере (найденные поиском + добавленные руками), здесь
// только показ. Логин и пароль приходят открытым текстом: секретности
// нет сознательно, решение пользователя — работа в локальной сети объекта.

// Как часто обновлять кадр в сетке. Чаще — нагрузка на камеры без пользы
// для глаза; живое видео — по кнопке «Видео»
const SNAPSHOT_EVERY_MS = 2000;

let camList = [];
let camVendors = [];
// id → { el, timer, url, stopped, visible }
const tiles = new Map();

// Кадры — только у плиток, которые видно на экране: у регистратора на 32
// канала иначе шло бы 16 запросов в секунду к одному устройству ради
// плиток, которые никто не смотрит
const visibility = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const t = tiles.get(e.target.dataset.id);
    if (!t) continue;
    t.visible = e.isIntersecting;
    if (t.visible && activeArea === 'cameras' && !t.timer && !t.stopped) refreshTile(e.target.dataset.id);
  }
});

async function loadCameras() {
  if (IN_HA) return;
  try {
    const res = await fetch('api/cameras');
    const body = await readJson(res);
    camList = body.cameras || [];
    camVendors = body.vendors || [];
    renderCameras();
  } catch (err) {
    showToast('error', err.message);
  }
}

/**
 * Раскладка — раскрывающиеся группы, каждая со своим заголовком:
 *   «Камеры по IP» — камеры, к которым ходим напрямую по их адресу;
 *   «Регистратор …» — по группе на регистратор, внутри его каналы;
 *   «Не поддерживаются» — то, что опознали, но смотреть не умеем (BAS-IP).
 *
 * Просьба пользователя: камеры по IP и каналы регистратора не смешивать,
 * и не показывать всё сразу — пусть разворачивается. Камера, подключённая
 * к регистратору, есть в обеих группах (напрямую и каналом), и на её плитке
 * в «Камерах по IP» написано, каким каналом она идёт в регистраторе.
 * Сравнение по IP тут законно: один поиск, одна сеть.
 *
 * Группы по умолчанию свёрнуты (если группа одна — раскрыта); что раскрыто —
 * помнит браузер. Кадры идут только у плиток раскрытых групп: свёрнутые
 * плитки не видны, и наблюдатель видимости их не опрашивает.
 */
function layoutGroups() {
  const nvrs = camList.filter((c) => c.kind === 'nvr');
  const channels = camList.filter((c) => c.parent);
  // Адрес камеры → какой это канал какого регистратора
  const viaNvr = new Map();
  for (const ch of channels) {
    const nvr = nvrs.find((n) => n.id === ch.parent);
    if (ch.channel_ip) viaNvr.set(ch.channel_ip, { channel: ch.channel, nvr: nvr?.host });
  }
  const top = camList.filter((c) => !c.parent && c.kind !== 'nvr');
  const groups = [];
  const direct = top.filter((c) => c.vendor || !c.brand);
  if (direct.length) {
    groups.push({
      key: 'ip',
      icon: 'mdi-cctv',
      title: 'Камеры по IP',
      meta: `${direct.length} ${plural(direct.length, 'камера', 'камеры', 'камер')}`,
      items: direct,
      viaNvr,
    });
  }
  for (const nvr of nvrs) {
    const list = channels.filter((c) => c.parent === nvr.id).sort((a, b) => a.channel - b.channel);
    const online = list.filter((c) => c.online !== false).length;
    groups.push({
      key: `nvr:${nvr.host}`,
      icon: 'mdi-server-network',
      title: `Регистратор ${[nvr.vendor_label, nvr.model].filter(Boolean).join(' ')}`,
      host: nvr.host,
      meta: `${list.length} ${plural(list.length, 'канал', 'канала', 'каналов')} · в сети ${online}`,
      error: nvr.error,
      nvr,
      items: list,
    });
  }
  const other = top.filter((c) => !c.vendor && c.brand);
  if (other.length) {
    groups.push({
      key: 'other',
      icon: 'mdi-help-circle-outline',
      title: 'Не поддерживаются',
      meta: [...new Set(other.map((c) => c.brand.toUpperCase()))].join(', ') + ` · ${other.length}`,
      items: other,
    });
  }
  return groups;
}

function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

// Что раскрыто — помнит браузер (только удобство: нет памяти — всё свёрнуто)
function loadOpenGroups() {
  try {
    return new Set(JSON.parse(localStorage.getItem('net-open-groups') || '[]'));
  } catch {
    return new Set();
  }
}
const openGroups = loadOpenGroups();
function saveOpenGroups() {
  try {
    localStorage.setItem('net-open-groups', JSON.stringify([...openGroups]));
  } catch {
    // нет хранилища — просто не запомним
  }
}

const groupEls = new Map(); // key → { el, head, body }

function makeGroup(key) {
  const g = { el: document.createElement('section'), head: null, body: null };
  g.el.className = 'net-group';
  g.el.innerHTML = `
    <div class="net-group-head" role="button" tabindex="0">
      <i class="mdi mdi-chevron-right net-group-chevron"></i>
      <i class="mdi net-group-icon"></i>
      <span class="net-group-title"></span>
      <span class="net-group-host"></span>
      <span class="net-group-meta"></span>
      <span class="net-group-error"></span>
      <span class="net-group-actions"></span>
    </div>
    <div class="net-group-body net-cam-grid"></div>`;
  g.head = g.el.querySelector('.net-group-head');
  g.body = g.el.querySelector('.net-group-body');
  const toggle = () => {
    if (openGroups.has(key)) openGroups.delete(key);
    else openGroups.add(key);
    saveOpenGroups();
    renderCameras();
  };
  g.head.addEventListener('click', (e) => {
    if (e.target.closest('.net-group-actions')) return;
    toggle();
  });
  g.head.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggle();
    }
  });
  return g;
}

function fillGroup(g, group, open) {
  g.el.classList.toggle('net-group-open', open);
  g.el.classList.toggle('net-group-nvr', Boolean(group.nvr));
  g.el.querySelector('.net-group-icon').className = `mdi ${group.icon} net-group-icon`;
  g.el.querySelector('.net-group-title').textContent = group.title;
  g.el.querySelector('.net-group-host').textContent = group.host || '';
  g.el.querySelector('.net-group-meta').textContent = group.meta;
  g.el.querySelector('.net-group-error').textContent = group.error || '';
  const actions = g.el.querySelector('.net-group-actions');
  if (group.nvr) {
    actions.innerHTML = `
      <a class="btn btn-secondary btn-small" href="http://${escapeHtml(group.host)}/" target="_blank" rel="noopener">Открыть :80</a>`;
  } else {
    actions.innerHTML = '';
  }
}

function renderCameras({ noProbe = false } = {}) {
  const groups = layoutGroups();
  const viewable = camList.filter((c) => c.kind !== 'nvr' && (c.vendor || !c.brand));
  // В счётчике — только камеры по IP: каналы регистратора и сам регистратор не считаются
  // (раньше 14 камер и 16 каналов давали «30»)
  const byIp = viewable.filter((c) => !c.parent);
  const count = el('cam-count');
  count.textContent = byIp.length;
  count.classList.toggle('hidden', !byIp.length);
  el('cam-empty').classList.toggle('hidden', camList.length > 0);
  // Общий выбор производителя — только пока есть неопознанные
  el('cam-vendor-all-box').classList.toggle('hidden', !camList.some((c) => !c.vendor && !c.brand && !c.parent));

  // Плитки, которых больше нет, — убрать вместе с их таймером
  const ids = new Set(groups.flatMap((g) => g.items.map((c) => c.id)));
  for (const [id, t] of tiles) {
    if (!ids.has(id)) {
      clearTimeout(t.timer);
      if (t.url) URL.revokeObjectURL(t.url);
      visibility.unobserve(t.el);
      t.el.remove();
      tiles.delete(id);
    }
  }
  const keys = new Set(groups.map((g) => g.key));
  for (const [key, g] of groupEls) {
    if (!keys.has(key)) {
      g.el.remove();
      groupEls.delete(key);
    }
  }

  const grid = el('cam-grid');
  for (const group of groups) {
    let g = groupEls.get(group.key);
    if (!g) {
      g = makeGroup(group.key);
      groupEls.set(group.key, g);
    }
    const open = groups.length === 1 || openGroups.has(group.key);
    // appendChild переносит уже существующий элемент — так держится порядок
    grid.appendChild(g.el);
    fillGroup(g, group, open);
    for (const cam of group.items) {
      let t = tiles.get(cam.id);
      if (!t) {
        t = makeTile(cam);
        tiles.set(cam.id, t);
        visibility.observe(t.el);
      }
      g.body.appendChild(t.el);
      fillTile(t, cam, group.viaNvr?.get(cam.host));
    }
  }
  if (!noProbe) probeAll();
  if (activeArea === 'cameras') startSnapshots();
}

/**
 * Паспорт (камера или регистратор) — сразу для всех устройств, а не когда
 * плитку покажут: группы свёрнуты, и регистратор иначе так и сидел бы
 * среди камер, пока его плитку не откроют. По три запроса разом — Net
 * Scanner всё равно ставит запросы к одному адресу в очередь.
 */
const probing = new Set();
const probeErrors = new Map(); // id → текст ошибки
let probeRunning = false;

async function probeAll() {
  if (probeRunning) return;
  probeRunning = true;
  try {
    for (;;) {
      const todo = camList
        .filter((c) => !c.parent && c.vendor && !c.info_read && !probing.has(c.id) && !probeErrors.has(c.id))
        .slice(0, 3);
      if (!todo.length) break;
      await Promise.all(
        todo.map(async (c) => {
          probing.add(c.id);
          try {
            const res = await fetch(`api/cameras/${c.id}/probe`, { method: 'POST' });
            if (!res.ok) {
              const body = await res.json().catch(() => ({}));
              probeErrors.set(c.id, body.error?.message || `Ошибка ${res.status}`);
            }
          } catch {
            probeErrors.set(c.id, 'Net Scanner не отвечает');
          } finally {
            probing.delete(c.id);
          }
        })
      );
      // Список с моделями и каналами регистраторов; отрисовка — в конце,
      // без нового круга probeAll
      const res = await fetch('api/cameras');
      camList = (await readJson(res)).cameras || [];
    }
  } finally {
    probeRunning = false;
  }
  renderCameras({ noProbe: true });
}

function makeTile(cam) {
  const t = { el: document.createElement('div'), timer: null, url: null, stopped: false, visible: false, kind: 'tile' };
  t.el.className = 'net-cam';
  t.el.dataset.id = cam.id;
  t.el.innerHTML = `
    <div class="net-cam-frame">
      <img alt="" />
      <span class="net-cam-msg">Загрузка…</span>
    </div>
    <div class="net-cam-info">
      <span class="net-cam-host"></span>
      <span class="net-cam-model"></span>
    </div>
    <div class="net-cam-clock hidden"></div>
    <div class="net-cam-net hidden"></div>
    <div class="net-cam-streams hidden"></div>
    <div class="net-cam-also hidden"></div>
    <div class="net-cam-actions"></div>
`;
  t.el.querySelector('.net-cam-frame').addEventListener('click', () => {
    const c = camList.find((x) => x.id === cam.id);
    if (c && c.vendor) openLive(c);
  });
  return t;
}

const fmtOffset = (min) => `GMT${min < 0 ? '−' : '+'}${Math.floor(Math.abs(min) / 60)}${Math.abs(min) % 60 ? ':' + String(Math.abs(min) % 60).padStart(2, '0') : ''}`;

// Строка «время · пояс · NTP». Красным — то, что ломает работу: часы камеры
// врут (> 2 мин) или пояс не совпадает с поясом компьютера (ONVIF считает по UTC)
function fillClock(box, c) {
  box.classList.toggle('hidden', !c);
  if (!c) return;
  const diff = Math.abs(c.diff_sec);
  const diffText = diff < 120 ? null : diff >= 3600 ? `${(c.diff_sec / 3600).toFixed(1)} ч` : `${Math.round(c.diff_sec / 60)} мин`;
  const tzBad = c.tz_offset_min !== null && c.tz_offset_min !== c.pc_offset_min;
  const tz = c.tz_offset_min !== null ? fmtOffset(c.tz_offset_min) : '';
  const parts = [
    `<i class="mdi mdi-clock-outline"></i> ${escapeHtml(c.time)}`,
    diffText ? `<span class="net-cam-warn">часы расходятся на ${escapeHtml(diffText)}</span>` : null,
    `<span class="${tzBad ? 'net-cam-warn' : ''}">пояс ${escapeHtml([tz, c.tz_desc].filter(Boolean).join(' '))}${tzBad ? ` (у компьютера ${fmtOffset(c.pc_offset_min)})` : ''}</span>`,
    `<span class="${c.ntp ? '' : 'net-cam-warn'}">NTP ${c.ntp ? 'включён' : 'выключен'}</span>`,
  ].filter(Boolean);
  box.innerHTML = parts.join(' · ');
}

// Строка «сеть» под временем: адрес, маска, шлюз, DNS. DNS раньше стоял в строке
// времени и путался с ним — теперь рядом с остальной сетью. Без DNS имя
// NTP-сервера не определится — красным; камера ничего не отдала — строки нет
function fillNet(box, c) {
  const n = c?.net;
  const dns = c?.dns;
  box.classList.toggle('hidden', !n && !dns);
  if (!n && !dns) return;
  const parts = [
    n ? `<i class="mdi mdi-ip-network-outline"></i> ${n.mode === 'dhcp' ? 'DHCP' : 'статический'} ${escapeHtml(n.ip)}` : '<i class="mdi mdi-ip-network-outline"></i>',
    n?.mask ? `маска ${escapeHtml(n.mask)}` : null,
    n?.gateway && n.gateway !== '0.0.0.0' ? `шлюз ${escapeHtml(n.gateway)}` : null,
    dns ? `<span class="${dns.ok ? '' : 'net-cam-warn'}">DNS ${dns.ok ? escapeHtml(dns.servers.join(', ')) : 'не настроен'}</span>` : null,
  ].filter(Boolean);
  box.innerHTML = parts.join(' · ').replace('</i> · ', '</i> ');
}

// Потоки на плитке: «Основной 2560x1440 · H.264 · 25 к/с · 4096 кбит/с» — фиолетовым,
// выше кнопок. Оба потока одним шрифтом
function fillStreams(box, s) {
  box.classList.toggle('hidden', !s);
  if (!s) return;
  const line = (cls, name, v) => {
    const parts = [v.resolution, v.compression, v.fps && `${v.fps} к/с`, v.bitrate && `${v.bitrate} кбит/с`].filter(Boolean);
    return `<div class="${cls}"><b>${name}</b> ${escapeHtml(parts.join(' · '))}</div>`;
  };
  box.innerHTML = line('cs-line-main', 'Основной', s.main) + line('cs-line-sub', 'Доп.', s.sub);
}

function fillTile(t, cam, viaNvr) {
  const isChannel = Boolean(cam.parent);
  // Канал регистратора: «канал 5 · Двор (192.168.1.64)»; камера: адрес и модель
  t.el.querySelector('.net-cam-host').textContent = isChannel ? `канал ${cam.channel}` : cam.host;
  t.el.querySelector('.net-cam-model').textContent = isChannel
    ? [cam.channel_name, cam.channel_ip ? `(${cam.channel_ip})` : null].filter(Boolean).join(' ')
    : [cam.vendor_label || cam.brand?.toUpperCase(), cam.model].filter(Boolean).join(' ') || 'производитель не определён';
  t.el.classList.toggle('net-cam-channel', isChannel);
  fillClock(t.el.querySelector('.net-cam-clock'), cam.clock);
  fillNet(t.el.querySelector('.net-cam-net'), cam.clock);
  fillStreams(t.el.querySelector('.net-cam-streams'), cam.streams);
  // Камера по IP, которая заодно подключена к регистратору: «также канал 1
  // регистратора 192.168.1.50» — чтобы было видно связь, не смешивая группы
  const also = t.el.querySelector('.net-cam-also');
  also.textContent = viaNvr ? `также канал ${viaNvr.channel} регистратора ${viaNvr.nvr}` : '';
  also.classList.toggle('hidden', !viaNvr);

  const actions = t.el.querySelector('.net-cam-actions');
  actions.innerHTML = `
    ${cam.vendor ? '<button type="button" class="btn btn-secondary btn-small" data-act="live"><i class="mdi mdi-play"></i> Видео</button>' : ''}
    ${isChannel ? '' : `<a class="btn btn-secondary btn-small" href="http://${escapeHtml(cam.host)}/" target="_blank" rel="noopener">Открыть :80</a>`}
    ${cam.rtsp ? '<button type="button" class="btn btn-secondary btn-small" data-act="rtsp" title="Скопировать адрес RTSP основного потока">RTSP</button>' : ''}
    ${isChannel ? '' : '<button type="button" class="btn btn-secondary btn-small" data-act="ip" title="Скопировать IP-адрес камеры">IP</button>'}
    ${(cam.vendor === 'dahua' || cam.vendor === 'hikvision') && cam.kind === 'camera' && !isChannel ? '<button type="button" class="btn btn-secondary btn-small" data-act="settings" title="Настройки камеры"><i class="mdi mdi-cog"></i></button>' : ''}
`;
  actions.querySelector('[data-act=live]')?.addEventListener('click', () => openLive(cam));
  actions.querySelector('[data-act=rtsp]')?.addEventListener('click', () => copyToClipboard(cam.rtsp.main, 'Адрес RTSP скопирован'));
  actions.querySelector('[data-act=ip]')?.addEventListener('click', () => copyToClipboard(cam.host, `Адрес ${cam.host} скопирован`));
  actions.querySelector('[data-act=settings]')?.addEventListener('click', () => openCamSettings(cam));

  // Камера за каналом не в сети (по статусу регистратора) — кадра не будет,
  // и спрашивать регистратор каждые две секунды незачем
  if (isChannel && cam.online === false) {
    t.stopped = true;
    setTileMessage(t, 'Камера за этим каналом не в сети');
    return;
  }

  // Регистратор не отдаёт снимков (Dahua) — кадр не запрашиваем, видео по кнопке
  if (cam.no_snapshot) {
    t.stopped = true;
    setTileMessage(t, 'Регистратор не отдаёт снимки — нажмите «Видео»');
    return;
  }

  // Марку опознали, но просмотр её не умеем (домофон BAS-IP) — честно
  // так и пишем, а не предлагаем назначить чужого производителя
  if (!cam.vendor && cam.brand) {
    setTileMessage(t, `${cam.brand.toUpperCase()}: просмотр пока не поддерживается`);
    return;
  }
  // Производитель не определился — выбрать руками, иначе неоткуда взять
  // адреса снимка и потока
  if (!cam.vendor) {
    const sel = document.createElement('select');
    sel.className = 'net-cam-vendor';
    sel.innerHTML = '<option value="">производитель…</option>' +
      camVendors.map((v) => `<option value="${v}">${v === 'dahua' ? 'Dahua' : v === 'hikvision' ? 'Hikvision' : v}</option>`).join('');
    sel.addEventListener('change', async () => {
      if (!sel.value) return;
      await fetch(`api/cameras/${cam.id}/vendor`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vendor: sel.value }),
      });
      t.stopped = false;
      loadCameras();
    });
    actions.prepend(sel);
    setTileMessage(t, 'Выберите производителя');
  }
}

function setTileMessage(t, text) {
  const msg = t.el.querySelector('.net-cam-msg');
  if (!msg) return;
  msg.textContent = text || '';
  msg.classList.toggle('hidden', !text);
}

/**
 * Обновление кадра одной плитки. Кадр забирается fetch'ем, а не <img src>:
 * так видно, ЧТО пошло не так (неверный пароль, камера молчит), а не просто
 * пустая картинка. Следующий запрос — только после ответа на предыдущий:
 * медленная камера не копит очередь.
 *
 * Перед первым кадром устройства — паспорт (probe): камера это или
 * регистратор. Регистратор в ответ разворачивается в каналы, и кадры
 * дальше идут уже по каналам.
 */
async function refreshTile(id) {
  const t = tiles.get(id);
  // Наблюдатель видимости и перерисовка могут позвать одну плитку дважды,
  // пока первый запрос ещё в пути — второй не нужен
  if (t && t.busy) return;
  if (t) t.busy = true;
  try {
    await refreshTileOnce(id, t);
  } finally {
    if (t) t.busy = false;
  }
}

async function refreshTileOnce(id, t) {
  if (!t || t.stopped || t.kind === 'nvr' || activeArea !== 'cameras' || !t.visible) {
    if (t) t.timer = null;
    return;
  }
  const cam = camList.find((c) => c.id === id);
  if (!cam || !cam.vendor) return;
  try {
    if (!cam.parent && !cam.info_read) {
      // Паспорт читает probeAll (для всех устройств сразу после поиска);
      // плитка ждёт его, а при ошибке показывает её и больше не спрашивает
      if (probeErrors.has(id)) {
        setTileMessage(t, probeErrors.get(id));
        t.stopped = true;
        t.timer = null;
        return;
      }
      setTileMessage(t, 'Вход…');
    } else {
      const res = await fetch(`api/cameras/${id}/snapshot`, { cache: 'no-store' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setTileMessage(t, body.error?.message || `Ошибка ${res.status}`);
        // Неверный пароль — дальше не спрашиваем: сервер всё равно откажет,
        // а человеку надо исправить логин. Запустится снова после смены
        if (res.status === 401) {
          t.stopped = true;
          t.timer = null;
          return;
        }
      } else {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const img = t.el.querySelector('img');
        img.onload = () => {
          if (t.url) URL.revokeObjectURL(t.url);
          t.url = url;
        };
        img.src = url;
        setTileMessage(t, '');
      }
    }
  } catch {
    setTileMessage(t, 'Net Scanner не отвечает');
  }
  clearTimeout(t.timer);
  t.timer = setTimeout(() => refreshTile(id), SNAPSHOT_EVERY_MS);
}

function startSnapshots() {
  for (const [id, t] of tiles) {
    if (!t.timer && !t.stopped && t.visible) refreshTile(id);
  }
}

function stopSnapshots() {
  for (const t of tiles.values()) {
    clearTimeout(t.timer);
    t.timer = null;
  }
}

el('cam-vendor-all').addEventListener('change', async () => {
  const vendor = el('cam-vendor-all').value;
  if (!vendor) return;
  const res = await fetch('api/cameras/vendor', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ vendor }),
  });
  const body = await readJson(res);
  el('cam-vendor-all').value = '';
  showToast('success', `Производитель задан камерам: ${body.changed}`);
  for (const t of tiles.values()) t.stopped = false;
  loadCameras();
});

el('cam-add').addEventListener('click', async () => {
  const host = el('cam-add-host').value.trim();
  if (!host) return;
  el('cam-add').disabled = true;
  try {
    const res = await fetch('api/cameras', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host }),
    });
    const body = await readJson(res);
    if (!res.ok) throw new Error(body.error?.message || 'Не удалось добавить');
    el('cam-add-host').value = '';
    loadCameras();
  } catch (err) {
    showToast('error', err.message);
  } finally {
    el('cam-add').disabled = false;
  }
});

el('cam-add-host').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el('cam-add').click();
});

// ---------- Настройки камеры (шестерёнка) ----------
//
// Вкладки: «Время» (часы, пояс, сервер NTP — с кнопками записи), «Поток»
// (разрешение, кодек, кадры, битрейт основного и дополнительного) и «Все
// настройки» (только чтение). Dahua и Hikvision. Всё пишется только по кнопке.

// Сервер NTP, который прописываем камерам (слово пользователя)
const DEFAULT_NTP = '0.ru.pool.ntp.org';
// Период обновления NTP, минут (слово пользователя: 700) — должен совпадать с NTP_PERIOD_DEFAULT в cameras.js.
// Выбранное в поле значение запоминается в браузере

function savedNtpPeriod() {
  try {
    const n = Number(localStorage.getItem('ntpPeriod'));
    return Number.isInteger(n) && n >= 1 && n <= 10080 ? n : DEFAULT_NTP_PERIOD;
  } catch {
    return DEFAULT_NTP_PERIOD;
  }
}

function rememberNtpPeriod(n) {
  try {
    localStorage.setItem('ntpPeriod', String(n));
  } catch {
    // без запоминания работает как раньше
  }
}

/** Прочитать период из поля; null — число некорректно (сообщение уже показано). */
function readNtpPeriod(input) {
  const n = Number(input.value);
  if (!Number.isInteger(n) || n < 1 || n > 10080) {
    showToast('error', 'Период обновления NTP — целое число минут от 1 до 10080');
    input.focus();
    return null;
  }
  rememberNtpPeriod(n);
  return n;
}

let setCam = null;
let setData = null;
let setTab = 'time';
let setChanged = false;
let savedStream = null; // поток, который только что сохранили: на его кнопке «✓ Сохранено»

// Статус обмена в строке вкладок: «Обмен с камерой…» → зелёное «✓ Камера приняла» (гаснет через 6 с)
// или красная ошибка. Пока идёт обмен, кнопки и поля окна заблокированы — второй «Применить» не уйдёт
let setStatusTimer = null;

function setStatus(text, kind = '') {
  clearTimeout(setStatusTimer);
  const box = el('set-status');
  box.textContent = text;
  box.className = `cs-status${kind ? ' ' + kind : ''}`;
  if (kind === 'ok') setStatusTimer = setTimeout(() => setStatus(''), 6000);
}

async function setRequest(method, path, body) {
  setStatus('⏳ Обмен с камерой…', 'busy');
  el('set-body').classList.add('cs-busy');
  try {
    const res = await fetch(`api/cameras/${setCam.id}/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await readJson(res);
    if (!res.ok) throw new Error(json.error?.message || 'Камера не ответила');
    setData = json;
    if (method === 'POST') {
      setChanged = true;
      setStatus(`✓ Сохранено в камере (${new Date().toLocaleTimeString('ru-RU')}) — значения ниже считаны с камеры заново`, 'ok');
    } else {
      setStatus('');
    }
    return true;
  } catch (err) {
    setStatus(`✗ ${err.message}`, 'err');
    return false;
  } finally {
    el('set-body').classList.remove('cs-busy');
  }
}

async function openCamSettings(cam) {
  setCam = cam;
  setData = null;
  savedStream = null;
  setStatus('');
  el('set-title').textContent = `${cam.host} · ${[cam.vendor_label, cam.model].filter(Boolean).join(' ')}`;
  el('set-body').innerHTML = '';
  el('cam-settings').classList.remove('hidden');
  if (await setRequest('GET', 'settings')) renderCamSettings();
}

function renderCamSettings() {
  for (const b of document.querySelectorAll('#set-tabs .tool-btn')) b.classList.toggle('tool-active', b.dataset.tab === setTab);
  const body = el('set-body');
  if (!setData) return;
  if (setTab === 'time') renderSetTime(body);
  else if (setTab === 'stream') renderSetStream(body);
  else if (setTab === 'network') renderSetNetwork(body);
  else renderSetAll(body);
}

function renderSetTime(body) {
  const c = setData.clock;
  if (!c) {
    body.innerHTML = '<div class="cs-card">Камера не отдала время.</div>';
    return;
  }
  const diff = c.diff_sec;
  const diffText = Math.abs(diff) < 120 ? 'нет' : Math.abs(diff) >= 3600 ? `${(diff / 3600).toFixed(1)} ч` : `${Math.round(diff / 60)} мин`;
  const tzBad = c.tz_offset_min !== null && c.tz_offset_min !== c.pc_offset_min;
  const warn = (text, bad) => (bad ? `<span class="net-cam-warn">${escapeHtml(text)}</span>` : `<span>${escapeHtml(text)}</span>`);
  const tz = [c.tz_offset_min !== null ? fmtOffset(c.tz_offset_min) : '', c.tz_desc].filter(Boolean).join(' ');
  body.innerHTML = `
    <div class="cs-card">
      <div class="cs-card-title">Время</div>
      <div class="cs-kv">
        <span>Камера</span><span>${escapeHtml(c.time)}</span>
        <span>Компьютер</span><span>${new Date().toLocaleString('sv-SE')}</span>
        <span>Расхождение</span>${warn(diffText, diffText !== 'нет')}
        <span>Пояс камеры</span>${warn(tz, tzBad)}
        <span>Пояс компьютера</span><span>${fmtOffset(c.pc_offset_min)}</span>
        <span>NTP</span>${warn(c.ntp ? 'включён' : 'выключен', !c.ntp)}
        <span>Сервер NTP</span>${warn(c.ntp_address || '—', c.ntp_address !== DEFAULT_NTP)}
        <span>Период обновления</span>${warn(c.ntp_period ? `${c.ntp_period} мин` : '—', c.ntp_period !== savedNtpPeriod())}
        ${c.dns ? `<span>DNS</span>${warn(c.dns.ok ? `настроен: ${c.dns.servers.join(', ')}` : 'не настроен', !c.dns.ok)}` : '<span>DNS</span><span>камера не сообщила</span>'}
      </div>
      ${c.dns && !c.dns.ok ? '<p class="cs-hint net-cam-warn">Без DNS камера не найдёт сервер NTP по имени, и время будет уходить. Пропишите DNS камеры на вкладке «Сеть» (кнопка «Прописать DNS: Google и роутер») или укажите NTP по IP-адресу.</p>' : ''}
    </div>
    <div class="cs-card">
      <div class="cs-card-title">Настроить</div>
      <div class="cs-actions">
        <input type="text" id="set-ntp" value="${escapeHtml(DEFAULT_NTP)}" spellcheck="false" title="Сервер NTP" />
        <input type="number" id="set-ntp-period" class="cs-period" min="1" max="10080" value="${savedNtpPeriod()}" title="Период обновления NTP, минут" /> <span class="cs-unit">мин</span>
        <button type="button" class="btn btn-secondary btn-small" id="set-ntp-apply">Прописать NTP и пояс компьютера</button>
        <button type="button" class="btn btn-secondary btn-small" id="set-time-now">Время с компьютера</button>
      </div>
      <p class="cs-hint">NTP работает, только если у камеры есть выход в интернет. Нет — «Время с компьютера» (разово).${setCam && setCam.vendor === 'hikvision' ? ' У Hikvision «Время с компьютера» переводит камеру на ручное время — NTP выключается, вернуть его можно кнопкой «Прописать NTP».' : ''}</p>
    </div>`;
  el('set-ntp-apply').addEventListener('click', async () => {
    const ntp = el('set-ntp').value.trim();
    const period = readNtpPeriod(el('set-ntp-period'));
    if (period === null) return;
    if (await setRequest('POST', 'time', { ntp_address: ntp, tz_offset_min: c.pc_offset_min, ntp_period: period })) renderCamSettings();
  });
  el('set-time-now').addEventListener('click', async () => {
    if (await setRequest('POST', 'time', { sync_now: true })) renderCamSettings();
  });
}

// Поток: одна строка на поток, колонки общие, шрифт у обоих одинаковый.
// Кнопка «Применить» одна — пишет в камеру оба потока подряд (раньше у каждого
// была своя, и применять приходилось дважды)
function renderSetStream(body) {
  const opts = (list, cur) => list.map((x) => `<option${x === cur ? ' selected' : ''}>${escapeHtml(x)}</option>`).join('');
  const row = (k, name) => {
    const s = setData.streams[k];
    const [lo, hi] = s.caps.bitrate_range;
    return `
      <div class="cs-row" data-stream="${k}">
        <span class="cs-name">${name}</span>
        <select data-f="resolution">${opts(s.caps.resolutions, s.resolution)}</select>
        <select data-f="compression">${opts(s.caps.compressions, s.compression)}</select>
        <input type="number" data-f="fps" min="1" max="${s.caps.fps_max ?? 25}" value="${s.fps ?? ''}" title="Кадров в секунду, до ${s.caps.fps_max ?? '?'}" />
        <input type="number" data-f="bitrate" min="${lo}" max="${hi}" value="${s.bitrate ?? ''}" title="Битрейт, кбит/с: ${lo}–${hi}" />
      </div>`;
  };
  body.innerHTML = `
    <div class="cs-card">
      <div class="cs-streams">
        <span class="cs-h"></span><span class="cs-h">Разрешение</span><span class="cs-h">Кодек</span><span class="cs-h">Кадры/с</span><span class="cs-h">Битрейт, кбит/с</span>
        ${row('main', 'Основной')}
        ${row('sub', 'Дополнительный')}
      </div>
      <div class="cs-stream-apply">
        <button type="button" class="btn btn-small ${savedStream ? 'cs-saved' : 'btn-secondary'}" id="set-stream-apply">${savedStream ? '✓ Сохранено' : 'Применить'}</button>
      </div>
    </div>`;
  const btn = el('set-stream-apply');
  btn.addEventListener('click', async () => {
    savedStream = null;
    // Основной, затем дополнительный; не принял основной — дополнительный не трогаем
    for (const rowEl of body.querySelectorAll('[data-stream]')) {
      const v = (f) => rowEl.querySelector(`[data-f=${f}]`).value;
      const payload = { stream: rowEl.dataset.stream, resolution: v('resolution'), compression: v('compression'), fps: Number(v('fps')), bitrate: Number(v('bitrate')) };
      if (!(await setRequest('POST', 'stream', payload))) return;
    }
    savedStream = 'both';
    renderCamSettings();
  });
  // Поправили поле после сохранения — кнопка снова «Применить»
  body.querySelector('.cs-streams').addEventListener('input', () => {
    btn.className = 'btn btn-small btn-primary';
    btn.textContent = 'Применить';
    setStatus('● Есть несохранённые изменения — нажмите «Применить»', 'warn');
  });
}

// ---------- Вкладка «Сеть» ----------

const NET_MODE = { static: 'статический адрес', dhcp: 'DHCP (адрес выдаёт роутер)' };

function renderSetNetwork(body) {
  const n = setData.network;
  if (!n) {
    body.innerHTML = '<div class="cs-card">Камера не сообщила сетевые настройки. Полный список — на вкладке «Все настройки».</div>';
    return;
  }
  const dns = (n.dns || []).filter((x) => x && x !== '0.0.0.0');
  const kv = (name, value) => (value ? `<span>${name}</span><span>${escapeHtml(value)}</span>` : '');
  body.innerHTML = `
    <div class="cs-card">
      <div class="cs-card-title">Сеть</div>
      <div class="cs-kv">
        ${kv('Адрес', NET_MODE[n.mode] || n.mode)}
        ${kv('IP-адрес', n.ip)}
        ${kv('Маска', n.mask)}
        ${kv('Шлюз (роутер)', n.gateway)}
        <span>DNS</span>${dns.length ? `<span>${escapeHtml(dns.join(', '))}</span>` : '<span class="net-cam-warn">не настроен</span>'}
        ${kv('MAC', n.mac)}
        ${kv('Связь', n.link)}
        ${kv('MTU', n.mtu && String(n.mtu))}
        ${n.ports && n.ports.length ? `<span>Порты</span><span>${escapeHtml(n.ports.map((p) => `${p.name} ${p.port}`).join(' · '))}</span>` : ''}
      </div>
    </div>
    <div class="cs-card">
      <div class="cs-card-title">Настроить</div>
      ${n.editable && n.mode === 'static' ? `
      <div class="cs-net-form">
        <label>IP-адрес<input type="text" id="net-ip" value="${escapeHtml(n.ip || '')}" spellcheck="false" /></label>
        <label>Маска<input type="text" id="net-mask" value="${escapeHtml(n.mask || '')}" spellcheck="false" /></label>
        <label>Шлюз (роутер)<input type="text" id="net-gw" value="${escapeHtml(n.gateway || '')}" spellcheck="false" /></label>
        <label>Основной DNS<input type="text" id="net-dns1" value="${escapeHtml((n.dns || [])[0] && n.dns[0] !== '0.0.0.0' ? n.dns[0] : '')}" spellcheck="false" placeholder="8.8.8.8" /></label>
        <label>Запасной DNS<input type="text" id="net-dns2" value="${escapeHtml((n.dns || [])[1] && n.dns[1] !== '0.0.0.0' ? n.dns[1] : '')}" spellcheck="false" placeholder="адрес роутера" /></label>
      </div>
      <div class="cs-actions">
        <button type="button" class="btn btn-secondary btn-small" id="net-apply">Применить сетевые настройки</button>
        <button type="button" class="btn btn-secondary btn-small" id="set-dns" title="Основной DNS 8.8.8.8, запасной — роутер (шлюз камеры)">Прописать DNS: Google и роутер</button>
      </div>
      <p class="cs-hint">Если сменить IP-адрес, камера перезапустит сеть и пропадёт по старому адресу — программа переключится на новый сама. Шлюз должен быть в той же подсети, что и камера.</p>` : n.editable ? `
      <p class="cs-hint">Камера получает адрес по DHCP: IP, маску и шлюз выдаёт роутер. Менять здесь нельзя: чтобы задать адрес вручную, камеру сначала переводят на статический адрес в её веб-интерфейсе.</p>` : `
      <div class="cs-actions">
        <button type="button" class="btn btn-secondary btn-small" id="set-dns" title="Основной DNS 8.8.8.8, запасной — роутер (шлюз камеры)">Прописать DNS: Google и роутер</button>
      </div>
      <p class="cs-hint">Менять IP, маску и шлюз из программы пока можно только у Hikvision.</p>`}
    </div>`;
  el('set-dns')?.addEventListener('click', async () => {
    if (await setRequest('POST', 'dns')) renderCamSettings();
  });
  el('net-apply')?.addEventListener('click', async () => {
    const payload = { ip: el('net-ip').value.trim(), mask: el('net-mask').value.trim(), gateway: el('net-gw').value.trim(), dns1: el('net-dns1').value.trim(), dns2: el('net-dns2').value.trim() };
    const addrChanged = payload.ip !== n.ip || payload.mask !== n.mask || payload.gateway !== n.gateway;
    if (addrChanged) {
      const text = payload.ip !== n.ip
        ? `Сменить IP камеры с ${n.ip} на ${payload.ip}? Камера перезапустит сеть и пропадёт по старому адресу.`
        : 'Сменить маску или шлюз камеры? Неверное значение может отрезать её от сети.';
      if (!window.confirm(text)) return;
    }
    if (await setRequest('POST', 'network', payload)) {
      if (setData.camera) setCam = { ...setCam, host: setData.camera.host };
      el('set-title').textContent = `${setCam.host} · ${[setCam.vendor_label, setCam.model].filter(Boolean).join(' ')}`;
      renderCamSettings();
    }
  });
}

function renderSetAll(body) {
  body.innerHTML = setData.sections.map((s, i) => `
    <div class="cs-card cs-all">
      <details${i < 1 ? ' open' : ''}>
        <summary>${escapeHtml(s.title)}</summary>
        <pre>${escapeHtml(s.lines.map((l) => `${l.k} = ${l.v}`).join('\n'))}</pre>
      </details>
    </div>`).join('');
}

function closeCamSettings() {
  setCam = null;
  el('cam-settings').classList.add('hidden');
  // Поток или время поменяли — строки на плитках обновляем по закрытии окна
  if (setChanged) {
    setChanged = false;
    loadCameras();
  }
}

for (const b of document.querySelectorAll('#set-tabs .tool-btn')) {
  b.addEventListener('click', () => {
    setTab = b.dataset.tab;
    renderCamSettings();
  });
}
el('set-close').addEventListener('click', closeCamSettings);
el('cam-settings').addEventListener('click', (e) => {
  if (e.target === el('cam-settings')) closeCamSettings();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && setCam) closeCamSettings();
});

// ---------- Живое видео (go2rtc) ----------
//
// Плеер — веб-компонент <video-stream> самого go2rtc, отдаётся им же через
// /go2rtc/: интернет не нужен. Режим MSE — видео по WebSocket через тот же
// адрес, что и страница; WebRTC у нашего go2rtc выключен.

let liveCam = null;
let playerLoaded = null;

function loadPlayer() {
  if (!playerLoaded) playerLoaded = import('/go2rtc/video-stream.js');
  return playerLoaded;
}

async function openLive(cam, stream = 'main') {
  liveCam = cam;
  el('live-title').textContent = cam.parent
    ? `${cam.host} · ${cam.parent_model || 'регистратор'} · канал ${cam.channel}${cam.channel_name ? ' · ' + cam.channel_name : ''}`
    : `${cam.host} · ${[cam.vendor_label, cam.model].filter(Boolean).join(' ')}`;
  for (const b of document.querySelectorAll('.net-live-streams .tool-btn')) {
    b.classList.toggle('tool-active', b.dataset.stream === stream);
  }
  el('live').classList.remove('hidden');
  const box = el('live-video');
  box.innerHTML = '';
  el('live-status').textContent = 'Запуск…';
  try {
    const res = await fetch(`api/cameras/${cam.id}/live`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stream }),
    });
    const body = await readJson(res);
    if (!res.ok) throw new Error(body.error?.message || 'Видео не запустилось');
    // Плеер грузится только после ответа: go2rtc запускается по первому
    // просмотру, до этого /go2rtc/ пуст
    playerLoaded = null;
    await loadPlayer();
    if (liveCam !== cam) return;
    const player = document.createElement('video-stream');
    player.mode = 'mse';
    player.background = true;
    player.src = new URL(`/go2rtc/api/ws?src=${encodeURIComponent(body.src)}`, location.href).toString();
    box.appendChild(player);
    el('live-status').textContent = '';
  } catch (err) {
    el('live-status').textContent = err.message;
  }
}

function closeLive() {
  liveCam = null;
  // Убираем плеер — он закрывает WebSocket, и go2rtc отпускает камеру
  el('live-video').innerHTML = '';
  el('live').classList.add('hidden');
}

for (const b of document.querySelectorAll('.net-live-streams .tool-btn')) {
  b.addEventListener('click', () => liveCam && openLive(liveCam, b.dataset.stream));
}
el('live-close').addEventListener('click', closeLive);
el('live').addEventListener('click', (e) => {
  if (e.target === el('live')) closeLive();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && liveCam) closeLive();
});

// ---------- Инициализация ----------

// ---------- Справочник → UniFi: ссылки на прошивки ----------

let updItems = [];
let updLoaded = false;
let updTimer = null;

function updState(text, kind = '') {
  const s = el('upd-state');
  s.textContent = text;
  s.className = `net-upd-state${kind ? ' ' + kind : ''}`;
}

async function loadUpdates() {
  if (updLoaded) return;
  try {
    updItems = (await readJson(await fetch('api/updates'))).items || [];
    updLoaded = true;
    renderUpdates();
  } catch {
    updState('Не удалось получить список ссылок', 'err');
  }
}

// Правки пишутся сами, с небольшой задержкой: за один щелчок меняется несколько полей
function saveUpdates() {
  updState('● сохраняю…');
  clearTimeout(updTimer);
  updTimer = setTimeout(async () => {
    try {
      const res = await fetch('api/updates', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: updItems }),
      });
      const body = await readJson(res);
      if (!res.ok) throw new Error(body.error?.message || 'Не сохранилось');
      updState('✓ Сохранено', 'ok');
    } catch (err) {
      updState(`✗ ${err.message}`, 'err');
    }
  }, 500);
}

// Группы списка и их цвета: название строки и полоса слева красятся цветом группы,
// иначе всё сливалось в один серый столбец
const UPD_GROUPS = [
  { id: 'ap', title: 'Точки доступа', color: '#4dc4ff' },
  { id: 'router', title: 'Маршрутизаторы', color: '#f0a030' },
  { id: 'os', title: 'UniFi OS · контроллеры', color: '#a672f0' },
  { id: 'switch', title: 'Коммутаторы', color: '#3fb950' },
  { id: 'other', title: 'Прочее', color: '#9aa1ac' },
];

function renderUpdates(focusItem = null) {
  const box = el('upd-list');
  box.innerHTML = '';
  let focusEl = null;
  for (const g of UPD_GROUPS) {
    const items = updItems.filter((it) => (UPD_GROUPS.some((x) => x.id === it.group) ? it.group : 'other') === g.id);
    // «Прочее» показываем, только когда в нём что-то есть
    if (g.id === 'other' && !items.length) continue;
    const section = document.createElement('div');
    section.className = 'net-upd-group';
    section.style.setProperty('--g', g.color);
    section.innerHTML = `
      <div class="upd-group-head">
        <span class="upd-group-title">${escapeHtml(g.title)}</span>
        <span class="upd-group-count">${items.length}</span>
        <button type="button" class="btn btn-secondary btn-small upd-group-add">+ Добавить</button>
      </div>`;
    section.querySelector('.upd-group-add').addEventListener('click', () => {
      const it = { id: '', name: '', page: '', url: '', group: g.id };
      updItems.push(it);
      renderUpdates(it);
      saveUpdates();
    });
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'net-upd-row';
      row.innerHTML = `
        <div class="upd-line">
          <input type="text" class="upd-name" placeholder="Название, например U7 Pro" value="${escapeHtml(it.name)}" spellcheck="false" />
          <select class="upd-group" title="Группа">${UPD_GROUPS.map((x) => `<option value="${x.id}"${x.id === g.id ? ' selected' : ''}>${escapeHtml(x.title)}</option>`).join('')}</select>
        </div>
        <div class="upd-line">
          <input type="text" class="upd-url" placeholder="http://… ссылка на файл прошивки" value="${escapeHtml(it.url)}" spellcheck="false" />
          <button type="button" class="btn btn-secondary btn-small upd-copy" title="Скопировать ссылку на файл"><i class="mdi mdi-content-copy"></i> Скопировать</button>
        </div>
        <div class="upd-line">
          <input type="text" class="upd-page" placeholder="страница на сайте производителя (необязательно)" value="${escapeHtml(it.page)}" spellcheck="false" />
          <a class="btn btn-secondary btn-small upd-open" target="_blank" rel="noopener">→ Открыть</a>
          <button type="button" class="btn btn-danger btn-small upd-del">Удалить</button>
        </div>
        <div class="upd-line upd-cmds" hidden>
          <span class="upd-cmds-label">По SSH (root@адрес):</span>
          <button type="button" class="btn btn-secondary btn-small upd-cmd-dl" title="Скачать файл на устройство, в /srv (там место, в /tmp всего 1 ГБ)"><i class="mdi mdi-content-copy"></i> 1. Скачать на устройство</button>
          <button type="button" class="btn btn-secondary btn-small upd-cmd-fw" title="Запустить обновление — устройство перезагрузится само"><i class="mdi mdi-content-copy"></i> 2. Установить</button>
        </div>`;
      const nameEl = row.querySelector('.upd-name');
      const urlEl = row.querySelector('.upd-url');
      const pageEl = row.querySelector('.upd-page');
      const openEl = row.querySelector('.upd-open');
      const refresh = () => {
        const href = /^https?:\/\/\S+$/i.test(pageEl.value.trim()) ? pageEl.value.trim() : '';
        if (href) openEl.href = href;
        else openEl.removeAttribute('href');
        openEl.classList.toggle('lk-off', !href);
      };
      // Команды для Cloud Key (группа «UniFi OS», файл .bin): имя файла берём из ссылки. Качаем в /srv — в /tmp всего 1 ГБ,
      // а прошивка ~860 МБ. Для .deb (Network Application) и других групп команды другие — не показываем, чтобы не выдумывать.
      const cmdsEl = row.querySelector('.upd-cmds');
      const fwFile = () => ((it.group === 'os' && /^https?:\/\/\S+\/([^\/?#\s]+\.bin)$/i.exec(it.url.trim())) || [])[1] || '';
      const refreshCmds = () => { cmdsEl.hidden = !fwFile(); };
      refreshCmds();
      row.querySelector('.upd-cmd-dl').addEventListener('click', () => copyToClipboard(`curl -o /srv/${fwFile()} ${it.url.trim()}`, 'Команда скачивания скопирована'));
      row.querySelector('.upd-cmd-fw').addEventListener('click', () => copyToClipboard(`ubnt-systool fwupdate /srv/${fwFile()}`, 'Команда установки скопирована'));
      refresh();
      nameEl.addEventListener('input', () => { it.name = nameEl.value; saveUpdates(); });
      urlEl.addEventListener('input', () => { it.url = urlEl.value; refreshCmds(); saveUpdates(); });
      pageEl.addEventListener('input', () => { it.page = pageEl.value; refresh(); saveUpdates(); });
      row.querySelector('.upd-group').addEventListener('change', (e) => {
        it.group = e.target.value;
        renderUpdates(it);
        saveUpdates();
      });
      row.querySelector('.upd-copy').addEventListener('click', () => {
        if (!urlEl.value.trim()) return showToast('error', 'Ссылка на файл не заполнена');
        copyToClipboard(urlEl.value.trim(), 'Ссылка скопирована');
      });
      row.querySelector('.upd-del').addEventListener('click', () => {
        if (!window.confirm(`Удалить ссылку «${it.name || 'без названия'}»?`)) return;
        updItems = updItems.filter((x) => x !== it);
        renderUpdates();
        saveUpdates();
      });
      if (it === focusItem) focusEl = nameEl;
      section.appendChild(row);
    }
    box.appendChild(section);
  }
  if (focusEl) focusEl.focus();
}

// ---------- Справочник → Пути: где лежат данные (справка) ----------

// Папка данных установленной программы: имя «Net Scanner» задано в desktop/main.js (app.setName)
const DATA_PATHS = [
  { tone: 'blue', icon: 'microsoft-windows', label: 'Windows (программа .exe)', path: '%APPDATA%\\Net Scanner\\data', note: 'обычно C:\\Users\\<имя>\\AppData\\Roaming\\Net Scanner\\data' },
  { tone: 'violet', icon: 'apple', label: 'macOS (программа .app)', path: '~/Library/Application Support/Net Scanner/data', note: 'в Finder: Перейти → Перейти к папке…, вставить путь' },
  { tone: 'teal', icon: 'web', label: 'Веб-версия (запуск из папки проекта)', path: 'data/ рядом с программой', note: 'папка data в каталоге проекта' },
];

function pathRow({ label, path, note, tone = 'orange', icon = 'folder-outline' }) {
  const row = document.createElement('div');
  row.className = `net-path-row pth-tone-${tone}`;
  row.innerHTML = `
    <span class="net-path-label"><i class="mdi mdi-${icon}"></i> ${escapeHtml(label)}</span>
    <code class="net-path-code">${escapeHtml(path)}</code>
    <button type="button" class="btn btn-secondary btn-small"><i class="mdi mdi-content-copy"></i> Скопировать</button>
    ${note ? `<span class="net-path-note">${escapeHtml(note)}</span>` : ''}`;
  row.querySelector('button').addEventListener('click', () => copyToClipboard(path, 'Путь скопирован'));
  return row;
}

// ---------- Архив данных: загрузка (замена целиком) ----------
el('backup-file').addEventListener('change', async () => {
  const input = el('backup-file');
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const state = el('backup-state');
  if (!window.confirm(`Данные программы будут ЗАМЕНЕНЫ целиком содержимым архива «${file.name}».

Текущие данные сохранятся в папку _backups (последние 5). Продолжить?`)) return;
  state.textContent = 'Загружаю…';
  try {
    const res = await fetch('api/backup/restore', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file });
    const data = await res.json();
    if (!res.ok) throw new Error((data.error && data.error.message) || 'Не удалось загрузить архив');
    state.textContent = `✓ Загружено файлов: ${data.files}${data.safety ? `. Прежние данные: _backups/${data.safety}` : ''}. Страница перезагрузится…`;
    setTimeout(() => location.reload(), 2500);
  } catch (err) {
    state.textContent = '✗ ' + err.message;
  }
});

// Цвет полосы у строки файла в «Что лежит в папке данных»
const PTH_FILE_TONE = { 'customers.json': 'orange', 'settings.json': 'blue', 'updates.json': 'green', 'vpn.json': 'violet', scans: 'teal', keenetic: 'orange', proxmox: 'green', 'go2rtc.yaml': 'blue' };

let pathsLoaded = false;
async function loadPaths() {
  const ref = el('path-ref');
  if (!ref.childElementCount) for (const p of DATA_PATHS) ref.appendChild(pathRow(p));
  try {
    const data = await readJson(await fetch('api/paths'));
    const system = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[data.platform] || data.platform;
    el('path-now').innerHTML = '';
    el('path-now').appendChild(pathRow({ label: `Сейчас (${system})`, path: data.data_dir, note: '', tone: 'orange', icon: 'folder-open-outline' }));
    el('path-files').innerHTML = '';
    for (const it of data.items) {
      const row = document.createElement('div');
      row.className = `net-set-row pth-file pth-file-${PTH_FILE_TONE[it.name] || 'orange'}${it.name.endsWith('.json') ? ' pth-json' : ''}`;
      row.innerHTML = `
        <span class="net-set-name">${escapeHtml(it.name)}</span>
        <span class="net-set-ports ${it.exists ? 'pth-yes' : 'pth-no'}">${it.exists ? '✓ есть' : '— нет'}</span>
        <span class="net-set-how">${escapeHtml(it.about)}</span>`;
      el('path-files').appendChild(row);
    }
    pathsLoaded = true;
  } catch {
    el('path-now').textContent = 'Не удалось получить путь';
  }
}

// ---------- Справочник → VPN: серверы с копированием значений ----------

let vpnItems = [];
const vpnEditing = new Set(); // id карточек, открытых карандашом
let vpnTimer = null;

function vpnState(text, cls = '') {
  const s = el('vpn-state');
  s.textContent = text;
  s.className = `net-upd-state ${cls}`;
}

// Правки пишутся сами, с небольшой задержкой (как в «Обновлении»)
// Поля, вписанные прямо в карточке (IP1, IP2, примечание): у каждого своя отметка
// «сохраняю… → ✓ сохранено» — общая надпись вверху вкладки с поля не видна
const vpnPending = new Set();
function markVpnRows(state, text) {
  for (const row of vpnPending) {
    row.dataset.save = state;
    const m = row.querySelector('.net-vpn-mark');
    if (m) m.textContent = text;
  }
}

function saveVpn() {
  vpnState('● сохраняю…');
  markVpnRows('busy', 'сохраняю…');
  clearTimeout(vpnTimer);
  vpnTimer = setTimeout(async () => {
    try {
      const res = await fetch('api/vpn', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: vpnItems }),
      });
      const body = await readJson(res);
      if (!res.ok) throw new Error(body.error?.message || 'Не сохранилось');
      vpnState('✓ Сохранено', 'ok');
      markVpnRows('ok', '✓ сохранено');
      vpnPending.clear();
    } catch (err) {
      vpnState(`✗ ${err.message}`, 'err');
      // Оставляем в списке: следующая буква попробует сохранить ещё раз
      markVpnRows('err', '✗ не сохранилось');
    }
  }, 500);
}

async function loadVpn() {
  try {
    vpnItems = (await readJson(await fetch('api/vpn'))).items || [];
    renderVpn();
  } catch (err) {
    el('vpn-list').textContent = `Не удалось получить список: ${err.message}`;
  }
}

function vpnInput(value, placeholder, onInput, cls = '') {
  const i = document.createElement('input');
  i.type = 'text';
  i.value = value;
  i.placeholder = placeholder;
  i.spellcheck = false;
  i.autocomplete = 'off';
  if (cls) i.className = cls;
  i.addEventListener('input', () => onInput(i.value));
  return i;
}

function renderVpn() {
  const box = el('vpn-list');
  box.innerHTML = '';
  if (!vpnItems.length) {
    box.innerHTML = '<div class="scan-status">Серверов нет — добавьте кнопкой ниже.</div>';
  }
  for (const s of vpnItems) {
    const editing = vpnEditing.has(s.id);
    const card = document.createElement('div');
    card.className = 'net-vpn-card';
    const head = document.createElement('div');
    head.className = 'net-vpn-head';
    if (editing) {
      head.appendChild(vpnInput(s.name, 'Название', (v) => { s.name = v; saveVpn(); }, 'net-vpn-name'));
      head.appendChild(vpnInput(s.place, 'Место, адрес', (v) => { s.place = v; saveVpn(); }));
      head.appendChild(vpnInput(s.date, 'Дата', (v) => { s.date = v; saveVpn(); }, 'net-vpn-date'));
    } else {
      const meta = [s.place, s.date].filter(Boolean).map(escapeHtml).join(' · ');
      // Значок по смыслу карточки: домашний шлюз — домик, внешний хостинг — облако, остальное — сервер.
      // Кнопка «Открыть» из заголовка перенесена в строку «Адрес панели», рядом с «Скопировать»
      const kind = `${s.name || ''} ${s.place || ''}`;
      const icon = /дом|home/i.test(kind) ? 'home-outline' : /cloud|облак|timeweb|vps|хостинг|\d+\.\d+\.\d+\.\d+/i.test(kind) ? 'cloud-outline' : 'server-network-outline';
      head.innerHTML = `<i class="mdi mdi-${icon} net-vpn-icon"></i><b>${escapeHtml(s.name || 'Без названия')}</b>${meta ? `<span class="net-vpn-meta">${meta}</span>` : ''}`;
    }
    const pencil = document.createElement('button');
    pencil.type = 'button';
    pencil.className = 'btn btn-secondary btn-small net-vpn-pencil';
    pencil.title = editing ? 'Закончить правку' : 'Править';
    pencil.innerHTML = editing ? '<i class="mdi mdi-check"></i> Готово' : '<i class="mdi mdi-pencil"></i>';
    pencil.addEventListener('click', () => {
      if (editing) vpnEditing.delete(s.id);
      else vpnEditing.add(s.id);
      renderVpn();
    });
    head.appendChild(pencil);
    card.appendChild(head);

    if (editing) {
      card.appendChild(vpnInput(s.note, 'Примечание', (v) => { s.note = v; saveVpn(); }, 'net-vpn-noteinput'));
      card.appendChild(vpnInput(s.url, 'Адрес панели (https://…)', (v) => { s.url = v; saveVpn(); }, 'net-vpn-noteinput'));
    } else {
      // «Примечание» — всегда строкой между названием и адресом панели.
      // Вписывается прямо здесь, без карандаша; сохранение видно справа у поля
      const n = document.createElement('div');
      n.className = 'net-path-row net-vpn-row net-vpn-noterow';
      n.innerHTML = '<span class="net-path-label">Примечание</span>';
      const mark = document.createElement('span');
      mark.className = 'net-vpn-mark';
      n.append(vpnInput(s.note || '', 'вписать примечание', (v) => { s.note = v; vpnPending.add(n); saveVpn(); }, 'net-vpn-note net-vpn-noteedit'), mark);
      card.appendChild(n);
    }

    // Просмотр: строка значения с копированием; compact — доля строки (несколько полей рядом).
    // Пустое поле (IP1/IP2 ещё не вписаны) — прочерк без кнопки: копировать нечего
    // IP1 и IP2 — поле ввода прямо в просмотре, без карандаша: адреса вписывают по
    // ходу работы; пишется само (saveVpn через 0,5 с), копирование — та же кнопка
    const inputRow = (f) => {
      const row = document.createElement('div');
      row.className = 'net-path-row net-vpn-row net-vpn-half';
      row.innerHTML = `<span class="net-path-label">${escapeHtml(f.label)}</span>`;
      const inp = vpnInput(f.value, 'вписать адрес', (v) => { f.value = v; vpnPending.add(row); saveVpn(); }, 'net-vpn-ip');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary btn-small';
      btn.title = 'Скопировать';
      btn.innerHTML = '<i class="mdi mdi-content-copy"></i>';
      btn.addEventListener('click', () => {
        if (String(f.value || '').trim()) copyToClipboard(f.value, `${f.label} скопирован`);
      });
      const mark = document.createElement('span');
      mark.className = 'net-vpn-mark';
      row.append(inp, btn, mark);
      return row;
    };
    const viewRow = (f, compact) => {
      if (f.label === 'IP1' || f.label === 'IP2') return inputRow(f);
      const row = document.createElement('div');
      row.className = `net-path-row net-vpn-row${compact ? ' net-vpn-half' : ''}`;
      // Логин и пароль — своим цветом, чтобы не сливались с остальными значениями
      if (f.label === 'Логин') row.classList.add('net-vpn-login');
      if (f.label === 'Пароль') row.classList.add('net-vpn-pass');
      const empty = !String(f.value || '').trim();
      // У адреса панели рядом с «Скопировать» — значок «Открыть» (раньше кнопка была в заголовке карточки)
      const open = f.label === 'Адрес панели' && !empty
        ? `<a class="btn btn-secondary btn-small" target="_blank" rel="noopener" href="${escapeHtml(f.value)}" title="Открыть панель"><i class="mdi mdi-open-in-new"></i></a>`
        : '';
      const copyBtn = empty ? '<span></span>' : `<button type="button" class="btn btn-secondary btn-small" title="Скопировать"><i class="mdi mdi-content-copy"></i>${compact ? '' : ' Скопировать'}</button>`;
      row.innerHTML = `
        <span class="net-path-label">${escapeHtml(f.label)}</span>
        <code class="net-path-code${empty ? ' net-vpn-empty' : ''}">${empty ? '—' : escapeHtml(f.value)}</code>
        <span class="net-vpn-btns">${open}${copyBtn}</span>`;
      row.querySelector('button')?.addEventListener('click', () => copyToClipboard(f.value, `${f.label} скопирован`));
      return row;
    };
    if (!editing) {
      // Адрес панели (хранится в url) — первой строкой; затем «Логин | Пароль | Порт» и
      // «WebBasePath | IP1 | IP2» — по три в строке (логин и пароль короткие, на всю
      // половину им места много); остальное (свои поля) — по одному в строке
      const rest = [...s.fields];
      const take = (label) => {
        const i = rest.findIndex((x) => x.label === label);
        return i < 0 ? null : rest.splice(i, 1)[0];
      };
      // Сетка в три колонки: пароль стоит прямо под логином, IP1 — под портом, IP2 — под WebBasePath:
      //   Логин  | Порт | WebBasePath
      //   Пароль | IP1  | IP2
      const grid = [take('Логин'), take('Порт'), take('WebBasePath'), take('Пароль'), take('IP1'), take('IP2')].filter(Boolean);
      if (s.url) card.appendChild(viewRow({ label: 'Адрес панели', value: s.url }, false));
      if (grid.length) {
        const pair = document.createElement('div');
        pair.className = 'net-vpn-pair net-vpn-grid3';
        pair.append(...grid.map((f) => viewRow(f, true)));
        card.appendChild(pair);
      }
      for (const f of rest) card.appendChild(viewRow(f, false));
    }
    for (const f of editing ? s.fields : []) {
      const row = document.createElement('div');
      row.className = 'net-path-row net-vpn-row';
      if (editing) {
        row.classList.add('net-vpn-row-edit');
        row.appendChild(vpnInput(f.label, 'Название поля', (v) => { f.label = v; saveVpn(); }));
        row.appendChild(vpnInput(f.value, 'Значение', (v) => { f.value = v; saveVpn(); }));
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn btn-danger btn-small';
        del.textContent = 'Удалить';
        del.addEventListener('click', () => {
          s.fields = s.fields.filter((x) => x !== f);
          saveVpn();
          renderVpn();
        });
        row.appendChild(del);
      }
      card.appendChild(row);
    }

    if (editing) {
      const foot = document.createElement('div');
      foot.className = 'net-vpn-foot';
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'btn btn-secondary btn-small';
      add.textContent = '+ Добавить поле';
      add.addEventListener('click', () => {
        s.fields.push({ label: '', value: '' });
        saveVpn();
        renderVpn();
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn btn-danger btn-small';
      del.textContent = 'Удалить сервер';
      del.addEventListener('click', () => {
        if (!window.confirm(`Удалить сервер «${s.name || 'Без названия'}» со всеми данными?`)) return;
        vpnItems = vpnItems.filter((x) => x !== s);
        vpnEditing.delete(s.id);
        saveVpn();
        renderVpn();
      });
      foot.append(add, del);
      card.appendChild(foot);
    }
    box.appendChild(card);
  }
}

el('vpn-add').addEventListener('click', () => {
  const id = (crypto.randomUUID && crypto.randomUUID()) || `vpn-${Date.now()}`;
  vpnItems.push({ id, name: '', place: '', date: '', note: '', url: '', fields: [{ label: 'Логин', value: '' }, { label: 'Пароль', value: '' }] });
  vpnEditing.add(id);
  saveVpn();
  renderVpn();
});

// ---------- IP-приложения (Настройки → «IP-приложения») ----------
// Подсеть → название приложения. Отдельная база (server/ipApps.js, data/ip-apps/): снифер только читает её через ipaMatch.

let ipaItems = null; // null — ещё не загружали
let ipaRules = []; // разобранные подсети с названием — для ipaMatch (только СОХРАНЁННОЕ)
let ipaDirty = false; // есть правки, не сохранённые кнопкой

const ipaToInt = (o) => ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3];

/** «155.212.204.0/24» или «8.8.8.8» → { net, mask, bits }; неверное → null. Адрес внутри подсети приводится к её началу. */
function ipaParse(text) {
  const m = String(text || '').trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/);
  if (!m) return null;
  const o = m.slice(1, 5).map(Number);
  if (o.some((n) => n > 255)) return null;
  const bits = m[5] === undefined ? 32 : Number(m[5]);
  if (bits > 32) return null;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { net: (ipaToInt(o) & mask) >>> 0, mask, bits };
}

function ipaCompile() {
  ipaRules = (ipaItems || [])
    .map((it) => ({ ...ipaParse(it.cidr), name: String(it.name || '').trim() }))
    .filter((r) => r.mask !== undefined && r.name);
}

/** Название приложения для адреса: самая узкая подходящая подсеть (/24 важнее /16). Нет — ''. */
function ipaMatch(ip) {
  const m = String(ip).match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m || !ipaRules.length) return '';
  const n = ipaToInt(m.slice(1, 5).map(Number));
  let best = null;
  for (const r of ipaRules) if (((n & r.mask) >>> 0) === r.net && (!best || r.bits > best.bits)) best = r;
  return best ? best.name : '';
}

async function ipaLoad() {
  // Несохранённые правки не затираем повторной загрузкой (переход между вкладками)
  if (ipaDirty) return;
  try {
    const data = await readJson(await fetch('api/ip-apps'));
    if (data.error) throw new Error(data.error.message);
    ipaItems = data.items || [];
  } catch (err) {
    el('ipa-state').textContent = `✗ ${err.message}`;
    ipaItems = ipaItems || [];
  }
  ipaCompile();
}

function ipaRender() {
  const box = el('ipa-list');
  box.innerHTML = (ipaItems || []).map((it) => `<div class="ipa-row" data-id="${escapeHtml(it.id)}">
      <span class="ipa-drag" draggable="true" title="Перетащите, чтобы поменять порядок"><i class="mdi mdi-drag-vertical"></i></span>
      <input type="text" class="ipa-cidr${it.cidr && !ipaParse(it.cidr) ? ' ipa-bad' : ''}" value="${escapeHtml(it.cidr)}" placeholder="155.212.204.0/24" spellcheck="false" autocomplete="off" />
      <input type="text" class="ipa-name" value="${escapeHtml(it.name)}" placeholder="Название приложения, например «Госуслуги»" autocomplete="off" />
      <button type="button" class="btn btn-secondary btn-small ipa-copy" title="Добавить такую же строку в конец списка"><i class="mdi mdi-content-copy"></i> Копия</button>
      <button type="button" class="btn btn-danger btn-small ipa-del">Удалить</button>
    </div>`).join('') || '<p class="scan-hint">Записей нет — «+ Добавить».</p>';
}

// Сохранение — только кнопкой «Сохранить» (слово пользователя: «не автоматом… а я кнопку нажимал»).
// До нажатия правки живут на странице, рядом с кнопкой — «● есть несохранённые изменения»
function ipaMarkDirty() {
  ipaDirty = true;
  el('ipa-state').textContent = '● есть несохранённые изменения';
  el('ipa-state').className = 'net-upd-state ipa-state-dirty';
}

async function ipaSave() {
  const btn = el('ipa-save');
  btn.disabled = true;
  try {
    const res = await fetch('api/ip-apps', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: ipaItems }) });
    const data = await readJson(res);
    if (!res.ok) throw new Error((data.error && data.error.message) || `HTTP ${res.status}`);
    ipaItems = data.items || ipaItems;
    ipaDirty = false;
    ipaCompile();
    el('ipa-state').textContent = '✓ Сохранено';
    el('ipa-state').className = 'net-upd-state ipa-state-ok';
    if (snLast) snRender(); // запущенный снифер сразу подписывает по-новому
  } catch (err) {
    el('ipa-state').textContent = `✗ Не сохранилось: ${err.message}`;
    el('ipa-state').className = 'net-upd-state ipa-state-err';
  } finally {
    btn.disabled = false;
  }
}

el('ipa-save').addEventListener('click', ipaSave);

/**
 * «Экспорт в TXT» — для «Списков доменных имён» Keenetic (слово пользователя, скриншот окна роутера): по одному адресу или подсети в строке,
 * без названий. Берётся то, что видно на странице, в том же порядке; неверные подсети и повторы пропускаются.
 * Подсеть пишется как введена (155.212.204.0/24), одиночный адрес — без маски.
 */
function ipaExport() {
  const seen = new Set();
  const lines = [];
  let skipped = 0;
  for (const it of ipaItems || []) {
    const cidr = String(it.cidr || '').trim();
    if (!cidr) continue;
    if (!ipaParse(cidr)) {
      skipped++;
      continue;
    }
    if (seen.has(cidr)) continue;
    seen.add(cidr);
    lines.push(cidr);
  }
  if (!lines.length) {
    showToast('error', 'Нечего выгружать — нет ни одной верной подсети');
    return;
  }
  const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `ip-apps_${new Date().toISOString().slice(0, 10)}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  showToast('success', `Выгружено строк: ${lines.length}${skipped ? ` · пропущено неверных: ${skipped}` : ''}${ipaDirty ? ' · есть несохранённые правки — они тоже в файле' : ''}`);
}
el('ipa-export').addEventListener('click', ipaExport);
// Уход со страницы с несохранёнными правками — браузер переспросит
window.addEventListener('beforeunload', (e) => {
  if (ipaDirty) e.preventDefault();
});

el('ipa-list').addEventListener('input', (e) => {
  const row = e.target.closest('.ipa-row');
  const it = row && (ipaItems || []).find((x) => x.id === row.dataset.id);
  if (!it) return;
  if (e.target.classList.contains('ipa-cidr')) {
    it.cidr = e.target.value;
    e.target.classList.toggle('ipa-bad', !!it.cidr.trim() && !ipaParse(it.cidr));
  } else if (e.target.classList.contains('ipa-name')) {
    it.name = e.target.value;
  }
  ipaMarkDirty();
});
// «Копия»: такая же строка в конец списка, к названию — « копия» (слово пользователя: «нажимаешь копию — последним добавляется,
// написано „Озон копия“»). Сохраняется кнопкой, как остальное
el('ipa-list').addEventListener('click', (e) => {
  if (!e.target.closest('.ipa-copy')) return;
  const src = (ipaItems || []).find((x) => x.id === e.target.closest('.ipa-row').dataset.id);
  if (!src) return;
  const id = (crypto.randomUUID && crypto.randomUUID()) || `ip-${Date.now()}`;
  const name = String(src.name || '').trim();
  ipaItems = [...ipaItems, { id, cidr: src.cidr, name: name ? `${name} копия` : 'копия' }];
  ipaRender();
  ipaMarkDirty();
  const input = el('ipa-list').querySelector(`.ipa-row[data-id="${id}"] .ipa-cidr`);
  if (input) {
    input.scrollIntoView({ block: 'center', behavior: 'smooth' });
    input.focus();
  }
});
el('ipa-list').addEventListener('click', (e) => {
  if (!e.target.closest('.ipa-del')) return;
  const row = e.target.closest('.ipa-row');
  ipaItems = (ipaItems || []).filter((x) => x.id !== row.dataset.id);
  ipaRender();
  ipaMarkDirty();
});
// Порядок строк — перетаскиванием за ручку слева (слово пользователя: «хочу менять местами… чтобы Apple стало последней»).
// Порядок только для удобства: в снифере всё равно побеждает самая узкая подсеть. Сохраняется кнопкой, как остальное
let ipaDragId = null;
const ipaClearMarks = () => el('ipa-list').querySelectorAll('.ipa-over-top, .ipa-over-bottom').forEach((r) => r.classList.remove('ipa-over-top', 'ipa-over-bottom'));
el('ipa-list').addEventListener('dragstart', (e) => {
  const handle = e.target.closest('.ipa-drag');
  if (!handle) return;
  const row = handle.closest('.ipa-row');
  ipaDragId = row.dataset.id;
  row.classList.add('ipa-dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', ipaDragId); // без данных Firefox перетаскивание не начинает
  e.dataTransfer.setDragImage(row, 20, 20); // тянется вся строка, а не одна ручка
});
el('ipa-list').addEventListener('dragover', (e) => {
  const row = e.target.closest('.ipa-row');
  if (!ipaDragId || !row) return;
  e.preventDefault();
  const r = row.getBoundingClientRect();
  const below = e.clientY > r.top + r.height / 2;
  ipaClearMarks();
  if (row.dataset.id !== ipaDragId) row.classList.add(below ? 'ipa-over-bottom' : 'ipa-over-top');
});
el('ipa-list').addEventListener('drop', (e) => {
  const row = e.target.closest('.ipa-row');
  if (!ipaDragId || !row) return;
  e.preventDefault();
  const below = row.classList.contains('ipa-over-bottom');
  const targetId = row.dataset.id;
  ipaClearMarks();
  if (targetId === ipaDragId) return;
  const moving = ipaItems.find((x) => x.id === ipaDragId);
  const rest = ipaItems.filter((x) => x.id !== ipaDragId);
  const at = rest.findIndex((x) => x.id === targetId) + (below ? 1 : 0);
  rest.splice(at, 0, moving);
  ipaItems = rest;
  ipaRender();
  ipaMarkDirty();
});
el('ipa-list').addEventListener('dragend', () => {
  ipaDragId = null;
  ipaClearMarks();
  el('ipa-list').querySelectorAll('.ipa-dragging').forEach((r) => r.classList.remove('ipa-dragging'));
});

// Вкладки внутри «Снифера»: «Главное» и «IP-приложения» (слово пользователя — база живёт внутри снифера).
// Снифер при этом не останавливается: можно вписать название и вернуться — подпись уже есть
for (const b of document.querySelectorAll('#sn-tabs .net-subtab')) {
  b.addEventListener('click', () => {
    for (const x of document.querySelectorAll('#sn-tabs .net-subtab')) x.classList.toggle('tool-active', x === b);
    el('sn-pane-main').classList.toggle('hidden', b.dataset.sntab !== 'main');
    el('sn-pane-ipapps').classList.toggle('hidden', b.dataset.sntab !== 'ipapps');
    if (b.dataset.sntab === 'ipapps') ipaLoad().then(ipaRender);
  });
}

el('ipa-add').addEventListener('click', () => {
  const id = (crypto.randomUUID && crypto.randomUUID()) || `ip-${Date.now()}`;
  ipaItems = [...(ipaItems || []), { id, cidr: '', name: '' }];
  ipaRender();
  ipaMarkDirty();
  const last = el('ipa-list').querySelector(`.ipa-row[data-id="${id}"] .ipa-cidr`);
  if (last) last.focus();
});

// ---------- Снифер (раздел «Снифер» в верхнем ряду) ----------
// Таблица соединений роутера раз в 3 секунды. Роутер — свой у снифера (адрес, логин, пароль в разделе),
// к заказчикам не привязан (слово пользователя: «снифер — самостоятельная единица»). Сервер держит одну сессию роутера, пока идёт опрос;
// «Стоп», уход с вкладки или закрытие страницы — выход из роутера (брошенные сессии вешали Keenetic).

const SN_EVERY_MS = 3000;
const SN_MAX_ROWS = 300;
const SN_PORTS = { 22: 'SSH', 53: 'DNS', 80: 'HTTP', 123: 'NTP', 443: 'HTTPS', 554: 'RTSP', 853: 'DNS-over-TLS', 1883: 'MQTT', 1900: 'SSDP', 3478: 'STUN', 5353: 'mDNS', 8883: 'MQTT TLS', 51820: 'WireGuard' };
let snRunning = false;
let snTimer = null;
let snParams = null;
let snPrev = null; // прошлый опрос: { at, groups: {ключ: байты}, devices: {mac: байты} }
let snLast = null; // последний ответ сервера — для перерисовки при смене фильтра без нового опроса
// Когда строка «устройство → адрес:порт» появилась впервые. Свежие (SN_RECENT_MS) — золотистым и наверх
// (слово пользователя: «последнее соединение подсвечивать золотистым… последние 10 секунд»).
// Строки первого опроса — 0: они были до «Старт», новыми не считаются
const SN_RECENT_MS = 10000;
let snFirstSeen = new Map();

// Роутер снифера: сохранённое (snRouter) и правки в полях. Подключаемся только по сохранённому —
// как в остальных формах, несохранённое не действует (слово пользователя: «сохранять кнопкой»)
let snRouter = { url: '', username: '', password: '' };
let snRouterDirty = false;

async function snRouterLoad() {
  if (snRouterDirty) return; // не затираем то, что человек печатает
  try {
    const data = await readJson(await fetch('api/sniffer/router'));
    snRouter = { url: data.url || '', username: data.username || '', password: data.password || '' };
  } catch {
    // нет ответа — поля пустые, «Сохранить» запишет
  }
  el('sn-url').value = snRouter.url;
  el('sn-user').value = snRouter.username;
  el('sn-pass').value = snRouter.password;
  el('sn-router-state').textContent = '';
}

function snRouterMarkDirty() {
  snRouterDirty = true;
  el('sn-router-state').textContent = '● есть несохранённые изменения';
  el('sn-router-state').className = 'net-upd-state ipa-state-dirty';
}

async function snRouterSave() {
  const btn = el('sn-router-save');
  btn.disabled = true;
  try {
    const body = { url: el('sn-url').value.trim(), username: el('sn-user').value.trim(), password: el('sn-pass').value };
    const res = await fetch('api/sniffer/router', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await readJson(res);
    if (!res.ok) throw new Error((data.error && data.error.message) || `HTTP ${res.status}`);
    // Другой роутер — прежний список устройств и наблюдение к нему не относятся
    if (data.url !== snRouter.url || data.username !== snRouter.username) {
      snStop();
      snDevices = null;
      snLast = null;
      snFillDevices({}, []);
    }
    snRouter = { url: data.url || '', username: data.username || '', password: data.password || '' };
    snRouterDirty = false;
    el('sn-router-state').textContent = '✓ Сохранено';
    el('sn-router-state').className = 'net-upd-state ipa-state-ok';
  } catch (err) {
    el('sn-router-state').textContent = `✗ ${err.message}`;
    el('sn-router-state').className = 'net-upd-state ipa-state-err';
  } finally {
    btn.disabled = false;
  }
}

/** Параметры подключения для сервера — из сохранённого роутера снифера. */
function snParamsOf() {
  if (snRouterDirty) return { error: 'Сначала сохраните адрес, логин и пароль роутера Keenetic («Сохранить»)' };
  if (!snRouter.url) return { error: 'Впишите адрес роутера Keenetic и нажмите «Сохранить»' };
  if (!snRouter.username) return { error: 'Впишите логин роутера и нажмите «Сохранить»' };
  return { url: snRouter.url, username: snRouter.username, password: snRouter.password };
}

function snSetRunning(on) {
  snRunning = on;
  el('sn-start').classList.toggle('hidden', on);
  el('sn-stop').classList.toggle('hidden', !on);
}

async function snStart() {
  const p = snParamsOf();
  if (p.error) {
    el('sn-status').textContent = `✗ ${p.error}`;
    return;
  }
  snParams = p;
  snPrev = null;
  snLast = null;
  snFirstSeen = new Map();
  snSetRunning(true);
  el('sn-status').textContent = `Подключаюсь к роутеру ${p.url}…`;
  snPoll();
}

function snStop() {
  if (!snRunning) return;
  snSetRunning(false);
  clearTimeout(snTimer);
  if (snParams) {
    fetch('api/router/conntrack/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(snParams) }).catch(() => {});
  }
  if (snLast) el('sn-status').textContent = `Остановлено · последнее обновление ${new Date(snLast.at).toLocaleTimeString('ru-RU')}`;
}

async function snPoll() {
  if (!snRunning) return;
  // Ушли с вкладки (другая подвкладка или другая вкладка программы) — не держим сессию роутера зря
  if (el('area-sniff').offsetParent === null) {
    snStop();
    return;
  }
  try {
    const res = await fetch('api/router/conntrack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(snParams) });
    const data = await readJson(res);
    if (!res.ok) throw new Error((data.error && data.error.message) || `HTTP ${res.status}`);
    if (!snRunning) return;
    snDigest(data);
    snRender();
  } catch (err) {
    snSetRunning(false);
    el('sn-status').textContent = `✗ ${err.message}`;
    return;
  }
  snTimer = setTimeout(snPoll, SN_EVERY_MS);
}

/** Соединения → группы «устройство → адрес:порт/протокол»: десяток соединений к одному серверу — одна строка. */
function snGroups(data) {
  const groups = new Map();
  for (const c of data.items) {
    const key = `${c.src}|${c.dst}|${c.dport}|${c.proto}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, src: c.src, dst: c.dst, dport: c.dport, proto: c.proto, via: c.via, vpn: c.vpn, count: 0, tx: 0, rx: 0, fast: 0, unreplied: 0 };
      groups.set(key, g);
    }
    g.count++;
    g.tx += c.tx;
    g.rx += c.rx;
    if (c.fast) g.fast++;
    if (c.unreplied) g.unreplied++;
  }
  return [...groups.values()];
}

/**
 * Новый ответ роутера: группы, скорости по приросту байт с прошлого опроса, новые строки.
 * Считается один раз на опрос — фильтр потом только перерисовывает готовое.
 */
function snDigest(data) {
  const dt = snPrev ? (data.at - snPrev.at) / 1000 : 0;
  const groups = snGroups(data);
  const seen = new Map();
  for (const g of groups) {
    const before = snPrev ? snPrev.groups[g.key] : undefined;
    g.speed = !snPrev ? null : before !== undefined && dt > 0 ? Math.max(0, (g.tx + g.rx - before) / dt) : 0;
    g.firstSeen = snFirstSeen.has(g.key) ? snFirstSeen.get(g.key) : snPrev ? data.at : 0;
    g.recent = g.firstSeen > 0 && data.at - g.firstSeen < SN_RECENT_MS;
    seen.set(g.key, g.firstSeen);
  }
  snFirstSeen = seen; // закрытые соединения забываем — вернутся, будут снова новыми
  const devices = (data.devices || []).map((d) => {
    const before = snPrev && d.mac ? snPrev.devices[d.mac] : undefined;
    return { ...d, speed: before !== undefined && dt > 0 ? Math.max(0, (d.sum - before) / dt) : null };
  });
  snPrev = {
    at: data.at,
    groups: Object.fromEntries(groups.map((g) => [g.key, g.tx + g.rx])),
    devices: Object.fromEntries((data.devices || []).filter((d) => d.mac).map((d) => [d.mac, d.sum])),
  };
  // VPN-клиенты роутера: в списке клиентов их нет (нет MAC) — имя «имя (VPN)» подставляем сами,
  // чтобы адрес из пула VPN в таблице соединений был подписан
  const vpn = Array.isArray(data.vpn) ? data.vpn : [];
  const clients = { ...(data.clients || {}) };
  for (const v of vpn) if (!clients[v.ip]) clients[v.ip] = `${v.user || 'VPN-клиент'} (VPN)`;
  snLast = { ...data, clients, vpn, groups, devices: data.devices ? devices : null };
}

// «Скан сети»: клиенты роутера (в сети и нет) и VPN-подключения. До него список «Устройство» пуст
// (слово пользователя: «чтобы выбрать устройство, сначала нужно провести скан сети»)
let snDevices = null; // { devices: [{ip, name, mac, active}], vpn: [...] } — ответ последнего скана

async function snScanNet() {
  const p = snParamsOf();
  if (p.error) {
    el('sn-status').textContent = `✗ ${p.error}`;
    return;
  }
  const btn = el('sn-scan');
  btn.disabled = true;
  if (!snRunning) el('sn-status').textContent = `Скан сети: читаю список устройств роутера ${p.url}…`;
  try {
    const res = await fetch('api/sniffer/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
    const data = await readJson(res);
    if (!res.ok) throw new Error((data.error && data.error.message) || `HTTP ${res.status}`);
    snDevices = { devices: data.devices || [], vpn: data.vpn || [] };
    const on = snDevices.devices.filter((d) => d.active).length;
    if (!snRunning) el('sn-status').textContent = `Скан сети: в сети ${on}, не в сети ${snDevices.devices.length - on}, VPN ${snDevices.vpn.length} · ${new Date().toLocaleTimeString('ru-RU')}`;
    if (snLast) snRender();
    else snFillDevices({}, []);
  } catch (err) {
    el('sn-status').textContent = `✗ Скан сети: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

/** Имя устройства по IP: из роутера при наблюдении, иначе из скана. */
function snNamesOf(clients) {
  const out = {};
  for (const d of (snDevices && snDevices.devices) || []) if (d.name) out[d.ip] = d.name;
  for (const v of (snDevices && snDevices.vpn) || []) if (v.ip && !out[v.ip]) out[v.ip] = `${v.user || 'VPN-клиент'} (VPN)`;
  return { ...out, ...clients };
}

/**
 * Список «Устройство»: «В сети», «VPN-подключения», «Не в сети» — из скана; «Ещё в соединениях» — адреса из таблицы
 * соединений, которых в скане не было. Перестраивается только при изменении, выбор сохраняется.
 */
function snFillDevices(clients, connIps, vpn) {
  const sel = el('sn-device');
  const chosen = sel.value;
  const isLan = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  const byIp = (a, b) => a.localeCompare(b, 'en', { numeric: true });
  const opt = (ip, name, tail = '') => `<option value="${escapeHtml(ip)}">${escapeHtml(name ? `${name} · ${ip}` : ip)}${escapeHtml(tail)}</option>`;
  const group = (label, items) => (items.length ? `<optgroup label="${escapeHtml(`${label} · ${items.length}`)}">${items.join('')}</optgroup>` : '');

  if (!snDevices) {
    if (sel.dataset.key !== 'empty') {
      sel.dataset.key = 'empty';
      sel.innerHTML = '<option value="">Все устройства</option><option value="" disabled>— сначала «Скан сети» —</option>';
    }
    sel.value = '';
    return;
  }
  // VPN — свежие из наблюдения (раз в 10 с), иначе из скана
  const vpnList = ((vpn && vpn.length ? vpn : snDevices.vpn) || []).filter((v) => v.ip).sort((a, b) => byIp(a.ip, b.ip));
  const vpnIps = new Set(vpnList.map((v) => v.ip));
  const devs = snDevices.devices.filter((d) => !vpnIps.has(d.ip)).sort((a, b) => byIp(a.ip, b.ip));
  const known = new Set([...devs.map((d) => d.ip), ...vpnIps]);
  const extra = [...new Set(connIps)].filter((ip) => isLan(ip) && !known.has(ip)).sort(byIp);
  const devOpt = (d) => opt(d.ip, d.name || clients[d.ip] || d.mac);
  const vpnOpt = (v) => opt(v.ip, v.user || 'VPN-клиент', ` · ${v.type}${v.from ? ` · с ${v.from}` : ''}`);

  const parts = [
    group('В сети', devs.filter((d) => d.active).map(devOpt)),
    group('VPN-подключения', vpnList.map(vpnOpt)),
    group('Не в сети', devs.filter((d) => !d.active).map(devOpt)),
    group('Ещё в соединениях (не было в скане)', extra.map((ip) => opt(ip, clients[ip]))),
  ];
  const key = JSON.stringify(parts);
  if (sel.dataset.key !== key) {
    sel.dataset.key = key;
    sel.innerHTML = '<option value="">Все устройства</option>' + parts.join('');
    if (chosen && ![...sel.options].some((o) => o.value === chosen)) sel.insertAdjacentHTML('beforeend', opt(chosen, clients[chosen], ' · сейчас без соединений'));
  }
  sel.value = chosen;
}

// Значок «скопировать» справа от IP (слово пользователя: «справа от IP-адреса должен быть знак скопировать»)
const snCopyBtn = (ip) => `<button type="button" class="sn-copy" data-copy="${escapeHtml(ip)}" title="Скопировать ${escapeHtml(ip)}"><i class="mdi mdi-content-copy"></i></button>`;

function snRender() {
  const data = snLast;
  if (!data) return;
  const clients = snNamesOf(data.clients || {});
  const names = data.names || {};
  const groups = data.groups;

  snFillDevices(clients, groups.map((g) => g.src), data.vpn);

  // Фильтр: устройство из списка + строка (часть IP, порт, имя) — по любой стороне соединения
  const dev = el('sn-device').value;
  const q = el('sn-filter').value.trim().toLowerCase();
  // MAC из скана тоже ищется — по началу MAC видно производителя
  const scanOf = new Map(((snDevices && snDevices.devices) || []).map((d) => [d.ip, d.mac || '']));
  const textOf = (g) => `${g.src} ${clients[g.src] || ''} ${scanOf.get(g.src) || ''} ${g.dst} ${ipaMatch(g.dst)} ${names[g.dst] || ''} ${g.dport || ''} ${SN_PORTS[g.dport] || ''} ${g.proto}`.toLowerCase();
  const shown = groups
    .filter((g) => (!dev || g.src === dev || g.dst === dev) && (!q || textOf(g).includes(q)))
    // Свежие — наверх, самые новые первыми; дальше по скорости и объёму
    .sort((a, b) => (b.recent - a.recent) || (a.recent && b.recent ? b.firstSeen - a.firstSeen : 0) || (b.speed || 0) - (a.speed || 0) || b.tx + b.rx - (a.tx + a.rx));

  // Устройства по счётчикам роутера (как «Монитор трафика → Топ устройств»)
  const devShown = (data.devices || [])
    .filter((d) => (!dev || d.ip === dev) && (!q || `${d.name} ${d.ip || ''} ${d.mac || ''} ${scanOf.get(d.ip) || ''}`.toLowerCase().includes(q)))
    .sort((a, b) => (b.speed || 0) - (a.speed || 0) || b.sum - a.sum)
    .slice(0, dev || q ? 50 : 10);
  const speedCell = (v) => (v === null ? '…' : v > 0 ? `<b>${fmtTraffic(v)}/с</b>` : '—');
  el('sn-devices').innerHTML = data.devices && devShown.length ? `<section class="rt-card"><h3 class="rt-card-title"><i class="mdi mdi-chart-bar"></i> Устройства по трафику <span>· ${dev || q ? 'по фильтру' : 'топ 10'}</span></h3>
    <div class="pve-table-wrap"><table class="pve-table sn-dev-table">
      <thead><tr><th>Устройство</th><th>IP-адрес</th><th>Скорость сейчас</th><th>Принято</th><th>Отправлено</th></tr></thead>
      <tbody>${devShown.map((d) => `<tr data-ip="${escapeHtml(d.ip || '')}" class="${d.ip ? 'sn-pick' : ''}">
        <td><span class="rt-dot ${d.active ? 'rt-on' : 'rt-off'}"></span> <b class="sn-who">${escapeHtml(d.name)}</b>${d.mac ? `<div class="rt-sub">${escapeHtml(d.mac)}</div>` : ''}</td>
        <td class="sn-ip">${escapeHtml(d.ip || '—')}${d.ip ? snCopyBtn(d.ip) : ''}</td><td class="sn-speed">${speedCell(d.speed)}</td><td class="sn-rx">${fmtTraffic(d.rx)}</td><td class="sn-tx">${fmtTraffic(d.tx)}</td></tr>`).join('')}</tbody>
    </table></div><p class="scan-hint">Счётчики роутера с момента подключения устройства; скорость — по приросту между обновлениями. Щелчок по строке — показать соединения устройства.</p></section>` : '';

  const rows = shown.slice(0, SN_MAX_ROWS).map((g) => {
    const who = clients[g.src] ? `<b class="sn-who">${escapeHtml(clients[g.src])}</b><div class="rt-sub">${escapeHtml(g.src)}${snCopyBtn(g.src)}</div>` : `<b class="sn-who">${escapeHtml(g.src)}</b>${snCopyBtn(g.src)}`;
    const dstName = names[g.dst] || clients[g.dst];
    // Название из базы «IP-приложения» — мелким жёлтым сразу под IP, выше имени из DNS
    const app = ipaMatch(g.dst);
    const where = `<b class="sn-dst">${escapeHtml(g.dst)}</b>${snCopyBtn(g.dst)}${app ? `<div class="sn-app">${escapeHtml(app)}</div>` : ''}${dstName ? `<div class="sn-host">${escapeHtml(dstName)}</div>` : ''}`;
    // Цвет порта по смыслу: шифрованный веб — зелёный, DNS — фиолетовый, остальное — оранжевый
    const portCls = g.dport === 443 || g.dport === 853 ? 'sn-port-tls' : g.dport === 53 || g.dport === 5353 ? 'sn-port-dns' : 'sn-port';
    const port = g.dport ? `<span class="${portCls}">${g.dport}</span>${SN_PORTS[g.dport] ? ` <span class="sn-port-name">${SN_PORTS[g.dport]}</span>` : ''}` : '—';
    const via = `<span class="sn-via ${g.vpn ? 'sn-vpn' : g.via === 'внутри сети' ? 'sn-lan' : 'sn-isp'}">${escapeHtml(g.via)}</span>`;
    const note = g.unreplied === g.count ? ' <span class="sn-noreply">нет ответа</span>' : '';
    const proto = `<span class="sn-proto sn-proto-${escapeHtml(String(g.proto).toLowerCase())}">${escapeHtml(g.proto)}</span>`;
    return `<tr class="${g.recent ? 'sn-recent' : ''}"><td>${who}</td><td>${where}${note}</td><td>${port}</td><td>${proto}</td><td>${via}</td>
      <td class="sn-count">${g.count}</td><td class="sn-tx">${fmtTraffic(g.tx)}</td><td class="sn-rx">${fmtTraffic(g.rx)}</td><td class="sn-speed">${speedCell(g.speed)}</td></tr>`;
  }).join('');
  const more = shown.length > SN_MAX_ROWS ? `<p class="scan-hint">Показано ${SN_MAX_ROWS} из ${shown.length} — сузьте фильтр.</p>` : '';
  const fresh = shown.filter((g) => g.recent).length;
  el('sn-table').innerHTML = `<section class="rt-card"><h3 class="rt-card-title"><i class="mdi mdi-swap-horizontal"></i> Соединения <span>· ${shown.length}${dev || q ? ` из ${groups.length}` : ''}</span>${fresh ? ` <span class="sn-fresh">● новых за 10 с: ${fresh}</span>` : ''}</h3>
    ${rows ? `<div class="pve-table-wrap"><table class="pve-table">
      <thead><tr><th>Устройство</th><th>Куда</th><th>Порт</th><th>Протокол</th><th>Через</th><th>Соед.</th><th>Отправлено</th><th>Принято</th><th>Скорость</th></tr></thead>
      <tbody>${rows}</tbody></table></div>${more}` : '<p class="scan-hint">Нет соединений под фильтр.</p>'}</section>`;

  const fast = data.items.filter((c) => c.fast).length;
  el('sn-status').textContent = `Роутер ${data.host} · соединений ${data.items.length} · обновлено ${new Date(data.at).toLocaleTimeString('ru-RU')}`
    // Сверено на NC-3910: за 10 с счётчики соединений выросли ~втрое меньше счётчиков устройств — ускоренные
    // соединения считаются роутером не полностью. Адреса точные, объём — точнее в «Устройствах по трафику»
    + (fast ? ` · у ${fast} аппаратное ускорение: байты по соединениям занижены, точный объём — в «Устройствах по трафику»` : '');
}

el('sn-start').addEventListener('click', snStart);
el('sn-scan').addEventListener('click', snScanNet);
el('sn-router-save').addEventListener('click', snRouterSave);
for (const id of ['sn-url', 'sn-user', 'sn-pass']) el(id).addEventListener('input', snRouterMarkDirty);
el('sn-stop').addEventListener('click', snStop);
// Фильтр и выбор устройства — перерисовка по последнему ответу, без лишнего опроса роутера
el('sn-filter').addEventListener('input', snRender);
el('sn-device').addEventListener('change', snRender);
// Копирование IP — в обеих таблицах; в «Устройствах» щелчок по значку не должен ещё и выбирать строку
for (const id of ['sn-table', 'sn-devices']) {
  el(id).addEventListener('click', (e) => {
    const btn = e.target.closest('.sn-copy');
    if (!btn) return;
    e.stopImmediatePropagation();
    copyToClipboard(btn.dataset.copy, `Скопировано: ${btn.dataset.copy}`);
  });
}
el('sn-devices').addEventListener('click', (e) => {
  if (e.target.closest('.sn-copy')) return;
  const tr = e.target.closest('tr.sn-pick');
  if (!tr || !tr.dataset.ip) return;
  const sel = el('sn-device');
  sel.value = sel.value === tr.dataset.ip ? '' : tr.dataset.ip;
  snRender();
});
// Закрытие страницы — выход из роутера (sendBeacon доходит и при закрытии вкладки)
window.addEventListener('pagehide', () => {
  if (snRunning && snParams) navigator.sendBeacon('api/router/conntrack/stop', new Blob([JSON.stringify(snParams)], { type: 'text/plain' }));
});

// ---------- Настройки ----------

let editingApp = null; // id своей программы, которую правим; null — форма добавляет

async function appsRequest(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data.error?.message || 'Не удалось сохранить');
  appsCfg = data;
  renderSettings();
}

// Состояние формы: порты — явный список, порт кнопки — явный выбор
let formPorts = [];

function renderFormPorts() {
  const chips = el('app-port-chips');
  chips.innerHTML = '';
  if (!formPorts.length) chips.textContent = 'портов пока нет';
  formPorts.forEach((p, i) => {
    const chip = document.createElement('span');
    chip.className = 'net-set-chip';
    chip.innerHTML = `${p} <button type="button" title="Убрать порт ${p}">✕</button>`;
    chip.querySelector('button').addEventListener('click', () => {
      formPorts.splice(i, 1);
      renderFormPorts();
    });
    chips.appendChild(chip);
  });
  // Порт кнопки выбирается из добавленных; прежний выбор сохраняем, если он остался
  const open = el('app-open');
  const keep = open.value;
  open.innerHTML = '<option value="">нет кнопки</option>' + formPorts.map((p) => `<option value="${p}">${p}</option>`).join('');
  open.value = formPorts.map(String).includes(keep) ? keep : formPorts.length ? String(formPorts[0]) : '';
}

function addFormPort() {
  const input = el('app-port-input');
  const p = Number(input.value);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return showToast('error', 'Порт — целое число от 1 до 65535');
  if (formPorts.includes(p)) return showToast('error', `Порт ${p} уже в списке`);
  if (formPorts.length >= 8) return showToast('error', 'Не больше 8 портов у одной программы');
  const first = !formPorts.length;
  formPorts.push(p);
  input.value = '';
  renderFormPorts();
  if (first) el('app-open').value = String(p);
  input.focus();
}

function fillAppForm(a) {
  editingApp = a ? a.id : null;
  el('app-name').value = a ? a.name : '';
  el('app-color').value = a ? a.color : '#f0a030';
  formPorts = a ? [...a.ports] : [];
  el('app-match').value = a ? a.match : 'any';
  el('app-proto').value = a ? a.proto : 'http';
  el('app-open').innerHTML = '';
  renderFormPorts();
  if (a) el('app-open').value = a.open_port ? String(a.open_port) : '';
  el('app-save').textContent = a ? 'Сохранить изменения' : '+ Добавить программу';
  el('app-cancel').classList.toggle('hidden', !a);
}

const resetAppForm = () => fillAppForm(null);


function renderSettings() {
  renderPortsTable();
  const builtin = el('set-builtin');
  builtin.innerHTML = '';
  for (const b of appsCfg.builtin) {
    const row = document.createElement('div');
    row.className = 'net-set-row';
    row.innerHTML = `
      <input type="color" value="${escapeHtml(b.color)}" title="Цвет полосы" />
      <span class="net-set-name">${escapeHtml(b.name)}</span>
      <span class="net-set-ports">${escapeHtml(b.ports)}</span>
      <span class="net-set-how">${escapeHtml(b.how)}</span>
      <button type="button" class="btn btn-secondary btn-small ${b.changed ? '' : 'hidden'}">Сбросить цвет</button>
    `;
    row.querySelector('input').addEventListener('change', (e) =>
      appsRequest('PUT', `api/apps/builtin/${b.id}`, { color: e.target.value }).catch((err) => showToast('error', err.message))
    );
    row.querySelector('button').addEventListener('click', () =>
      appsRequest('PUT', `api/apps/builtin/${b.id}`, { color: null }).catch((err) => showToast('error', err.message))
    );
    builtin.appendChild(row);
  }

  // Вшитые метки по портам и свои программы — одни и те же строки;
  // у вшитой нет «Удалить», зато есть «Сбросить» к заводским
  const ruleRow = (a) => {
    const row = document.createElement('div');
    row.className = 'net-set-row';
    const rule = a.match === 'all' ? `все порты сразу: ${a.ports.join(' + ')}` : `любой из портов: ${a.ports.join(', ')}`;
    const button = a.open_port ? `«Открыть» → ${a.proto}://…:${a.open_port}` : 'без кнопки «Открыть»';
    row.innerHTML = `
      <span class="net-set-dot" style="background:${escapeHtml(a.color)}"></span>
      <span class="net-set-name">${escapeHtml(a.name)}</span>
      <span class="net-set-ports">${escapeHtml(rule)}</span>
      <span class="net-set-how">${escapeHtml(button)}</span>
      <button type="button" class="btn btn-secondary btn-small" data-act="edit">Изменить</button>
      ${a.builtin
        ? `<button type="button" class="btn btn-secondary btn-small ${a.changed ? '' : 'hidden'}" data-act="reset">Сбросить</button>`
        : '<button type="button" class="btn btn-danger btn-small" data-act="del">Удалить</button>'}
    `;
    row.querySelector('[data-act=edit]').addEventListener('click', () => {
      fillAppForm(a);
      el('app-form').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      el('app-name').focus();
    });
    const del = row.querySelector('[data-act=del]');
    if (del) {
      del.addEventListener('click', () => {
        if (!confirm(`Удалить «${a.name}»?`)) return;
        if (editingApp === a.id) resetAppForm();
        appsRequest('DELETE', `api/apps/${a.id}`).catch((err) => showToast('error', err.message));
      });
    }
    const reset = row.querySelector('[data-act=reset]');
    if (reset) {
      reset.addEventListener('click', () => {
        if (editingApp === a.id) resetAppForm();
        appsRequest('POST', `api/apps/${a.id}/reset`).catch((err) => showToast('error', err.message));
      });
    }
    return row;
  };

  const presets = el('set-presets');
  presets.innerHTML = '';
  for (const a of appsCfg.presets || []) presets.appendChild(ruleRow(a));

  const custom = el('set-custom');
  custom.innerHTML = '';
  if (!appsCfg.custom.length) {
    custom.innerHTML = '<div class="scan-status">Своих программ пока нет — добавьте ниже.</div>';
  }
  for (const a of appsCfg.custom) custom.appendChild(ruleRow(a));
}

el('app-port-add').addEventListener('click', addFormPort);
el('app-port-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addFormPort();
});

el('app-save').addEventListener('click', async () => {
  const body = {
    name: el('app-name').value,
    ports: formPorts,
    match: el('app-match').value,
    open_port: el('app-open').value || null,
    proto: el('app-proto').value,
    color: el('app-color').value,
  };
  try {
    await (editingApp
      ? appsRequest('PUT', `api/apps/${editingApp}`, body)
      : appsRequest('POST', 'api/apps', body));
    resetAppForm();
    showToast('success', 'Сохранено — применится при следующем поиске');
  } catch (err) {
    showToast('error', err.message);
  }
});
el('app-cancel').addEventListener('click', resetAppForm);
el('app-name').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el('app-save').click();
});

resetAppForm();

// Сначала заказчик заполняет поля, и только потом подсказки: они вписывают
// подсеть лишь в пустое поле
restoreScanForm();
loadCustomers()
  .then(applyCustomerToForm)
  .then(fillScanSubnet)
  .then(() => el('scan-subnet').focus())
  .then(showLastScan);
loadCameras();
loadApps();

// Версия программы в шапке; в подсказке — время запуска сервера: так видно,
// что страница говорит со свежим процессом, а не со старым
(async () => {
  try {
    // no-store: иначе браузер мог показать номер из кэша после смены версии (плашка оставалась 0.4.13)
    const res = await fetch('api/version', { cache: 'no-store' });
    if (!res.ok) return;
    const { version, started_at: startedAt } = await res.json();
    const badge = el('app-version');
    if (!badge || !version) return;
    badge.textContent = `v${version}`;
    badge.title = `Версия ${version}, сервер запущен ${new Date(startedAt).toLocaleString('ru-RU')}`;
    badge.hidden = false;
  } catch {
    // плашка справочная: без неё программа работает как раньше
  }
})();
