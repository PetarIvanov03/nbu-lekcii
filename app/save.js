// Записва курсовете в папка на компютъра или в един ZIP файл.
// Имената, подредбата и списъкът .nbu-lekcii.json са същите като на скрипта nbu_lekcii.py, затова една папка може да се
// обновява и от двата.

import { Expired, KINDS, Problem, address, clean, count, dateText, fileId, fileName, isFile, limiter, siteUrl, sizeText } from './moodle.js';

export const INDEX = 'Съдържание.html';
const IMAGES = 'картинки';
const STATE = '.nbu-lekcii.json';


// ---------------------------------------------------------------- имена

function splitExt(name) {
  const dot = name.lastIndexOf('.');
  return /[^.]/.test(name.slice(0, Math.max(dot, 0))) ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

const trim = (text, ends) => text.replace(new RegExp(`^${ends}+|${ends}+$`, 'g'), '');

/** Име, което може да се запише и в Windows, и в macOS. \p{Cf} са невидимите знаци. */
export function safe(name, limit) {
  name = name.normalize('NFC').replace(/\s*:\s*/g, ' - ').replace(/[/\\|]/g, '-').replace(/[<>"?*\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  let [stem, ext] = splitExt(name);
  if ([...ext].length > 10 || ext.includes(' ')) [stem, ext] = [name, '']; // това не е разширение, а точка в заглавието
  name = trim([...stem].slice(0, Math.max(8, limit - [...ext].length)).join(''), '[ .]') + ext.replace(/[ .]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) name = `_${name}`;
  return name || 'без име';
}


// ---------------------------------------------------------------- SHA-1 и CRC-32 на части, за да не държим цели видеа в паметта

export class Sha1 {
  constructor() {
    this.h = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
    this.w = new Int32Array(80);
    this.rest = new Uint8Array(64);
    this.size = 0;
  }

  update(bytes) {
    let used = this.size % 64;
    this.size += bytes.length;
    let from = 0;
    if (used) {
      from = Math.min(64 - used, bytes.length);
      this.rest.set(bytes.subarray(0, from), used);
      used += from;
      if (used < 64) return;
      this.block(this.rest, 0);
    }
    for (; from + 64 <= bytes.length; from += 64) this.block(bytes, from);
    this.rest.set(bytes.subarray(from));
  }

  block(bytes, at) {
    const { h, w } = this;
    for (let i = 0; i < 16; i++, at += 4) w[i] = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? ((b & c) | (~b & d)) + 0x5a827999
        : i < 40 ? (b ^ c ^ d) + 0x6ed9eba1
          : i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc
            : (b ^ c ^ d) + 0xca62c1d6;
      const next = (((a << 5) | (a >>> 27)) + f + e + w[i]) | 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = next;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
  }

  hex() {
    const { size } = this;
    const tail = new Uint8Array(((size % 64) < 56 ? 64 : 128) - (size % 64));
    tail[0] = 0x80;
    const view = new DataView(tail.buffer);
    view.setUint32(tail.length - 8, Math.floor(size / 0x20000000));
    view.setUint32(tail.length - 4, (size * 8) >>> 0);
    this.update(tail);
    return [...this.h].map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
  }
}

async function sha1Of(blob) {
  const sha = new Sha1();
  for await (const chunk of chunks(blob.stream())) sha.update(chunk);
  return sha.hex();
}

const CRC = Int32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});

function crc32(bytes, crc) {
  for (let i = 0; i < bytes.length; i++) crc = CRC[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return crc;
}

/** Парчетата на един поток. Ако за минута не дойде нищо, се отказва. */
async function* chunks(stream) {
  const reader = stream.getReader();
  try {
    for (;;) {
      let timer;
      const late = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('няма данни от минута')), 60_000); });
      const { done, value } = await Promise.race([reader.read(), late]).finally(() => clearTimeout(timer));
      if (done) return;
      yield value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}


// ---------------------------------------------------------------- къде се записва

const splitPath = (path) => [path.slice(0, Math.max(path.lastIndexOf('/'), 0)), path.slice(path.lastIndexOf('/') + 1)];

/** Папка на компютъра, през File System Access API (Chrome и Edge). */
export class Folder {
  constructor(handle) {
    this.dirs = new Map([['', handle]]);
  }

  async dir(path, create) {
    if (!this.dirs.has(path)) {
      const [up, name] = splitPath(path);
      this.dirs.set(path, await (await this.dir(up, create)).getDirectoryHandle(name, { create }));
    }
    return this.dirs.get(path);
  }

  /** Файлът, или null, ако го няма. */
  async read(path) {
    const [dir, name] = splitPath(path);
    try {
      return await (await (await this.dir(dir, false)).getFileHandle(name)).getFile();
    } catch (error) {
      if (error.name === 'NotFoundError' || error.name === 'TypeMismatchError') return null;
      throw error;
    }
  }

  /** Отваря файл за писане. Старото му съдържание се сменя чак при close(), а при abort() остава. */
  async create(path) {
    const [dir, name] = splitPath(path);
    const parent = await this.dir(dir, true);
    const before = await this.read(path);
    const out = await (await parent.getFileHandle(name, { create: true })).createWritable();
    const abort = async () => {
      await out.abort().catch(() => {});
      if (!before) await parent.removeEntry(name).catch(() => {});
    };
    return { write: (chunk) => out.write(chunk), close: () => out.close(), abort };
  }
}

/** Същото, но в един ZIP файл в паметта, за браузъри без достъп до папки. Без компресия: лекциите вече са компресирани. */
export class Zip {
  entries = [];
  size = 0;

  async read() { return null; }

  async create(path, changed) {
    const parts = [];
    let crc = -1;
    return {
      write: async (chunk) => {
        parts.push(chunk);
        crc = crc32(chunk, crc);
      },
      close: async () => {
        const blob = new Blob(parts);
        if (this.size + blob.size > 0xf0000000) throw new Problem('ZIP файлът става над 4 GB. Избери по-малко курсове или прескочи големите файлове.');
        this.size += blob.size;
        this.entries.push({ name: new TextEncoder().encode(path), blob, crc: ~crc >>> 0, time: changed ? new Date(changed * 1000) : new Date() });
      },
      abort: async () => {},
    };
  }

  blob() {
    const parts = [], list = [];
    let offset = 0;
    for (const { name, blob, crc, time } of this.entries) {
      const fields = new DataView(new ArrayBuffer(26)); // еднаква част от двете заглавки
      fields.setUint16(0, 20, true);
      fields.setUint16(2, 0x0800, true); // имената са в UTF-8
      fields.setUint16(6, (time.getHours() << 11) | (time.getMinutes() << 5) | (time.getSeconds() >> 1), true);
      fields.setUint16(8, (Math.max(time.getFullYear() - 1980, 0) << 9) | ((time.getMonth() + 1) << 5) | time.getDate(), true);
      fields.setUint32(10, crc, true);
      fields.setUint32(14, blob.size, true);
      fields.setUint32(18, blob.size, true);
      fields.setUint16(22, name.length, true);
      parts.push(new Uint8Array([0x50, 0x4b, 3, 4]), fields, name, blob);
      const where = new DataView(new ArrayBuffer(14));
      where.setUint32(10, offset, true);
      list.push(new Uint8Array([0x50, 0x4b, 1, 2, 20, 0]), fields, where, name);
      offset += 30 + name.length + blob.size;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x504b0506);
    end.setUint16(8, this.entries.length, true);
    end.setUint16(10, this.entries.length, true);
    end.setUint32(12, this.entries.reduce((sum, e) => sum + 46 + e.name.length, 0), true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...list, end], { type: 'application/zip' });
  }
}


// ---------------------------------------------------------------- записването

const now = () => dateText(Date.now() / 1000);
const quote = (path) => path.split('/').map(encodeURIComponent).join('/');
const FATAL = { // при тях няма смисъл да се продължава
  NotAllowedError: 'Браузърът вече няма достъп до папката. Избери я отново.',
  NotFoundError: 'Папката вече не е на мястото си. Избери я отново.',
  QuotaExceededError: 'Няма достатъчно място.',
};
const REFUSED = {
  NoModificationAllowedError: 'файлът е отворен в друга програма',
  AbortError: 'браузърът го спря като опасен',
  TypeError: 'браузърът не допуска файл с такова име',
};

/**
 * Записва курсовете в target (Folder или Zip). Сваля само новите и променените файлове.
 * Връща {added, updated, skipped, problems, stopped}. onProgress получава {name, files, allFiles, bytes, allBytes}.
 */
export async function save(site, courses, target, { maxSize = 0, signal: stop, onProgress = () => {} } = {}) {
  let state = {};
  try { state = JSON.parse(await (await target.read(STATE))?.text() ?? '{}'); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  state = { places: {}, files: {}, courses: {}, cache: {}, ...state };
  const used = new Set([...Object.values(state.places), ...Object.values(state.files).map((f) => f.path)].map((path) => path.toLowerCase()));
  const result = { added: [], updated: [], skipped: [], problems: [], stopped: '' };
  const files = new Map(); // всички файлове от това пускане: идентификатор → {url, path, size, changed, ...}
  const failed = new AbortController(); // фатална грешка при един файл спира и останалите
  const signal = AbortSignal.any([failed.signal, ...(stop ? [stop] : [])]);

  /** Незает път. Windows трудно отваря пътища над 260 знака, затова дългите имена се скъсяват. */
  function free(folder, name, limit = 100) {
    const [stem, ext] = splitExt(safe(name, Math.min(limit, Math.max(24, 180 - folder.length))));
    const at = folder && `${folder}/`;
    let path = `${at}${stem}${ext}`;
    for (let n = 2; used.has(path.toLowerCase()); n++) path = `${at}${stem} (${n})${ext}`;
    used.add(path.toLowerCase());
    return path;
  }

  /** Папката на курс, секция или дейност. Не се мести, дори после да я преименуват в Moodle. */
  const place = (key, parent, name, limit) => (state.places[key] ??= free(parent, name, limit));

  function want(url, folder, name, { size = 0, changed = 0, once = false } = {}) {
    const key = fileId(url);
    if (!files.has(key)) files.set(key, { key, url, path: state.files[key]?.path ?? free(folder, name), size, changed, once });
    return files.get(key);
  }

  /** Решава къде отива всеки файл на курса и пази решенията в него. */
  function plan(course) {
    const home = place(`c${course.id}`, '', course.name, 60);
    const own = [];
    const embedded = (html, folder) => clean(html, (raw, image) => {
      const url = address(raw);
      if (url && isFile(url)) own.push(want(url, image ? `${folder}/${IMAGES}` : folder, fileName(url), { once: image }));
      return url;
    }, { looks: true });
    embedded(course.html, home);
    const targets = new Map();
    for (const section of course.sections) {
      const folder = place(`s${section.id}`, home, `${String(section.number).padStart(2, '0')} ${section.name || 'Секция'}`, 48);
      embedded(section.html, folder);
      for (const item of section.items) {
        for (const text of item.texts) embedded(text.html, folder);
        const apart = ['folder', 'assign', 'forum'].includes(item.kind) || item.files.length > 1;
        for (const f of item.files) {
          const into = apart ? [place(`m${item.id}`, folder, item.name, 48), ...f.folder.split('/').filter(Boolean).map((part) => safe(part, 48))].join('/') : folder;
          const file = want(f.url, into, f.name, f);
          targets.set(f, file);
          own.push(file);
        }
      }
    }
    return { course, home, targets, files: [...new Set(own)] };
  }

  async function saveText(path, text) {
    const out = await target.create(path);
    try {
      await out.write(new TextEncoder().encode(text));
      await out.close();
    } catch (error) {
      await out.abort();
      throw error;
    }
  }

  /** Сваля файла, ако е нов или променен. */
  async function fetchFile(file) {
    const old = state.files[file.key];
    for (let attempt = 1; ; attempt++) {
      let out, got = 0;
      try {
        const answer = await site.openFile(file.url, { known: file.have && old.sha1, signal });
        if (!answer) { // непроменен от последния път
          Object.assign(old, { size: file.size, changed: file.changed });
          return;
        }
        const length = answer.headers.get('content-encoding') ? NaN : Number(answer.headers.get('content-length') ?? NaN);
        if (maxSize && length > maxSize) {
          answer.body?.cancel().catch(() => {});
          skip(file, length);
          return;
        }
        if (!file.size && length && attempt === 1) status.allBytes += length;
        out = await target.create(file.path, file.changed).catch(refuse);
        const sha = new Sha1();
        for await (const chunk of answer.body ? chunks(answer.body) : []) {
          sha.update(chunk);
          await out.write(chunk);
          got += chunk.length;
          progress(chunk.length);
        }
        if (length >= 0 && got !== length) throw new Error('прекъсна по средата');
        const digest = sha.hex();
        const same = file.have && digest === old.sha1;
        if (same) {
          await out.abort();
        } else {
          await keepMine(file.path, [digest, old?.sha1]);
          await out.close().catch(refuse);
          result[old ? 'updated' : 'added'].push({ path: file.path, name: file.path.split('/').at(-1), url: file.url, size: got });
        }
        const added = same ? old.added : new Date().toLocaleString('sv').slice(0, 16);
        state.files[file.key] = { path: file.path, sha1: digest, size: file.size, changed: file.changed, added };
        file.have = true;
        file.real = got;
        return;
      } catch (error) {
        await out?.abort();
        progress(-got);
        if (signal.aborted || error instanceof Expired || FATAL[error.name]) throw error;
        if (!(error instanceof Problem) && attempt < 3) continue; // мрежата прекъсна – отначало
        result.problems.push({ path: file.path, why: error instanceof Problem ? error.message : 'свалянето прекъсва' });
        return;
      }
    }
  }

  /** Браузърът отказа да запише файла. Няма смисъл от нов опит. */
  function refuse(error) {
    throw FATAL[error.name] || error instanceof Problem ? error : new Problem(REFUSED[error.name] ?? `браузърът не го записа (${error.name})`);
  }

  function skip(file, size) {
    result.skipped.push({ path: file.path, size });
  }

  /** Ако копието в папката е променяно, например с бележки, се пази отделно, преди да дойде новата версия. */
  async function keepMine(path, known) {
    const mine = await target.read(path);
    if (!mine?.size || known.includes(await sha1Of(mine))) return;
    const [folder, name] = splitPath(path);
    const [stem, ext] = splitExt(name);
    const out = await target.create(free(folder, `${stem} (моето копие ${new Date().toLocaleDateString('sv')})${ext}`, 130));
    for await (const chunk of chunks(mine.stream())) await out.write(chunk);
    await out.close();
  }

  const status = { name: '', files: 0, allFiles: 0, bytes: 0, allBytes: 0 };
  const progress = (bytes) => { status.bytes += bytes; onProgress(status); };

  /** Пише страницата и данните на курса, след като файловете му са свалени. */
  async function writeCourse({ course, home, targets }) {
    const { id, name, code, url, start } = course;
    const link = (file) => quote(file.path.startsWith(`${home}/`) ? file.path.slice(home.length + 1) : `../${file.path}`);
    const localize = (html) => clean(html, (raw) => {
      if (raw.startsWith('#')) return raw;
      const full = address(raw);
      const file = full && isFile(full) && files.get(fileId(full));
      return file?.have ? link(file) : full && siteUrl(full);
    }, { looks: true }).innerHTML;
    const saved = {
      id, name, code, url, start, html: localize(course.html), synced: now(),
      sections: course.sections.map((section) => ({
        ...section, html: localize(section.html),
        items: section.items.map((item) => ({
          ...item,
          texts: item.texts.map((text) => ({ ...text, html: localize(text.html) })),
          files: item.files.map((f) => {
            const file = targets.get(f);
            return { ...f, size: f.size || file.real || 0, path: file.have ? file.path : null, link: file.have ? link(file) : '' };
          }),
        })),
      })),
    };
    for (const item of course.sections.flatMap((section) => section.items)) {
      if (item.problem) result.problems.push({ path: `${home}/${safe(item.name, 100)}`, why: item.problem, kind: KINDS[item.kind] ?? item.kind });
    }
    const fresh = new Set([...result.added, ...result.updated].map((f) => f.path));
    await saveText(`${home}/данни.json`, JSON.stringify(saved, null, 1));
    await saveText(`${home}/${INDEX}`, coursePage(saved, fresh));
    state.courses[id] = {
      name, folder: home, start, synced: saved.synced,
      files: Object.values(state.files).filter((f) => f.path.startsWith(`${home}/`)).length,
    };
  }

  const saveState = async () => { if (target instanceof Folder) await saveText(STATE, JSON.stringify(state)); };

  const finish = async () => {
    await saveState();
    await saveText(INDEX, mainPage(state, [...result.added, ...result.updated]));
  };

  const plans = courses.map(plan);
  try {
    const check = limiter(16);
    const todo = new Set();
    await Promise.all([...files.values()].map((file) => check(async () => {
      const old = state.files[file.key];
      file.have = Boolean(old && await target.read(file.path));
      if (file.have && (file.once || (file.changed && file.size === old.size && file.changed === old.changed))) return;
      if (maxSize && file.size > maxSize) skip(file, file.size);
      else todo.add(file);
    })));
    status.allFiles = todo.size;
    status.allBytes = [...todo].reduce((sum, file) => sum + file.size, 0);
    const active = new Set();
    for (const step of plans) {
      const three = limiter(3);
      const jobs = step.files.filter((file) => todo.delete(file)).map((file) => three(async () => {
        signal.throwIfAborted();
        active.add(file);
        status.name = fileName(file.url);
        progress(0);
        try {
          await fetchFile(file);
        } catch (error) {
          failed.abort(error);
          throw error;
        }
        active.delete(file);
        status.files++;
        if (active.size) status.name = fileName([...active][0].url); // най-дългото сваляне остава на екрана
        progress(0);
      }));
      const broken = (await Promise.allSettled(jobs)).some((job) => job.status === 'rejected');
      if (broken) throw stop?.aborted ? stop.reason : failed.signal.reason;
      await writeCourse(step);
      await saveState();
    }
    await finish();
  } catch (error) {
    if (!stop?.aborted && !FATAL[error.name] && !(error instanceof Problem)) throw error;
    result.stopped = stop?.aborted ? 'Спряно.' : FATAL[error.name] ?? error.message;
    result.expired = error instanceof Expired;
    await finish().catch(() => {}); // записаното дотук остава и следващия път се продължава оттам
  }
  return result;
}


// ---------------------------------------------------------------- страниците „Съдържание“

const esc = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `<style>
body{font:16px/1.55 system-ui,sans-serif;color:#1f2328;background:#fff;max-width:860px;margin:0 auto;padding:24px 20px 80px}
a{color:#0b5cad}h1{font-size:1.7em;line-height:1.25;margin:.4em 0}h2{font-size:1.25em;margin:2.2em 0 .6em;padding-bottom:.3em;border-bottom:2px solid #d0d7de}
.meta,.kind{color:#59636e;font-size:.88em}.item{margin:0 0 1.1em}.item>.name{font-weight:600}.item ul{margin:.25em 0;padding-left:1.3em}
.text{margin:.5em 0;padding:.1em 0 .1em 14px;border-left:3px solid #d0d7de;overflow-x:auto}.text img,.text video{max-width:100%;height:auto}
.text h1,.text h2{font-size:1.1em;margin:.8em 0 .4em;border:0}details>summary{cursor:pointer;color:#59636e}.new{background:#fff3c4;border-radius:4px;padding:0 6px;font-size:.8em}
table{border-collapse:collapse}td,th{padding:4px 10px 4px 0;vertical-align:top;text-align:left}.warn{color:#9a3412}</style>`;

const pageHtml = (title, body) => `<!doctype html>
<html lang="bg"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${STYLE}</head><body>
${body}
</body></html>
`;

function coursePage(course, fresh) {
  const text = (t) => `${t.title ? `<b>${esc(t.title)}</b>` : ''}<div class="text">${t.html}</div>`;

  const itemHtml = (item) => {
    const out = ['<div class="item">'];
    if (item.kind !== 'label') {
      const name = item.url ? `<a href="${esc(item.url)}">${esc(item.name)}</a>` : esc(item.name);
      out.push(`<span class="name">${name}</span> <span class="kind">${esc(KINDS[item.kind] ?? item.kind)}</span>`);
    }
    for (const d of item.dates) out.push(`<div class="meta">${esc(d.label)}: ${dateText(d.time)}</div>`);
    const rows = item.files.map((f) => {
      const label = esc([f.folder, f.name].filter(Boolean).join('/'));
      if (!f.path) return `${label} <span class="warn">не е свален</span>`;
      const mark = fresh.has(f.path) ? ' <span class="new">ново</span>' : '';
      return `<a href="${esc(f.link)}">${label}</a> <span class="meta">${f.size ? sizeText(f.size) : ''}</span>${mark}`;
    }).concat(item.links.map((link) => `<a href="${esc(address(link.url) ?? '#')}">${esc(link.name)}</a>`));
    if (rows.length) out.push(`<ul>${rows.map((row) => `<li>${row}</li>`).join('')}</ul>`);
    if (item.problem) out.push(`<div class="warn">Не се прочете: ${esc(item.problem)}</div>`);
    const texts = item.texts.filter((t) => t.html).map(text);
    const long = ['page', 'book', 'forum'].includes(item.kind) && texts.join('').length > 1500;
    if (texts.length) out.push(long ? `<details><summary>Покажи текста</summary>${texts.join('')}</details>` : texts.join(''));
    return `${out.join('')}</div>`;
  };

  return pageHtml(course.name, [
    `<p class="meta"><a href="../${quote(INDEX)}">Всички курсове</a></p><h1>${esc(course.name)}</h1>`,
    `<p class="meta"><a href="${esc(course.url)}">Отвори в Moodle</a> · обновено на ${esc(course.synced)}</p>`,
    course.html && `<div class="text">${course.html}</div>`,
    ...course.sections.filter((s) => s.items.length || s.html).flatMap((section) => [
      `<h2>${esc(section.name || 'Без заглавие')}</h2>`,
      section.html && `<div class="text">${section.html}</div>`,
      ...section.items.map(itemHtml),
    ]),
  ].filter(Boolean).join('\n'));
}

function mainPage(state, fresh) {
  const courses = Object.values(state.courses).sort((a, b) => b.start - a.start || a.name.localeCompare(b.name, 'bg'));
  const files = fresh.filter((f) => !f.path.includes(`/${IMAGES}/`));
  const out = ['<h1>НБУ лекции</h1>', `<p class="meta">Обновено на ${now()}</p>`];
  if (files.length && files.length <= 200) {
    out.push(`<h2>Ново при последното обновяване</h2><ul>${files.map((f) => `<li><a href="${esc(quote(f.path))}">${esc(f.name)}</a> <span class="meta">${esc(splitPath(f.path)[0])}</span></li>`).join('')}</ul>`);
  }
  out.push(`<h2>Курсове</h2><table>${courses.map((c) => `<tr><td><a href="${esc(quote(`${c.folder}/${INDEX}`))}">${esc(c.name)}</a></td><td class="meta">${count(c.files, 'файл', 'файла')}</td><td class="meta">${esc(c.synced)}</td></tr>`).join('')}</table>`);
  return pageHtml('НБУ лекции', out.join('\n'));
}
