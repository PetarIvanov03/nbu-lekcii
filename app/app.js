// Интерфейсът. Зарежда се от отметката и се отваря върху страницата на Moodle, без да я променя.

import {
  Expired, KINDS, Moodle, Problem, address, clean, count, dateText, fileId, fileName, isFile, plain, siteUrl, sizeText,
} from './moodle.js';
import { Folder, INDEX, Zip, save } from './save.js';

const HERE = new URL('.', import.meta.url);
const CAN_FOLDER = 'showDirectoryPicker' in window;
const FOLDER = 'НБУ лекции';
const LIMITS = [['0', 'всички файлове'], ['50', 'файлове до 50 MB'], ['200', 'файлове до 200 MB'], ['1000', 'файлове до 1 GB']];

const app = {
  site: null,
  courses: [],
  read: new Map(), // номер на курс → {files, entries} или {problem}, когато е прочетен
  view: 'recent', // 'recent', 'result' или курс
  query: [],
  skip: new Set(), // курсове, които не се записват
  folder: null,
  run: null, // текущото записване
  last: null, // резултатът от последното
  say: null, // какво пише долу вместо общия брой файлове
};
let dialog, nav, main, bar, metas;


// ---------------------------------------------------------------- помощни

function h(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (typeof value === 'boolean' && name in node) node[name] = value;
    else node.setAttribute(name, value);
  }
  return fill(node, kids);
}

/** Сменя съдържанието на елемента. Празните части се прескачат. */
function fill(node, ...kids) {
  node.replaceChildren(...kids.flat(Infinity).filter((kid) => kid != null && kid !== false && kid !== ''));
  return node;
}

const ICONS = {
  search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm4.7 11.2L20 20',
  close: 'm5 5 14 14M19 5 5 19',
  get: 'M12 4v11m-5-5 5 5 5-5M5 20h14',
  back: 'm15 5-7 7 7 7',
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

/** Ключът, настройките и папката. Пазят се в IndexedDB, защото Moodle изтрива localStorage при всяко влизане. */
const saved = {
  values: {},
  box(mode, action) {
    return new Promise((done, fail) => {
      const opening = indexedDB.open('nbu-lekcii', 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore('kv');
      opening.onerror = () => fail(opening.error);
      opening.onsuccess = () => {
        const work = opening.result.transaction('kv', mode);
        const asked = action(work.objectStore('kv'));
        work.oncomplete = () => { done(asked.result); opening.result.close(); };
        work.onabort = () => fail(work.error);
      };
    });
  },
  async load() {
    try {
      const names = await this.box('readonly', (box) => box.getAllKeys()), values = await this.box('readonly', (box) => box.getAll());
      this.values = Object.fromEntries(names.map((name, i) => [name, values[i]]));
    } catch { /* без памет в браузъра просто не помним */ }
  },
  get(name) { return this.values[name]; },
  set(name, value) {
    this.values[name] = value;
    this.box('readwrite', (box) => (value == null ? box.delete(name) : box.put(value, name))).catch(() => {});
  },
};

const chosen = () => app.courses.filter((course) => !app.skip.has(course.id));
const maxSize = () => Number(saved.get('limit') ?? 0) * 1e6;
const extension = (name) => (/\.([^.\s]{1,5})$/.exec(name)?.[1] ?? 'файл').toUpperCase();


// ---------------------------------------------------------------- отваряне и вход

export async function open() {
  if (!Map.groupBy || !AbortSignal.any) throw new Error('браузърът е твърде стар, обнови го и опитай пак.');
  if (!dialog) await build();
  document.documentElement.style.overflow = 'hidden'; // страницата отдолу да не се превърта
  dialog.showModal();
}

async function build() {
  const fonts = [['Sofia Sans', 'sofia-sans'], ['Sofia Sans Condensed', 'sofia-sans-condensed']];
  const ranges = { cyrillic: 'U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116', latin: 'U+0000-00FF,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212' };
  for (const [family, file] of fonts) {
    for (const [part, unicodeRange] of Object.entries(ranges)) {
      document.fonts.add(new FontFace(family, `url(${new URL(`../fonts/${file}-${part}.woff2`, HERE)})`, { weight: '1 1000', unicodeRange }));
    }
  }
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'open' }); // стиловете на Moodle не влизат тук, а нашите не излизат
  const style = h('link', { rel: 'stylesheet', href: new URL('app.css', HERE) });
  const styled = new Promise((done, fail) => { style.onload = done; style.onerror = () => fail(new Error('Стиловете не се заредиха.')); });
  root.append(style);
  document.body.append(host);
  await styled;
  dialog = h('dialog', {
    lang: 'bg', 'aria-label': 'НБУ лекции', onclose: () => { document.documentElement.style.overflow = ''; },
  });
  root.append(dialog);
  addEventListener('beforeunload', (event) => { if (app.run) event.preventDefault(); });

  await saved.load();
  app.skip = new Set(saved.get('skip'));
  const key = saved.get('key');
  if (!key) return drawSignIn();
  drawWait('Свързва се с Moodle…');
  enter(Moodle.withKey(key)); // не го чакаме, за да се покаже прозорецът веднага
}

const closeButton = () => h('button', { class: 'icon', type: 'button', 'aria-label': 'Затвори и се върни в Moodle', title: 'Затвори', onclick: () => dialog.close() }, icon('close'));

function drawWait(text, ...more) {
  dialog.className = 'plain';
  fill(dialog, h('header', {}, h('b', { class: 'logo' }, 'НБУ лекции'), closeButton()),
    h('div', { class: 'center', tabindex: '-1', autofocus: '' }, h('p', { role: 'status' }, text), more));
}

/** Довършва влизането с ключ или с парола. */
async function enter(signingIn) {
  try {
    app.site = await signingIn;
    app.courses = await app.site.courses();
    app.folder = CAN_FOLDER ? saved.get('folder') : null;
  } catch (error) {
    if (error instanceof Expired) return signOut(error.message);
    if (!(error instanceof Problem)) console.error(error);
    const key = app.site?.key ?? saved.get('key');
    return drawWait(error instanceof Problem ? error.message : `Нещо се обърка: ${error.message}`, h('p', {}, h('button', {
      class: 'main', type: 'button', onclick: () => { drawWait('Свързва се с Moodle…'); enter(Moodle.withKey(key)); },
    }, 'Опитай пак')));
  }
  drawApp();
  await readCourses();
  if (!app.site || !saved.get('auto') || !app.folder) return;
  if (await app.folder.queryPermission({ mode: 'readwrite' }) === 'granted') {
    saveToFolder().catch(broke);
  } else {
    app.say = () => 'Натисни „Обнови папката“ и разреши достъпа при всяко посещение. После ще тръгва само.';
    drawBar();
  }
}

function signOut(message = '') {
  app.run?.stop.abort();
  for (const name of ['key', 'folder', 'auto', 'saved']) saved.set(name, null);
  Object.assign(app, { site: null, courses: [], read: new Map(), view: 'recent', query: [], folder: null, last: null, say: null });
  drawSignIn(message);
}

function drawSignIn(message = '') {
  const problem = h('p', { class: 'warn', role: 'alert' }, message);
  const button = h('button', { class: 'main' }, 'Влез');
  const form = h('form', {
    class: 'center signin',
    onsubmit: async (event) => {
      event.preventDefault();
      const { username, password, remember } = form.elements;
      problem.textContent = '';
      button.disabled = true;
      button.textContent = 'Влиза…';
      try {
        const site = await Moodle.signIn(username.value.trim(), password.value);
        if (remember.checked) saved.set('key', site.key);
        password.value = '';
        await enter(site);
      } catch (error) {
        if (!(error instanceof Problem)) console.error(error);
        problem.textContent = error instanceof Problem ? error.message : `Нещо се обърка: ${error.message}`;
        password.select();
      } finally {
        button.disabled = false;
        button.textContent = 'Влез';
      }
    },
  },
  h('h1', {}, 'Влез с профила си от Moodle'),
  h('p', { class: 'soft' }, 'Moodle дава списъка с материалите само срещу парола, затова я пишеш и тук. Тя отива направо в ', h('span', { class: 'whole' }, 'e-edu.nbu.bg'), ' и не се пази.'),
  h('label', {}, 'Потребителско име',
    h('input', { name: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true, autofocus: '', 'aria-describedby': 'who' }),
    h('small', { id: 'who' }, 'Факултетният номер с буквата отпред, например F99999')),
  h('label', {}, 'Парола', h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true })),
  h('label', { class: 'check' }, h('input', { name: 'remember', type: 'checkbox' }),
    h('span', {}, 'Запомни ме на този компютър', h('small', {}, 'Пази се ключ за достъп, а не паролата. Не го отмятай на чужд компютър.'))),
  problem, button);
  dialog.className = 'plain';
  fill(dialog, h('header', {}, h('b', { class: 'logo' }, 'НБУ лекции'), closeButton()), form);
  if (dialog.open) form.elements.username.focus();
}


// ---------------------------------------------------------------- четене на курсовете

async function readCourses() {
  app.site.found = {}; // и подробностите за дейностите да са пресни
  app.reading = Promise.all(app.courses.map(async (course) => {
    try {
      course.sections = await app.site.sections(course);
      app.read.set(course.id, index(course));
    } catch (error) {
      if (error instanceof Expired) throw error;
      if (!(error instanceof Problem)) console.error(error);
      app.read.set(course.id, { problem: error.message, files: [], entries: [] });
    }
    showRead(course);
  }));
  try {
    await app.reading;
    app.readAt = Date.now();
  } catch (error) {
    signOut(error.message);
  }
}

/** Всички файлове на курса и всичко, в което може да се търси. */
function index(course) {
  const files = new Map(), entries = [];
  const add = (file, section) => { if (!files.has(fileId(file.url))) files.set(fileId(file.url), { ...file, course, section }); };
  const read = (html, section) => {
    clean(html, (raw, image) => {
      const url = address(raw);
      if (url && !image && isFile(url)) add({ name: fileName(url), url, size: 0, changed: 0 }, section);
      return url;
    });
    return plain(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<(br|\/(p|div|li|h\d|td|tr))\b/gi, ' $&'));
  };
  const entry = (section, item, name, text) => entries.push({ course, section, item, text, hay: `${course.name} ${section?.name ?? ''} ${name} ${text}`.toLowerCase(), name: name.toLowerCase() });
  if (course.html) entry(null, null, '', read(course.html, null));
  for (const section of course.sections) {
    if (section.html) entry(section, null, section.name, read(section.html, section));
    for (const item of section.items) {
      for (const file of item.files) add({ ...file, title: item.files.length === 1 && item.kind === 'resource' ? item.name : '' }, section);
      const names = [item.name, ...item.files.map((file) => file.name), ...item.links.map((link) => link.name)].join(' ');
      entry(section, item, item.kind === 'label' ? '' : names, item.texts.map((text) => `${text.title} ${read(text.html, section)}`).join(' '));
    }
  }
  return { files: [...files.values()], entries };
}

let redraw;
function showRead(course) {
  if (metas?.has(course.id)) fill(metas.get(course.id), courseMeta(course));
  if (!app.run) drawTitle();
  if (app.view === course && !app.query.length) drawMain();
  else if (app.view === 'recent' || app.query.length) {
    const all = app.read.size === app.courses.length;
    clearTimeout(redraw);
    redraw = setTimeout(() => { if (all || !main.scrollTop) drawMain(); }, all ? 0 : 400);
  }
}

function courseMeta(course) {
  const read = app.read.get(course.id);
  if (!read) return ['чете се…'];
  if (read.problem) return [h('span', { class: 'warn' }, 'не се прочете')];
  const size = read.files.reduce((sum, file) => sum + file.size, 0);
  return [read.files.length ? count(read.files.length, 'файл', 'файла') : 'няма файлове', size ? ` · ${sizeText(size)}` : ''];
}


// ---------------------------------------------------------------- основен изглед

function drawApp() {
  dialog.className = '';
  const search = h('input', {
    type: 'search', placeholder: 'Търси във всички курсове', 'aria-label': 'Търси във всички курсове', autocomplete: 'off',
    oninput: () => {
      app.query = search.value.toLowerCase().split(/\s+/).filter(Boolean);
      dialog.classList.toggle('inside', app.query.length > 0);
      drawMain();
    },
  });
  nav = h('nav', { 'aria-label': 'Курсове' });
  main = h('main', { tabindex: '-1' });
  bar = h('footer');
  fill(dialog,
    h('header', {},
      h('b', { class: 'logo' }, 'НБУ лекции'), h('label', { class: 'search' }, icon('search'), search),
      h('span', { class: 'person' }, app.site.person), h('button', { class: 'quiet', type: 'button', onclick: () => signOut() }, 'Изход'), closeButton()),
    nav, main, bar);
  drawNav();
  drawMain();
  drawBar();
}

function show(view) {
  app.view = view;
  app.query = [];
  dialog.querySelector('input[type=search]').value = '';
  dialog.classList.add('inside'); // на телефон съдържанието застава на мястото на списъка
  for (const row of nav.querySelectorAll('[aria-current]')) row.removeAttribute('aria-current');
  nav.querySelector(`[data-view="${view.id ?? view}"]`)?.setAttribute('aria-current', 'true');
  drawMain();
  main.scrollTop = 0;
  main.focus({ preventScroll: true });
}

/** Семестърът според началната дата на курса в Moodle. */
function term({ start }) {
  if (!start) return 'Без начална дата';
  const date = new Date(start * 1000), year = date.getFullYear();
  return date.getMonth() >= 7 ? `Есенен семестър ${year}/${year + 1}` : `Пролетен семестър ${year - 1}/${year}`;
}

function drawNav() {
  metas = new Map();
  const terms = Map.groupBy([...app.courses].sort((a, b) => b.start - a.start), term);
  const row = (view, ...kids) => h('button', { class: 'open', type: 'button', 'data-view': view.id ?? view, 'aria-current': app.view === view && 'true', onclick: () => show(view) }, kids);

  const group = ([name, courses]) => {
    const boxes = [];
    const all = h('input', {
      type: 'checkbox', 'aria-label': `Избери всички от „${name}“`,
      onchange: () => { courses.forEach((course, i) => { boxes[i].checked = all.checked; pick(course, all.checked); }); sync(); },
    });
    const sync = () => {
      const on = boxes.filter((box) => box.checked).length;
      all.checked = on === boxes.length;
      all.indeterminate = on > 0 && on < boxes.length;
      drawBar();
    };
    const rows = courses.sort((a, b) => a.name.localeCompare(b.name, 'bg')).map((course) => {
      const box = h('input', { type: 'checkbox', checked: !app.skip.has(course.id), 'aria-label': `Избери „${course.name}“`, onchange: () => { pick(course, box.checked); sync(); } });
      const meta = h('small', {}, courseMeta(course));
      boxes.push(box);
      metas.set(course.id, meta);
      return h('li', {}, h('label', { class: 'pick' }, box), row(course, course.name, meta));
    });
    const section = h('section', {}, h('h2', {}, h('label', { class: 'pick' }, all), name), h('ul', {}, rows));
    if (bar.isConnected) sync();
    return section;
  };

  fill(nav, h('div', { class: 'first' }, row('recent', 'Последно качени')), [...terms].map(group));
}

function pick(course, on) {
  if (on) app.skip.delete(course.id); else app.skip.add(course.id);
  app.say = null;
  saved.set('skip', [...app.skip]);
}

function drawMain() {
  const view = app.query.length ? results() : app.view === 'recent' ? recent() : app.view === 'result' ? resultView() : courseView(app.view);
  const back = () => {
    if (app.query.length) show(app.view);
    dialog.classList.remove('inside');
  };
  fill(main, h('button', { class: 'back', type: 'button', onclick: back }, icon('back'), 'Курсове'), view);
}

const readingNote = () => app.read.size < app.courses.length
  && h('p', { class: 'soft', role: 'status' }, `Чете курсовете… ${app.read.size} от ${app.courses.length}`);


// ---------------------------------------------------------------- последно качени, търсене, курс

function dayName(stamp) {
  const day = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const date = new Date(stamp * 1000), ago = Math.round((day(new Date()) - day(date)) / 864e5);
  if (ago === 0) return 'Днес';
  if (ago === 1) return 'Вчера';
  return date.toLocaleDateString('bg', { day: 'numeric', month: 'long', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}

function recent() {
  if (!app.courses.length) return [h('h1', {}, 'Няма курсове'), h('p', { class: 'soft' }, 'В профила ти в Moodle още няма записани курсове.')];
  const files = [...app.read.values()].flatMap((read) => read.files).filter((file) => file.changed).sort((a, b) => b.changed - a.changed).slice(0, 100);
  const days = Map.groupBy(files, (file) => dayName(file.changed));
  return [
    h('h1', {}, 'Последно качени'), readingNote(),
    !files.length && app.read.size === app.courses.length && h('p', { class: 'soft' }, 'В курсовете ти още няма качени файлове.'),
    [...days].map(([day, list]) => h('section', {}, h('h2', {}, day), h('ul', { class: 'items' }, list.map((file) => h('li', {}, fileRow(file, { course: file.course })))))),
  ];
}

function courseView(course) {
  const read = app.read.get(course.id);
  const head = [
    h('h1', {}, course.name),
    h('p', { class: 'soft' }, h('a', { href: course.url, target: '_blank', rel: 'noopener' }, 'Отвори в Moodle'), ' · ', courseMeta(course)),
  ];
  if (!read) return head;
  if (read.problem) return [head, h('p', { class: 'warn' }, read.problem)];
  return [head, course.html && textView(course.html), course.sections.filter((s) => s.items.length || s.html).map((section) => h('section', {},
    h('h2', {}, section.name || 'Без заглавие'), section.html && textView(section.html),
    h('ul', { class: 'items' }, section.items.map((item) => itemView(item)))))];
}

const MAX_RESULTS = 100;

function results() {
  const words = app.query;
  const found = [...app.read.values()].flatMap((read) => read.entries).filter((entry) => words.every((word) => entry.hay.includes(word)));
  const inName = (entry) => words.some((word) => entry.name.includes(word));
  found.sort((a, b) => inName(b) - inName(a)); // първо съвпаденията в заглавия и имена на файлове
  return [
    h('h1', {}, found.length ? count(found.length, 'резултат', 'резултата') : 'Няма резултати'), readingNote(),
    !found.length && h('p', { class: 'soft' }, 'Опитай с по-кратка дума или с част от нея.'),
    h('ul', { class: 'items' }, found.slice(0, MAX_RESULTS).map((entry) => {
      const where = h('button', { class: 'where', type: 'button', onclick: () => show(entry.course) }, marked([entry.course.name, entry.section?.name].filter(Boolean).join(' › ')));
      const quote = excerpt(entry.text);
      if (!entry.item) return h('li', { class: 'item' }, h('div', { class: 'row' }, h('span', { class: 'type' }, 'Текст'), h('div', { class: 'name' }, where, quote)));
      return itemView(entry.item, { where, quote });
    })),
    found.length > MAX_RESULTS && h('p', { class: 'soft' }, `Показани са първите ${MAX_RESULTS}. Добави още дума, за да ги стесниш.`),
  ];
}

const finder = () => new RegExp(`(${app.query.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');

function marked(text) {
  if (!app.query.length) return [text];
  return text.split(finder()).map((part, i) => (i % 2 ? h('mark', {}, part) : part));
}

function excerpt(text) {
  const at = text.search(finder());
  if (at < 0) return null;
  const from = Math.max(0, at - 60), to = at + 140;
  return h('p', { class: 'quote' }, from ? '…' : '', marked(text.slice(from, to)), to < text.length ? '…' : '');
}


// ---------------------------------------------------------------- една дейност

/** where и quote се подават само при търсене: откъде е резултатът и откъс от текста вместо целия текст. */
function itemView(item, { where, quote } = {}) {
  const searching = Boolean(where);
  if (item.kind === 'label' && !searching) return h('li', { class: 'item' }, item.texts.map((text) => textView(text.html)));

  const dates = item.dates.map((date) => h('p', { class: 'date' }, `${date.label}: ${dateText(date.time)}`));
  const texts = item.texts.filter((text) => text.html);
  const length = texts.reduce((sum, text) => sum + text.html.length, 0);
  const show = () => texts.map((text) => [text.title && h('p', { class: 'author' }, text.title), textView(text.html)]);
  const folded = ['page', 'book', 'forum'].includes(item.kind) || length > 1200;
  const label = item.kind === 'forum' ? count(texts.length, 'съобщение', 'съобщения') : 'Покажи текста';
  const body = searching ? quote : texts.length > 0 && (folded ? h('details', {}, h('summary', {}, label), show()) : show());
  const problem = item.problem && h('p', { class: 'warn' }, `Не се прочете: ${item.problem}`);

  if (item.kind === 'resource' && item.files.length === 1) {
    return h('li', { class: 'item' }, fileRow({ ...item.files[0], title: item.name }, { where }), h('div', { class: 'under' }, dates, body, problem));
  }
  const link = item.links.length === 1 && item.links[0].name === item.name ? item.links[0].url : item.url;
  const files = searching && item.files.length > 5 ? item.files.filter((file) => finder().test(file.name)) : item.files;
  return h('li', { class: 'item' },
    h('div', { class: 'row' },
      h('span', { class: 'type' }, KINDS[item.kind] ?? item.kind),
      h('div', { class: 'name' }, item.kind !== 'label' && outside(link, item.name), where)),
    h('div', { class: 'under' }, dates, body,
      item.links.filter((other) => other.url !== link).map((other) => h('p', {}, outside(other.url, other.name))),
      files.map((file) => fileRow(file)), problem));
}

/** Линк, който се отваря в нов раздел. */
function outside(url, name) {
  const full = url && address(url);
  return full ? h('a', { href: full, target: '_blank', rel: 'noopener noreferrer' }, marked(name)) : h('span', {}, marked(name));
}

function fileRow(file, { course, where } = {}) {
  const label = file.title || [file.folder, file.name].filter(Boolean).join('/');
  const button = h('button', { class: 'file', type: 'button', title: file.name, onclick: () => openFile(file, button) }, marked(label));
  const get = h('button', { class: 'icon', type: 'button', 'aria-label': `Свали ${file.name}`, title: 'Свали', onclick: () => openFile(file, button, true) }, icon('get'));
  return h('div', { class: 'row' },
    h('span', { class: 'type own' }, extension(file.name)),
    h('div', { class: 'name' }, button, course ? h('button', { class: 'where', type: 'button', onclick: () => show(course) }, course.name) : where),
    h('span', { class: 'size' }, file.size ? sizeText(file.size) : ''), !course && h('span', { class: 'when' }, file.changed ? dateText(file.changed).slice(0, 10) : ''), get);
}

const INSIDE = new IntersectionObserver((seen) => { // картинките се свалят чак когато се покажат
  for (const { target, isIntersecting } of seen) {
    if (!isIntersecting) continue;
    INSIDE.unobserve(target);
    app.site?.blob(target.dataset.src, viewType(fileName(target.dataset.src)) ?? 'image/png')
      .then((blob) => { target.src = URL.createObjectURL(blob); }, () => { target.alt ||= 'Картинката не се зареди'; });
  }
});

function textView(html) {
  const box = document.importNode(clean(html, address), true);
  box.className = 'text';
  for (const image of box.querySelectorAll('img')) {
    image.referrerPolicy = 'no-referrer';
    const src = image.getAttribute('src');
    if (!isFile(src)) continue;
    image.removeAttribute('src');
    image.dataset.src = src;
    INSIDE.observe(image);
  }
  for (const a of box.querySelectorAll('a[href]')) {
    const url = a.getAttribute('href');
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    if (!isFile(url)) continue;
    a.href = siteUrl(url);
    a.addEventListener('click', (event) => { event.preventDefault(); openFile({ name: fileName(url), url }, a); });
  }
  return box;
}


// ---------------------------------------------------------------- отваряне на един файл

// Само видове, които не могат да изпълняват код. Всичко друго се сваля.
const VIEW = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav',
};
const TEXT = new Set('txt csv md log py java c h cpp hpp cs sql r m asm pas'.split(' '));
const viewType = (name) => VIEW[extension(name).toLowerCase()];
const canView = (type) => type && (type !== VIEW.pdf || navigator.pdfViewerEnabled);

async function openFile(file, button, download = false) {
  if (button.getAttribute('aria-busy')) return;
  const type = viewType(file.name), text = TEXT.has(extension(file.name).toLowerCase());
  const tab = !download && (canView(type) || text) ? window.open('', '_blank') : null; // веднага, иначе браузърът ще го спре
  if (tab) {
    tab.document.title = file.name;
    tab.document.body.textContent = 'Отваря се…';
  }
  button.setAttribute('aria-busy', 'true');
  try {
    let blob = await app.site.blob(file.url, type);
    if (text) blob = new Blob([blob], { type: `text/plain;charset=${await charset(blob)}` });
    const url = URL.createObjectURL(blob);
    if (tab) tab.location.replace(url); else give(url, file.name);
  } catch (error) {
    tab?.close();
    if (error instanceof Expired) return signOut(error.message);
    if (!(error instanceof Problem)) console.error(error);
    button.closest('.row, .text').append(h('p', { class: 'warn', role: 'alert' }, `„${file.name}“ не се отвори: ${error instanceof Problem ? error.message : 'свалянето прекъсна, опитай пак.'}`));
  } finally {
    button.removeAttribute('aria-busy');
  }
}

/** По-старите текстови файлове често са с кирилица от Windows. */
async function charset(blob) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer());
    return 'utf-8';
  } catch {
    return 'windows-1251';
  }
}

function give(url, name) {
  const a = h('a', { href: url, download: name });
  dialog.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}


// ---------------------------------------------------------------- записване

const allowed = async (handle) => {
  const mode = { mode: 'readwrite' };
  return await handle.queryPermission(mode) === 'granted' || await handle.requestPermission(mode) === 'granted';
};

async function pickFolder() {
  let handle;
  try {
    handle = await showDirectoryPicker({ id: 'nbu-lekcii', mode: 'readwrite', startIn: 'documents' });
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
    app.say = () => 'Няма избрана папка. Направи нова, например в „Документи“ (самите тях браузърът не дава), избери я и разреши промените.';
    drawBar();
    return;
  }
  // В папка с други неща правим своя, за да не ги смесим.
  const names = [];
  for await (const name of handle.keys()) names.push(name);
  if (names.length && !names.includes('.nbu-lekcii.json')) handle = await handle.getDirectoryHandle(FOLDER, { create: true });
  app.folder = handle;
  saved.set('folder', handle);
  saved.set('saved', null);
  await saveToFolder();
}

async function saveToFolder() {
  if (!await allowed(app.folder)) return;
  await run(new Folder(app.folder));
}

async function saveToZip() {
  const zip = new Zip();
  const result = await run(zip);
  if (result && !result.stopped) give(URL.createObjectURL(zip.blob()), `${FOLDER} ${new Date().toLocaleDateString('sv')}.zip`);
}

async function run(target) {
  if (app.run) return null;
  const stop = new AbortController();
  app.run = { stop, note: 'Проверява за нови файлове…' };
  drawBar();
  const awake = await navigator.wakeLock?.request('screen').catch(() => null); // да не заспи по средата
  let result;
  try {
    if (Date.now() - app.readAt > 5 * 60_000) await readCourses(); // отворено е отдавна, може вече да има ново
    else await app.reading;
    const courses = chosen();
    result = await save(app.site, courses.filter((course) => course.sections), target, {
      maxSize: maxSize(), signal: stop.signal, onProgress: (status) => { app.run.status = status; drawProgress(); },
    });
    for (const course of courses) {
      const { problem } = app.read.get(course.id) ?? {};
      if (problem) result.problems.push({ path: course.name, why: problem, kind: 'Курс' });
    }
  } catch (error) {
    console.error(error);
    result = { added: [], updated: [], skipped: [], problems: [], stopped: `Нещо се обърка: ${error.message}` };
  } finally {
    app.run = null;
    awake?.release();
  }
  if (result.expired) { signOut(result.stopped); return null; }
  if (!app.site) return null; // излязло се е от профила междувременно
  app.last = { ...result, zip: target instanceof Zip };
  app.say = summary;
  if (target instanceof Folder && !result.stopped) saved.set('saved', Date.now() / 1000);
  drawBar();
  if (app.view === 'result') drawMain();
  return result;
}

/** Най-важното изречение долу: какво ще се запише или какво стана току-що. */
function drawTitle() {
  fill(bar.querySelector('b'), app.say ? app.say() : totals());
}

function totals() {
  const courses = chosen(), max = maxSize(), known = `${count(courses.length, 'курс', 'курса')}`;
  if (app.read.size < app.courses.length) return `${known} · чете се…`;
  const files = courses.flatMap((course) => app.read.get(course.id).files).filter((file) => !max || file.size <= max);
  return `${known} · ${count(files.length, 'файл', 'файла')} · ${sizeText(files.reduce((sum, file) => sum + file.size, 0))}`;
}

function drawBar() {
  if (!bar) return;
  if (app.run) {
    fill(bar,
      h('progress', { max: '1', value: '0', 'aria-label': 'Записване' }),
      h('div', { class: 'say' }, h('b', { role: 'status' }, app.run.note), h('small', {})),
      h('button', { type: 'button', onclick: () => app.run?.stop.abort() }, 'Спри'));
    return;
  }
  const when = saved.get('saved');
  const limit = h('select', { 'aria-label': 'Кои файлове', onchange: () => { saved.set('limit', Number(limit.value)); app.say = null; drawTitle(); } },
    LIMITS.map(([value, name]) => h('option', { value, selected: value === String(saved.get('limit') ?? 0) }, name)));
  const auto = app.folder && h('label', { class: 'check' },
    h('input', { type: 'checkbox', checked: Boolean(saved.get('auto')), onchange: (event) => saved.set('auto', event.target.checked || null) }), 'обновявай сам при отваряне');
  const button = (name, action, kind) => h('button', { class: kind, type: 'button', disabled: !chosen().length, onclick: () => action().catch(broke) }, name);
  fill(bar,
    h('div', { class: 'say' },
      h('b', { role: 'status' }),
      h('small', {}, app.folder ? [`Папка „${app.folder.name}“${when ? `, обновена на ${dateText(when)}` : ''}`, ' · ', auto, ' · '] : '', limit)),
    app.folder ? [button('Друга папка', pickFolder), button('ZIP', saveToZip), button('Обнови папката', saveToFolder, 'main')]
      : CAN_FOLDER ? [button('Свали като ZIP', saveToZip), button('Запази в папка', pickFolder, 'main')] : button('Свали като ZIP', saveToZip, 'main'));
  drawTitle();
}

function broke(error) {
  console.error(error);
  app.last = { added: [], updated: [], skipped: [], problems: [], stopped: `Нещо се обърка: ${error.message}` };
  app.say = summary;
  drawBar();
}

let painting;
function drawProgress() {
  painting ??= requestAnimationFrame(() => {
    painting = null;
    const { status } = app.run ?? {};
    if (!status?.allFiles) return;
    const [progress, note, small] = ['progress', 'b', 'small'].map((name) => bar.querySelector(name));
    if (!progress) return;
    progress.value = Math.min(1, status.allBytes ? status.bytes / status.allBytes : status.files / status.allFiles);
    note.textContent = status.name;
    small.textContent = `${status.files} от ${count(status.allFiles, 'файл', 'файла')} · ${sizeText(status.bytes)} от ${sizeText(Math.max(status.allBytes, status.bytes))}`;
  });
}

function news({ added, updated }) {
  return [added.length && count(added.length, 'нов файл', 'нови файла'), updated.length && count(updated.length, 'обновен', 'обновени')].filter(Boolean).join(' и ');
}

function summary() {
  const { last } = app;
  const fresh = news(last), bad = last.problems.length;
  const text = last.stopped ? [last.stopped, fresh && ` Записани са ${fresh}, следващия път продължава оттам.`]
    : fresh ? `Готово: ${fresh}.` : 'Няма нищо ново, всичко вече е записано.';
  const more = (fresh || bad || last.skipped.length > 0) && h('button', { class: 'link', type: 'button', onclick: () => show('result') }, bad ? `Виж (${count(bad, 'проблем', 'проблема')})` : 'Виж');
  return [text, ' ', more];
}

function resultView() {
  const { added, updated, skipped, problems, stopped, zip } = app.last;
  const place = (path) => path.split('/').slice(0, -1).join(' › ');
  const list = (title, files, row) => files.length > 0 && h('section', {}, h('h2', {}, title), h('ul', { class: 'items' }, files.map((file) => h('li', { class: 'item' }, row(file)))));
  const line = (file, note) => h('div', { class: 'row' }, h('span', { class: file.kind ? 'type' : 'type own' }, file.kind ?? extension(file.path)),
    h('div', { class: 'name' }, h('span', {}, file.path.split('/').at(-1)), h('small', {}, place(file.path)), note));
  const files = (list) => list.filter((file) => !file.path.includes('/картинки/'));
  return [
    h('h1', {}, stopped ? 'Записването спря' : 'Записано'),
    h('p', { class: 'soft' }, stopped || (zip ? 'ZIP файлът е при изтеглените файлове.' : `Отвори „${INDEX}“ в папката, за да разглеждаш всичко и без интернет.`)),
    list('Проблеми', problems, (file) => line(file, h('small', { class: 'warn' }, file.why))),
    list('Нови файлове', files(added), (file) => line(file)),
    list('Обновени файлове', files(updated), (file) => line(file)),
    list('Прескочени заради големината', skipped, (file) => line(file, h('small', {}, sizeText(file.size)))),
  ];
}


window.nbuLekcii = open; // следващите натискания на отметката само го показват отново
open().catch((error) => { console.error(error); alert(`НБУ лекции не се отвори: ${error.message}`); });
