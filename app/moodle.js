// Чете курсовете през мобилния достъп на Moodle – същия, който ползва официалното приложение.
// Работи само когато страницата е отворена върху самия сайт: браузърът не дава файловете му на чужди адреси.

export const SITE = 'https://e-edu.nbu.bg';
const SERVICE = 'moodle_mobile_app';

/** Очаквана грешка – текстът ѝ се показва направо на потребителя. */
export class Problem extends Error {}
export class Expired extends Problem {
  constructor() { super('Влизането вече не важи. Влез отново.'); }
}

function moodleError({ errorcode, error, message }) {
  if (errorcode === 'invalidtoken') return new Expired();
  // Въпреки името си идва и с валиден ключ: курсът или дейността са скрити или още не са отворени за теб.
  if (errorcode === 'requireloginerror') return new Problem('Moodle още не ти дава достъп до това.');
  if (errorcode === 'invalidlogin') return new Problem('Грешно потребителско име или парола.');
  if (['usernotfullysetup', 'sitepolicynotagreed'].includes(errorcode)) {
    return new Problem('Moodle иска първо да довършиш профила си. Влез веднъж по обичайния начин и опитай пак.');
  }
  return new Problem(error || message || errorcode);
}


// ---------------------------------------------------------------- мрежа

/** Пуска най-много max задачи наведнъж. */
export function limiter(max) {
  let running = 0;
  const waiting = [];
  return async (job) => {
    if (running < max) running++;
    else await new Promise((go) => waiting.push(go));
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next(); else running--;
    }
  };
}

const turn = limiter(4); // повече едновременни заявки само биха натоварили сървъра

const pause = (ms, signal) => new Promise((done, fail) => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); fail(signal.reason); }, { once: true });
});

/** Заявка с повторни опити при временен проблем. read чете тялото, така че и прекъсване в него води до нов опит. */
export async function request(url, { body, headers, signal, read = (answer) => answer } = {}) {
  for (let attempt = 0; ; attempt++) {
    let why = 'Няма връзка с Moodle. Провери интернета си и опитай пак.';
    try {
      const answer = await fetch(url, { method: body ? 'POST' : 'GET', body, headers, signal, cache: 'no-store', credentials: 'omit' });
      if (answer.ok || answer.status === 304) return await read(answer);
      why = answer.status === 404 ? 'липсва на сървъра' : `сървърът отговаря с грешка ${answer.status}`;
      if (answer.status < 500 && answer.status !== 429) throw new Problem(why);
    } catch (error) {
      if (error instanceof Problem || signal?.aborted) throw error;
    }
    if (attempt === 3) throw new Problem(why);
    await pause(1000 * 2 ** attempt, signal);
  }
}

/** Праща данни и чете отговора като JSON. */
async function ask(url, body) {
  const text = await request(url, { body, read: (answer) => answer.text() });
  try {
    return JSON.parse(text);
  } catch {
    throw new Problem('Moodle отговори с нещо неочаквано. Може би в момента го поддържат, опитай по-късно.');
  }
}


// ---------------------------------------------------------------- текст и HTML

const inert = document.implementation.createHTMLDocument(''); // тук нищо не се изпълнява и не се зарежда
const decoder = inert.createElement('textarea');

/** Име без етикети и HTML кодове. */
export function plain(text) {
  decoder.innerHTML = (text ?? '').replace(/<[^>]*>/g, '');
  return decoder.value.split(/\s+/).filter(Boolean).join(' ');
}

const words = (text) => new Set(text.split(/\s+/));
const KEEP = words(`a abbr address article audio b big blockquote br caption center cite code col colgroup dd del details div dl dt em
  figcaption figure font h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp section small source span strike strong
  sub summary sup table tbody td tfoot th thead time tr track tt u ul var video wbr`);
const DROP = words('script style noscript template form input button select textarea head title svg');
const FRAME = words('iframe embed object');
const ATTRS = words('alt title colspan rowspan width height start type datetime');
const LOOKS = words('controls style color align'); // само за записаните страници: в интерфейса важат неговите цветове

/**
 * Построява чисто копие на чужд HTML – само с познати етикети и атрибути, без скриптове и форми.
 * Всеки адрес минава през link(адрес, е_ли_картинка). Ако върне null, адресът отпада, а текстът остава.
 */
export function clean(source, link, { looks = false } = {}) {
  const visit = (from, to) => {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) to.append(node.data);
      if (node.nodeType !== Node.ELEMENT_NODE || DROP.has(node.localName)) continue;
      const tag = node.localName;
      const src = node.getAttribute('src') || node.getAttribute('data');
      const media = (tag === 'video' || tag === 'audio' || tag === 'source') && !looks;
      if ((FRAME.has(tag) || media) && src) {
        const url = link(src, false);
        if (!url) continue;
        const a = inert.createElement('a'); // вградено видео, презентация и други подобни стават линк
        a.setAttribute('href', url);
        a.append(decode(url));
        to.append(a);
        continue;
      }
      if (!KEEP.has(tag) || media) {
        visit(node, to);
        continue;
      }
      const copy = inert.createElement(tag);
      for (const { name, value } of node.attributes) {
        if (ATTRS.has(name) || (looks && LOOKS.has(name))) copy.setAttribute(name, value);
      }
      for (const name of ['href', 'src', 'poster']) {
        const url = node.getAttribute(name) && link(node.getAttribute(name), tag === 'img' || name === 'poster');
        if (url) copy.setAttribute(name, url);
      }
      if (tag === 'img' && !copy.hasAttribute('src')) continue;
      visit(node, copy);
      to.append(copy);
    }
  };
  const out = inert.createElement('div');
  if (source) visit(new DOMParser().parseFromString(source, 'text/html').body, out);
  return out;
}

/** Пълен адрес, или null, ако не е за отваряне (javascript: и подобни). */
export function address(url) {
  try {
    const full = new URL(url, SITE + '/');
    return /^(https?|mailto|tel):$/.test(full.protocol) || full.href.startsWith('data:image/') ? full.href : null;
  } catch {
    return null;
  }
}


// ---------------------------------------------------------------- файлове

function decode(text) {
  return text.replace(/(%[0-9a-f]{2})+/gi, (part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
}

/** Файл точно от този Moodle ли е. Само на такива адреси може да пращаме ключа. */
export const isFile = (url) => url.startsWith(SITE + '/') && url.includes('pluginfile.php');

/** Адрес, който се отваря с обикновен вход в Moodle, без ключ. */
export const siteUrl = (url) => url.replace(`${SITE}/webservice/pluginfile.php/`, `${SITE}/pluginfile.php/`);

/** Пътят на файла вътре в Moodle: контекст/модул/област/.../име. */
function filePath(url) {
  const { pathname, searchParams } = new URL(url);
  const path = searchParams.get('file') || decode(pathname.slice(pathname.indexOf('pluginfile.php') + 14));
  return path.replace(/^\/?([0-9a-f]{32}\/)?/, '');
}

/** Постоянен идентификатор. Номерът на редакцията в адреса се сменя при всяка промяна, затова отпада. */
export const fileId = (url) => filePath(url).replace(/^(\d+\/mod_(?:resource|folder|page)\/content)\/\d+\//, '$1/');

export const fileName = (url) => filePath(url).split('/').at(-1);

const newFile = (url, name, folder, size, changed) =>
  ({ name: name || fileName(url), url, folder: (folder ?? '').replace(/^\/|\/$/g, ''), size: size || 0, changed: changed || 0 });


// ---------------------------------------------------------------- Moodle

export const KINDS = {
  resource: 'Файл', folder: 'Папка', url: 'Линк', page: 'Страница', book: 'Книга', assign: 'Задание', forum: 'Форум', quiz: 'Тест',
  bigbluebuttonbn: 'Виртуална зала', lesson: 'Урок', h5pactivity: 'H5P', hvp: 'H5P', scorm: 'SCORM', glossary: 'Речник', wiki: 'Уики',
  data: 'База данни', choice: 'Избор', feedback: 'Анкета', survey: 'Анкета', chat: 'Чат', lti: 'Външен инструмент',
  workshop: 'Работилница', attendance: 'Присъствие', imscp: 'IMS пакет', label: '',
};

// Вид дейност: ключът, под който Moodle връща подробностите за нея.
const DETAILS = {
  resource: 'resources', folder: 'folders', url: 'urls', page: 'pages', book: 'books', forum: 'forums', quiz: 'quizzes', lesson: 'lessons',
  bigbluebuttonbn: 'bigbluebuttonbns', h5pactivity: 'h5pactivities', scorm: 'scorms', glossary: 'glossaries', wiki: 'wikis',
  data: 'databases', choice: 'choices', feedback: 'feedbacks', workshop: 'workshops', lti: 'ltis', chat: 'chats', survey: 'surveys',
};

const DATES = {
  allowsubmissionsfromdate: 'Предаване от', duedate: 'Краен срок', cutoffdate: 'Приема се до', timeopen: 'Отваря се', timeclose: 'Затваря се',
};

export class Moodle {
  /** Сменя името и паролата за ключ. Паролата не се пази никъде. */
  static async signIn(username, password) {
    const answer = await ask(`${SITE}/login/token.php`, new URLSearchParams({ username, password, service: SERVICE }));
    if (!answer.token) throw moodleError(answer);
    return Moodle.withKey(answer.token);
  }

  static async withKey(key) {
    const site = new Moodle();
    site.key = key;
    const info = await site.call('core_webservice_get_site_info');
    site.user = info.userid;
    site.person = plain(info.fullname);
    site.functions = new Set((info.functions ?? []).map((f) => f.name));
    return site;
  }

  async call(name, params = {}) {
    const body = new URLSearchParams({
      wstoken: this.key, wsfunction: name, moodlewsrestformat: 'json', moodlewssettingfilter: 'true', moodlewssettingfileurl: 'true',
    });
    for (const [key, value] of Object.entries(params)) {
      if (Array.isArray(value)) value.forEach((v, i) => body.append(`${key}[${i}]`, v));
      else body.append(key, value);
    }
    const answer = await turn(() => ask(`${SITE}/webservice/rest/server.php`, body));
    if (answer?.exception) throw moodleError(answer);
    return answer;
  }

  /** Адрес за сваляне. Ключът се добавя само към файлове от самия Moodle. */
  fileUrl(url) {
    if (!isFile(url)) return url;
    const direct = url.replace(/\/(?:webservice\/pluginfile|tokenpluginfile|pluginfile)\.php(\/[0-9a-f]{32}(?=\/))?/, '/webservice/pluginfile.php');
    return `${direct}${direct.includes('?') ? '&' : '?'}token=${this.key}`;
  }

  /** Отваря файл. known е SHA-1 на копието, което вече имаме: ако е същото, връща null. */
  async openFile(url, { known, signal } = {}) {
    const answer = await request(this.fileUrl(url), { headers: known ? { 'If-None-Match': `"${known}"` } : undefined, signal });
    if (answer.status === 304) return null;
    const type = answer.headers.get('content-type') ?? '';
    if (type.startsWith('application/json') && !/\.json$/i.test(fileName(url))) throw moodleError(await answer.json());
    if (type.startsWith('text/html') && !/\.html?$/i.test(fileName(url))) throw new Problem('вместо файла идва уеб страница');
    return answer;
  }

  /** Целият файл в паметта – за преглед и за картинките в текстовете. */
  async blob(url, type) {
    return turn(async () => new Blob([await (await this.openFile(url)).arrayBuffer()], { type }));
  }

  async courses() {
    const list = await this.call('core_enrol_get_users_courses', { userid: this.user });
    this.ids = list.map((c) => c.id);
    this.found = {};
    return list.map((c) => ({
      id: c.id, name: plain(c.fullname), code: plain(c.shortname), html: c.summary || '', url: `${SITE}/course/view.php?id=${c.id}`, start: c.startdate || 0,
    }));
  }

  /** Подробности за всички дейности от даден вид, с една заявка за всички курсове. */
  details(kind) {
    this.found[kind] ??= (async () => {
      const name = `mod_${kind}_get_${DETAILS[kind]}_by_courses`;
      try {
        if (kind === 'assign') {
          const { courses } = await this.call('mod_assign_get_assignments', { courseids: this.ids });
          return new Map(courses.flatMap((c) => c.assignments).map((a) => [a.cmid, a]));
        }
        if (!DETAILS[kind] || !this.functions.has(name)) return new Map();
        const answer = await this.call(name, { courseids: this.ids });
        const rows = Array.isArray(answer) ? answer : answer[DETAILS[kind]] ?? [];
        return new Map(rows.map((row) => [row.coursemodule ?? row.cmid, row]));
      } catch (error) {
        if (error instanceof Expired) throw error;
        if (!(error instanceof Problem)) console.error(error);
        return new Map(); // основното идва от core_course_get_contents, тук са само допълненията
      }
    })();
    return this.found[kind];
  }

  async sections(course) {
    const sections = await this.call('core_course_get_contents', { courseid: course.id });
    return Promise.all(sections.map(async (section) => ({
      id: section.id, number: section.section ?? 0, name: plain(section.name), html: section.summary || '',
      items: await Promise.all(section.modules
        .filter((module) => module.modname !== 'subsection') // съдържанието ѝ идва като отделна секция
        .map((module) => this.item(module))),
    })));
  }

  async item(module) {
    const item = {
      id: module.id, kind: module.modname, name: plain(module.name), url: module.url || '', dates: [], links: [], files: [],
      texts: module.description ? [{ title: '', html: module.description }] : [],
    };
    try {
      await this.fill(item, module);
    } catch (error) {
      if (error instanceof Expired) throw error;
      if (!(error instanceof Problem)) console.error(error); // непозната дейност да не спира останалите
      item.problem = error instanceof Problem ? error.message : 'неочаквани данни от Moodle';
    }
    return item;
  }

  async fill(item, module) {
    const { kind } = item;
    const contents = module.contents ?? [];
    const details = (await this.details(kind)).get(item.id) ?? {};
    if (details.intro && kind !== 'label') item.texts = [{ title: '', html: details.intro }];
    item.dates = Object.entries(DATES).filter(([key]) => details[key]).map(([key, label]) => ({ label, time: details[key] }));
    if (!item.dates.length) item.dates = (module.dates ?? []).map((d) => ({ label: d.label.replace(/[: ]+$/, ''), time: d.timestamp }));
    for (const f of details.introattachments ?? []) this.attach(item, f);

    if (kind === 'page' && details.content) item.texts.push({ title: '', html: details.content });
    else if (kind === 'page' || kind === 'book') await this.chapters(item, contents);
    else if (kind === 'forum') { if (details.numdiscussions !== 0) await this.forum(item, module.instance); }
    else if (kind === 'bigbluebuttonbn') await this.recordings(item, module.instance);
    else {
      for (const c of contents) {
        if (c.type === 'file') this.attach(item, c);
        else if (c.type === 'url') item.links.push({ name: item.name, url: c.fileurl });
      }
    }
  }

  attach(item, f) {
    const url = f.fileurl ?? f.url;
    if (!url) return;
    if (isFile(url)) item.files.push(newFile(url, f.filename, f.filepath, f.filesize, f.timemodified));
    else item.links.push({ name: f.filename, url }); // файл в чужд сайт, например Google Drive
  }

  /** Страниците и главите идват като index.html, чиито картинки сочат към съседни файлове. */
  async chapters(item, contents) {
    const files = contents.filter((c) => c.type === 'file');
    const near = new Map(files.map((c) => [c.filepath + c.filename, c.fileurl]));
    const pages = files.filter((c) => c.filename === 'index.html');
    item.texts.push(...await Promise.all(pages.map(async (page) => {
      const html = await turn(() => this.openFile(page.fileurl).then((r) => r.text()));
      return { title: '', html: clean(html, (url) => near.get(page.filepath + decode(url)) ?? address(url), { looks: true }).innerHTML };
    })));
  }

  async forum(item, forum) {
    const plainName = 'mod_forum_get_forum_discussions';
    const name = this.functions.has(plainName) ? plainName : `${plainName}_paginated`; // преди Moodle 3.7
    for (let page = 0, size = 50; ; page++) {
      const { discussions } = await this.call(name, { forumid: forum, page, perpage: size });
      const threads = await Promise.all(discussions.map((d) => (Number(d.numreplies) ? this.posts(d.discussion) : [d])));
      for (const post of threads.flat()) {
        const author = typeof post.author === 'object' ? post.author?.fullname : post.userfullname;
        const title = [plain(post.subject), plain(author), dateText(post.timecreated ?? post.created)].filter(Boolean).join(' · ');
        item.texts.push({ title, html: post.message || '' });
        for (const f of Array.isArray(post.attachments) ? post.attachments : []) this.attach(item, f);
      }
      if (discussions.length < size) return;
    }
  }

  async posts(discussion) {
    const newer = 'mod_forum_get_discussion_posts';
    const name = this.functions.has(newer) ? newer : 'mod_forum_get_forum_discussion_posts';
    return (await this.call(name, { discussionid: discussion, sortby: 'created', sortdirection: 'ASC' })).posts;
  }

  /** Записите от BigBlueButton се добавят като линкове – отварят се в браузъра. */
  async recordings(item, instance) {
    const name = 'mod_bigbluebuttonbn_get_recordings';
    if (!this.functions.has(name)) return;
    const { tabledata } = await this.call(name, { bigbluebuttonbnid: instance, tools: '' });
    for (const row of JSON.parse(tabledata?.data || '[]')) {
      for (const a of clean(row.playback, address).querySelectorAll('a[href]')) {
        const title = [`Запис: ${plain(row.recording)}`, dateText(Number(row.date) / 1000), a.textContent.trim()].filter(Boolean).join(' · ');
        item.links.push({ name: title, url: a.getAttribute('href') });
      }
    }
  }
}


// ---------------------------------------------------------------- числа и дати

const two = (n) => String(n).padStart(2, '0');

export function dateText(stamp) {
  if (!stamp) return '';
  const d = new Date(stamp * 1000);
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function sizeText(size) {
  let unit = 'B';
  for (const next of ['KB', 'MB', 'GB']) {
    if (size < 1000) break;
    size /= 1000;
    unit = next;
  }
  return `${size.toLocaleString('bg', { maximumFractionDigits: size < 10 && unit !== 'B' ? 1 : 0 })} ${unit}`;
}

export const count = (n, one, many) => `${n.toLocaleString('bg')} ${n === 1 ? one : many}`;
