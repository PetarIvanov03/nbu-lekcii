#!/usr/bin/env python3
"""Сваля всички материали от курсовете ти в Moodle на НБУ (https://e-edu.nbu.bg).

    python nbu_lekcii.py

Първия път пита за потребителско име и парола и тегли всичко. Всяко следващо
пускане тегли само новото и промененото, без да пита. Паролата не се пази.

    --list              показва курсовете ти и спира
    --only "бази"       само курсовете, в чието име има този текст
    --out "D:/НБУ"      къде да записва (иначе в папка "НБУ лекции" до скрипта)
    --max-mb 200        прескача файлове над 200 MB
    --logout            забравя запазения ключ

За пускане без никого пред компютъра името и паролата може да се подадат и през
променливите на средата NBU_USER и NBU_PASS.

Нужен е само Python 3.8 или по-нов, без допълнителни пакети.
"""
import argparse
import getpass
import hashlib
import html
import http.client
import json
import os
import re
import socket
import ssl
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from datetime import datetime
from html.parser import HTMLParser
from pathlib import Path

SITE = "https://e-edu.nbu.bg"
KEY_FILE = Path.home() / ".nbu-lekcii-key.json"  # само ключът за достъп, никога паролата
SERVICE = "moodle_mobile_app"  # услугата, през която работи официалното приложение на Moodle
PAUSE = 0.1  # секунди между заявките, за да не товарим сървъра
INDEX = "Съдържание.html"
IMAGES = "картинки"

KINDS = {
    "resource": "Файл", "folder": "Папка", "url": "Линк", "page": "Страница", "book": "Книга", "assign": "Задание",
    "forum": "Форум", "quiz": "Тест", "bigbluebuttonbn": "Виртуална зала", "lesson": "Урок", "h5pactivity": "H5P",
    "hvp": "H5P", "scorm": "SCORM", "glossary": "Речник", "wiki": "Уики", "data": "База данни", "choice": "Избор",
    "feedback": "Анкета", "survey": "Анкета", "chat": "Чат", "lti": "Външен инструмент", "workshop": "Работилница",
    "attendance": "Присъствие", "imscp": "IMS пакет", "label": "",
}


class Problem(Exception):
    """Очаквана грешка – текстът ѝ се показва направо на потребителя."""


class TooBig(Problem):
    """Файлът е над границата от --max-mb."""


class Refused(Problem):
    """Сървърът отказа заявката."""

    def __init__(self, error):
        super().__init__("липсва на сървъра" if error.code == 404 else f"сървърът отговаря с грешка {error.code}")
        self.code = error.code


class BadLogin(Problem):
    """Грешно име или парола."""


class Expired(Problem):
    """Ключът вече не важи."""

    def __init__(self):
        super().__init__("Влизането вече не важи. Пусни скрипта пак, за да влезеш отново.")


# ---------------------------------------------------------------- мрежа

UNKNOWN = (KeyError, TypeError, ValueError, AttributeError)  # отговор, който не прилича на очаквания


class Http:
    def __init__(self):
        self.opener = urllib.request.build_opener()
        self.opener.addheaders = [("User-Agent", "Mozilla/5.0 (compatible; nbu-lekcii/1.0)")]

    def open(self, url, data=None, headers=None):
        """Отваря адрес, с повторни опити при временен проблем."""
        if isinstance(data, dict):
            data = urllib.parse.urlencode(data).encode()
        url = urllib.parse.quote(url.split("#")[0], safe="%/:=&?~+!$,;'@()*[]")
        for attempt in range(4):
            time.sleep(PAUSE if attempt == 0 else 2 ** attempt)
            try:
                return self.opener.open(urllib.request.Request(url, data, headers or {}), timeout=60)
            except urllib.error.HTTPError as e:
                if e.code < 500 and e.code != 429:
                    raise Refused(e) from None
                error = f"сървърът отговаря с грешка {e.code}"
            except (OSError, http.client.HTTPException) as e:
                reason = getattr(e, "reason", e)
                if isinstance(reason, ssl.SSLCertVerificationError):
                    raise Problem("Python не успя да провери сертификата на сайта.\n"
                                  "На Mac: пусни „Install Certificates.command“ от папката на Python в Applications.\n"
                                  f"Подробности: {reason}")
                error = str(reason) or type(reason).__name__
        raise Problem(f"Проблем с връзката до {urllib.parse.urlsplit(url).netloc}: {error}")

    def text(self, url, data=None):
        with self.open(url, data) as r:
            return r.read().decode("utf-8", "replace")

    def ask(self, url, data):
        """Праща данни и чете отговора като JSON."""
        try:
            return json.loads(self.text(url, data))
        except ValueError:
            raise Problem("Moodle отговори с нещо неочаквано. Може би в момента го поддържат, опитай по-късно.") from None

    def download(self, url, target, known="", limit=0):
        """Записва файла в target и връща SHA-1 на съдържанието му, или None, ако не е променян от known насам."""
        for _ in range(3):
            try:
                with self.open(url, headers={"If-None-Match": f'"{known}"'} if known else None) as r:
                    length = int(r.headers.get("Content-Length") or -1)
                    if limit and length > limit:
                        raise TooBig(size_text(length))
                    # Moodle праща SHA-1 на файла като ETag, така че знаем дали е пристигнал цял.
                    etag = re.fullmatch(r'"([0-9a-f]{40})"', r.headers.get("ETag") or "")
                    kind, wanted = r.headers.get_content_type(), Path(target.stem).suffix.lower()
                    if kind == "text/html" and not etag and wanted not in (".html", ".htm"):
                        raise Problem("вместо файла идва уеб страница")
                    chunk = r.read(1 << 18)
                    if kind == "application/json" and not etag and b'"errorcode"' in chunk[:2000]:
                        raise moodle_error(json.loads(chunk))
                    sha, got = hashlib.sha1(), 0
                    with open(target, "wb") as f:
                        while chunk:
                            f.write(chunk)
                            sha.update(chunk)
                            got += len(chunk)
                            chunk = r.read(1 << 18)
                if length in (-1, got) and (not etag or etag[1] == sha.hexdigest()):
                    return sha.hexdigest()
            except Refused as e:
                if e.code == 304:
                    return None
                raise
            except (ConnectionError, TimeoutError, socket.timeout, ssl.SSLError, http.client.HTTPException):
                pass
        raise Problem("свалянето прекъсва")


def moodle_error(answer):
    code = answer.get("errorcode")
    if code == "invalidtoken":
        return Expired()
    if code == "requireloginerror":  # идва и с валиден ключ: курсът или дейността са скрити или още не са отворени за теб
        return Problem("Moodle още не ти дава достъп до това.")
    if code == "invalidlogin":
        return BadLogin("Грешно потребителско име или парола.")
    if code in ("usernotfullysetup", "sitepolicynotagreed"):
        return Problem(f"Moodle иска първо да довършиш профила си. Влез веднъж в {SITE} през браузъра и опитай пак.")
    return Problem(answer.get("error") or answer.get("message") or code)


# ---------------------------------------------------------------- HTML

class Node:
    def __init__(self, tag, attrs=(), up=None):
        self.tag, self.attrs, self.up, self.kids = tag, {k: v or "" for k, v in attrs}, up, []
        self.depth = up.depth + 1 if up else 0

    def walk(self):
        yield self
        for kid in self.kids:
            if isinstance(kid, Node):
                yield from kid.walk()

    def text(self):
        return " ".join("".join(k if isinstance(k, str) else k.text() for k in self.kids).split())


class Dom(HTMLParser):
    """Превръща HTML в дърво от Node, като прощава незатворени етикети."""
    VOID = set("area base br col embed hr img input link meta source track wbr".split())
    CLOSES = {"p": {"p"}, "li": {"li"}, "td": {"td", "th"}, "th": {"td", "th"}, "tr": {"td", "th", "tr"}, "option": {"option"}}

    def __init__(self, source):
        super().__init__(convert_charrefs=True)
        self.root = self.here = Node("")
        self.feed(source)
        self.close()

    def handle_starttag(self, tag, attrs):
        while self.here.tag in self.CLOSES.get(tag, ()):
            self.here = self.here.up
        node = Node(tag, attrs, self.here)
        self.here.kids.append(node)
        if tag not in self.VOID and node.depth < 300:
            self.here = node

    def handle_startendtag(self, tag, attrs):
        self.here.kids.append(Node(tag, attrs, self.here))

    def handle_endtag(self, tag):
        node = self.here
        while node.up and node.tag != tag:
            node = node.up
        if node.up:
            self.here = node.up

    def handle_data(self, data):
        self.here.kids.append(data)


KEEP = set("""a abbr address article audio b big blockquote br caption center cite code col colgroup dd del details div dl dt em
    figcaption figure font h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp section small source span strike strong
    sub summary sup table tbody td tfoot th thead time tr track tt u ul var video wbr""".split())
DROP = set("script style noscript template form input button select textarea head title svg".split())
ATTRS = set("alt title colspan rowspan width height controls style color align start type datetime".split())


def esc(text):
    return html.escape(str(text), quote=True)


def rewrite(source, link):
    """Почиства HTML (без скриптове и форми) и прекарва всеки адрес през link(адрес, е_ли_картинка).

    Ако link върне None, елементът отпада.
    """
    out = []

    def visit(node):
        for kid in node.kids:
            if isinstance(kid, str):
                out.append(html.escape(kid, quote=False))
                continue
            tag, attrs = kid.tag, kid.attrs
            if tag in DROP:
                continue
            if tag in ("iframe", "embed", "object") and (attrs.get("src") or attrs.get("data")):
                url = link(attrs.get("src") or attrs.get("data"), False)
                out.append(f'<a href="{esc(url)}">{esc(urllib.parse.unquote(url))}</a>')
                continue
            if tag not in KEEP:
                visit(kid)
                continue
            pairs = [(k, v) for k, v in attrs.items() if k in ATTRS]
            for name in ("href", "src", "poster"):
                if attrs.get(name):
                    pairs.append((name, link(attrs[name], tag == "img" or name == "poster")))
            if any(v is None for _, v in pairs):
                continue
            out.append(f"<{tag}{''.join(f' {k}=' + chr(34) + esc(v) + chr(34) for k, v in pairs)}>")
            if tag not in Dom.VOID:
                visit(kid)
                out.append(f"</{tag}>")

    visit(Dom(source).root)
    return "".join(out).strip()


def plain(text):
    return " ".join(html.unescape(re.sub(r"<[^>]*>", "", text or "")).split())


# ---------------------------------------------------------------- Moodle

def is_file(url, root=""):
    """Файл от Moodle ли е. С root – и то точно от този сайт, защото само на него може да пращаме ключа."""
    return "pluginfile.php" in url and url.startswith(root + "/" if root else "")


def file_path(url):
    """Пътят на файла вътре в Moodle: контекст/модул/област/.../име."""
    parts = urllib.parse.urlsplit(url)
    path = urllib.parse.parse_qs(parts.query).get("file", [""])[0] or urllib.parse.unquote(parts.path.split("pluginfile.php", 1)[-1])
    return re.sub(r"^/?([0-9a-f]{32}/)?", "", path)


def file_id(url):
    """Постоянен идентификатор на файл. Номерът на редакцията в адреса се сменя при всяка промяна, затова отпада."""
    if not is_file(url):
        return url
    return re.sub(r"^(\d+/mod_(?:resource|folder|page)/content)/\d+/", r"\1/", file_path(url))


def file_name(url):
    return (file_path(url) if is_file(url) else urllib.parse.unquote(urllib.parse.urlsplit(url).path)).rsplit("/", 1)[-1]


def web(url):
    """Адрес, който може да стане линк. Всичко друго (например javascript:) отпада."""
    return url if re.match(r"(?i)(https?|mailto|tel):|data:image/", url) else "#"


def new_item(cmid, kind, name, url="", intro=""):
    return {"id": cmid, "kind": kind, "name": plain(name), "url": url or "", "dates": [], "links": [], "files": [],
            "texts": [{"title": "", "html": intro}] if intro else []}


def new_file(url, name="", folder="", size=0, changed=0):
    return {"name": name or file_name(url), "url": url, "folder": folder.strip("/"), "size": size or 0, "changed": changed or 0}


class Api:
    """Чете курсовете през мобилния достъп на Moodle – същия, който ползва официалното приложение."""
    DETAILS = {  # вид дейност: (функция, ключ в отговора)
        kind: (f"mod_{kind}_get_{many}_by_courses", many) for kind, many in {
            "resource": "resources", "folder": "folders", "url": "urls", "page": "pages", "book": "books", "forum": "forums",
            "quiz": "quizzes", "lesson": "lessons", "bigbluebuttonbn": "bigbluebuttonbns", "h5pactivity": "h5pactivities",
            "scorm": "scorms", "glossary": "glossaries", "wiki": "wikis", "data": "databases", "choice": "choices",
            "feedback": "feedbacks", "workshop": "workshops", "lti": "ltis", "chat": "chats", "survey": "surveys"}.items()}
    DATES = {"allowsubmissionsfromdate": "Предаване от", "duedate": "Краен срок", "cutoffdate": "Приема се до",
             "timeopen": "Отваря се", "timeclose": "Затваря се"}

    def __init__(self, http_, root, token):
        self.http, self.root, self.token, self.cache, self.found = http_, root, token, {}, {}
        info = self.call("core_webservice_get_site_info")
        self.user, self.person = info["userid"], plain(info.get("fullname"))
        self.functions = {f["name"] for f in info.get("functions", [])}

    def call(self, function, **params):
        data = {"wstoken": self.token, "wsfunction": function, "moodlewsrestformat": "json",
                "moodlewssettingfilter": "true", "moodlewssettingfileurl": "true"}
        for key, value in params.items():
            data.update({f"{key}[{i}]": v for i, v in enumerate(value)} if isinstance(value, list) else {key: value})
        answer = self.http.ask(self.root + "/webservice/rest/server.php", data)
        if isinstance(answer, dict) and answer.get("exception"):
            raise moodle_error(answer)
        return answer

    def file_url(self, url):
        if not is_file(url, self.root):
            return url
        url = re.sub(r"/(?:webservice/pluginfile|tokenpluginfile|pluginfile)\.php(/[0-9a-f]{32}(?=/))?", "/webservice/pluginfile.php", url)
        return url + ("&" if "?" in url else "?") + "token=" + self.token

    def courses(self):
        self.ids = []
        courses = [{"id": c["id"], "name": plain(c["fullname"]), "code": plain(c.get("shortname")), "html": c.get("summary") or "",
                    "url": f"{self.root}/course/view.php?id={c['id']}", "start": c.get("startdate") or 0}
                   for c in self.call("core_enrol_get_users_courses", userid=self.user)]
        self.ids = [c["id"] for c in courses]
        return courses

    def details(self, kind):
        """Подробности за всички дейности от даден вид, с една заявка за всички курсове."""
        if kind not in self.found:
            self.found[kind] = {}
            try:
                if kind == "assign":
                    for course in self.call("mod_assign_get_assignments", courseids=self.ids)["courses"]:
                        self.found[kind].update({a["cmid"]: a for a in course["assignments"]})
                elif kind in self.DETAILS and self.DETAILS[kind][0] in self.functions:
                    function, key = self.DETAILS[kind]
                    answer = self.call(function, courseids=self.ids)
                    rows = answer if isinstance(answer, list) else answer.get(key, [])
                    self.found[kind].update({r.get("coursemodule") or r.get("cmid"): r for r in rows})
            except Expired:
                raise
            except (Problem, *UNKNOWN):
                pass  # основното съдържание идва от core_course_get_contents, тук са само допълненията
        return self.found[kind]

    def cached(self, key, stamp, load):
        """Не иска наново текст, който не е променян от миналия път."""
        if self.cache.get(key, [None])[0] != stamp:
            self.cache[key] = [stamp, load()]
        return self.cache[key][1]

    def sections(self, course):
        for section in self.call("core_course_get_contents", courseid=course["id"]):
            items = []
            for module in section["modules"]:
                if module["modname"] == "subsection":  # съдържанието ѝ идва като отделна секция
                    continue
                item = new_item(module["id"], module["modname"], module["name"], module.get("url"), module.get("description"))
                try:
                    self.fill(item, module)
                except Expired:
                    raise
                except Problem as e:
                    item["problem"] = str(e)
                except UNKNOWN as e:  # непозната дейност да не спира останалите
                    item["problem"] = f"неочаквани данни от Moodle ({e!r})"
                items.append(item)
            yield {"id": section["id"], "number": section.get("section", 0), "name": plain(section["name"]),
                   "html": section.get("summary") or "", "items": items}

    def fill(self, item, module):
        kind, contents = item["kind"], module.get("contents") or []
        details = self.details(kind).get(item["id"], {})
        if details.get("intro") and kind != "label":
            item["texts"] = [{"title": "", "html": details["intro"]}]
        item["dates"] = [{"label": label, "time": details[key]} for key, label in self.DATES.items() if details.get(key)] or \
                        [{"label": d["label"].rstrip(": "), "time": d["timestamp"]} for d in module.get("dates") or []]
        for f in details.get("introattachments") or []:
            item["files"].append(new_file(f["fileurl"], f["filename"], f["filepath"], f.get("filesize"), f.get("timemodified")))
        if kind == "page" and details.get("content"):
            item["texts"].append({"title": "", "html": details["content"]})
        elif kind in ("page", "book"):
            self.chapters(item, contents)
        elif kind == "forum":
            if details.get("numdiscussions") != 0:
                self.forum(item, module["instance"])
        elif kind == "bigbluebuttonbn" and "mod_bigbluebuttonbn_get_recordings" in self.functions:
            add_recordings(item, self.call("mod_bigbluebuttonbn_get_recordings", bigbluebuttonbnid=module["instance"], tools=""))
        else:
            for c in contents:
                if c["type"] == "file":
                    item["files"].append(new_file(c["fileurl"], c["filename"], c.get("filepath") or "", c.get("filesize"), c.get("timemodified")))
                elif c["type"] == "url":
                    item["links"].append({"name": item["name"], "url": c["fileurl"]})

    def chapters(self, item, contents):
        """Страниците и главите идват като index.html, чиито картинки сочат към съседни файлове."""
        near = {c["filepath"] + c["filename"]: c["fileurl"] for c in contents if c["type"] == "file"}
        for c in contents:
            if c["type"] != "file" or c["filename"] != "index.html":
                continue
            raw = self.cached(c["fileurl"], c.get("timemodified"), lambda: self.http.text(self.file_url(c["fileurl"])))
            item["texts"].append({"title": "", "html": rewrite(
                raw, lambda url, _: near.get(c["filepath"] + urllib.parse.unquote(url), url))})

    def forum(self, item, forum):
        function = "mod_forum_get_forum_discussions"
        if function not in self.functions:
            function += "_paginated"  # преди Moodle 3.7
        page, size = 0, 50
        while True:
            found = self.call(function, forumid=forum, page=page, perpage=size)["discussions"]
            for d in found:
                posts = [d]
                if int(d.get("numreplies") or 0):
                    posts = self.cached(f"d{d['discussion']}", [d.get("timemodified"), d["numreplies"]], lambda: self.posts(d["discussion"]))
                for p in posts:
                    author = (p.get("author") or {}).get("fullname") if isinstance(p.get("author"), dict) else p.get("userfullname")
                    when = p.get("timecreated") or p.get("created") or 0
                    item["texts"].append({"title": " · ".join(filter(None, [plain(p.get("subject")), plain(author), date_text(when)])),
                                          "html": p.get("message") or ""})
                    for f in p.get("attachments") or []:
                        if isinstance(f, dict):
                            item["files"].append(new_file(f.get("fileurl") or f.get("url"), f["filename"], "", f.get("filesize"), f.get("timemodified")))
            if len(found) < size:
                return
            page += 1

    def posts(self, discussion):
        if "mod_forum_get_discussion_posts" in self.functions:
            return self.call("mod_forum_get_discussion_posts", discussionid=discussion, sortby="created", sortdirection="ASC")["posts"]
        return self.call("mod_forum_get_forum_discussion_posts", discussionid=discussion, sortby="created", sortdirection="ASC")["posts"]


def add_recordings(item, answer):
    """Записите от BigBlueButton се добавят като линкове – отварят се в браузъра, след вход в Moodle."""
    for row in json.loads((answer.get("tabledata") or {}).get("data") or "[]"):
        when = date_text(int(row.get("date") or 0) // 1000)
        for a in Dom(row.get("playback") or "").root.walk():
            if a.tag == "a" and a.attrs.get("href"):
                name = " · ".join(filter(None, ["Запис: " + plain(row.get("recording")), when, a.text()]))
                item["links"].append({"name": name, "url": a.attrs["href"]})


# ---------------------------------------------------------------- файлове на диска

def safe(name, limit):
    """Име, което може да се запише и в Windows, и в macOS."""
    name = unicodedata.normalize("NFC", name)
    name = re.sub(r"\s*:\s*", " - ", name)
    name = re.sub(r"[/\\|]", "-", name)
    name = "".join(c for c in name if c not in '<>"?*' and unicodedata.category(c) not in ("Cc", "Cf"))  # Cf са невидимите знаци
    name = " ".join(name.split())
    stem, ext = os.path.splitext(name)
    if len(ext) > 10 or " " in ext:  # това не е разширение, а точка в заглавието
        stem, ext = name, ""
    name = stem[:max(8, limit - len(ext))].strip(" .") + ext.rstrip(" .")
    if re.fullmatch(r"(?i)(con|prn|aux|nul|com\d|lpt\d)(\..*)?", name):
        name = "_" + name
    return name or "без име"


def sha1_of(path):
    sha = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            sha.update(chunk)
    return sha.hexdigest()


class Store:
    """Папката с лекциите и списък какво вече е свалено."""

    def __init__(self, root, limit=0):
        self.root, self.limit = root, limit
        root.mkdir(parents=True, exist_ok=True)
        self.state_file = root / ".nbu-lekcii.json"
        self.state = {"places": {}, "files": {}, "courses": {}, "cache": {}, **read_json(self.state_file)}
        self.used = {p.casefold() for p in self.state["places"].values()} | {f["path"].casefold() for f in self.state["files"].values()}
        self.done, self.added, self.updated, self.skipped, self.problems = {}, [], [], [], []

    def save(self):
        write(self.state_file, json.dumps(self.state, ensure_ascii=False))

    def free(self, folder, name, limit=100):
        """Незает път. Windows трудно отваря пътища над 260 знака, затова дългите имена се скъсяват."""
        name = safe(name, min(limit, max(24, 240 - len(str(self.root)) - len(folder))))
        stem, ext = os.path.splitext(name)
        n, path = 1, f"{folder}/{name}".lstrip("/")
        while path.casefold() in self.used:
            n += 1
            path = f"{folder}/{stem} ({n}){ext}".lstrip("/")
        self.used.add(path.casefold())
        return path

    def folder(self, key, parent, name, limit):
        """Папката на курс, секция или дейност. Не се мести, дори после да я преименуват в Moodle."""
        places = self.state["places"]
        if key not in places:
            places[key] = self.free(parent, name, limit)
        return places[key]

    def fetch(self, site, url, folder, name, size=0, changed=0, once=False):
        """Сваля файла, ако е нов или променен. Връща пътя му спрямо папката, или None при проблем."""
        key = file_id(url)
        if key in self.done:
            return self.done[key]
        files, today = self.state["files"], datetime.now()
        old = files.get(key)
        path = old["path"] if old else self.free(folder, name)
        full = self.root / path
        have = bool(old) and full.exists()
        self.done[key] = path
        if have and (once or (changed and [size, changed] == [old["size"], old["changed"]])):
            return path
        part = full.with_name(full.name + ".part")
        try:
            if self.limit and size > self.limit:
                raise TooBig(size_text(size))
            full.parent.mkdir(parents=True, exist_ok=True)
            sha = site.http.download(site.file_url(url), part, old["sha1"] if have else "", self.limit)
            if sha is None or (have and sha == old["sha1"]):
                old.update(size=size, changed=changed)
                return path
            if full.exists() and sha1_of(full) not in (sha, old and old["sha1"]):
                # Локалното копие е променяно (например с бележки) – пазим го отделно.
                stem, ext = os.path.splitext(full.name)
                full.replace(self.root / self.free(str(Path(path).parent).replace("\\", "/"), f"{stem} (моето копие {today:%Y-%m-%d}){ext}", 130))
            part.replace(full)
            if changed:
                os.utime(full, (changed, changed))
            files[key] = {"path": path, "sha1": sha, "size": size, "changed": changed, "added": today.strftime("%Y-%m-%d %H:%M")}
            (self.updated if old else self.added).append(path)
            print(f"   {'~' if old else '+'} {path.split('/', 1)[-1]}  ({size_text(full.stat().st_size)})")
            return path
        except Expired:
            raise
        except TooBig as e:
            self.done[key] = path if have else None
            self.skipped.append(f"{path} ({e})")
            return self.done[key]
        except (Problem, OSError) as e:
            self.done[key] = path if have else None
            self.problems.append(f"{path}: {e}")
            print(f"   ! {path.split('/', 1)[-1]}: {e}")
            return self.done[key]
        finally:
            if part.exists():
                part.unlink()


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def write(path, text, mode=0o644):
    """Записва целия файл наведнъж, за да не остане наполовина при прекъсване."""
    part = path.with_name(path.name + ".part")
    with os.fdopen(os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode), "w", encoding="utf-8") as f:
        f.write(text)
    part.replace(path)


def size_text(size):
    for unit in ("B", "KB", "MB"):
        if size < 1000:
            break
        size /= 1000
    else:
        unit = "GB"
    return f"{size:.0f} {unit}" if size >= 10 or unit == "B" else f"{size:.1f} {unit}".replace(".", ",")


def count(n, one, many):
    return f"{n} {one if n == 1 else many}"


def date_text(stamp):
    return datetime.fromtimestamp(stamp).strftime("%d.%m.%Y %H:%M") if stamp else ""


# ---------------------------------------------------------------- страниците „Съдържание“

STYLE = """<style>
body{font:16px/1.55 system-ui,sans-serif;color:#1f2328;background:#fff;max-width:860px;margin:0 auto;padding:24px 20px 80px}
a{color:#0b5cad}h1{font-size:1.7em;line-height:1.25;margin:.4em 0}h2{font-size:1.25em;margin:2.2em 0 .6em;padding-bottom:.3em;border-bottom:2px solid #d0d7de}
.meta,.kind{color:#59636e;font-size:.88em}.item{margin:0 0 1.1em}.item>.name{font-weight:600}.item ul{margin:.25em 0;padding-left:1.3em}
.text{margin:.5em 0;padding:.1em 0 .1em 14px;border-left:3px solid #d0d7de;overflow-x:auto}.text img,.text video{max-width:100%;height:auto}
.text h1,.text h2{font-size:1.1em;margin:.8em 0 .4em;border:0}details>summary{cursor:pointer;color:#59636e}.new{background:#fff3c4;border-radius:4px;padding:0 6px;font-size:.8em}
table{border-collapse:collapse}td,th{padding:4px 10px 4px 0;vertical-align:top;text-align:left}.warn{color:#9a3412}</style>"""


def page_html(title, body):
    return (f'<!doctype html>\n<html lang="bg"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f"<title>{esc(title)}</title>{STYLE}</head><body>\n{body}\n</body></html>\n")


def course_html(course, fresh):
    out = [f'<p class="meta"><a href="../{urllib.parse.quote(INDEX)}">Всички курсове</a></p><h1>{esc(course["name"])}</h1>',
           f'<p class="meta"><a href="{esc(course["url"])}">Отвори в Moodle</a> · обновено на {esc(course["synced"])}</p>']
    if course["html"]:
        out.append(f'<div class="text">{course["html"]}</div>')
    for section in course["sections"]:
        if not (section["items"] or section["html"]):
            continue
        out.append(f'<h2>{esc(section["name"] or "Без заглавие")}</h2>')
        if section["html"]:
            out.append(f'<div class="text">{section["html"]}</div>')
        for item in section["items"]:
            kind = KINDS.get(item["kind"], item["kind"])
            out.append('<div class="item">')
            if item["kind"] != "label":
                name = f'<a href="{esc(item["url"])}">{esc(item["name"])}</a>' if item["url"] else esc(item["name"])
                out.append(f'<span class="name">{name}</span> <span class="kind">{esc(kind)}</span>')
            for d in item["dates"]:
                out.append(f'<div class="meta">{esc(d["label"])}: {date_text(d["time"])}</div>')
            rows = []
            for f in item["files"]:
                label = esc("/".join(filter(None, [f["folder"], f["name"]])))
                if f["path"]:
                    new = ' <span class="new">ново</span>' if f["path"] in fresh else ""
                    rows.append(f'<a href="{esc(f["link"])}">{label}</a> <span class="meta">{size_text(f["size"]) if f["size"] else ""}</span>{new}')
                else:
                    rows.append(f'{label} <span class="warn">не е свален</span>')
            rows += [f'<a href="{esc(web(link["url"]))}">{esc(link["name"])}</a>' for link in item["links"]]
            if rows:
                out.append("<ul>" + "".join(f"<li>{r}</li>" for r in rows) + "</ul>")
            if item.get("problem"):
                out.append(f'<div class="warn">Не се прочете: {esc(item["problem"])}</div>')
            texts = [f'{"<b>" + esc(t["title"]) + "</b>" if t["title"] else ""}<div class="text">{t["html"]}</div>' for t in item["texts"] if t["html"]]
            if texts:
                folded = item["kind"] in ("page", "book", "forum") and sum(map(len, texts)) > 1500
                out.append(f"<details><summary>Покажи текста</summary>{''.join(texts)}</details>" if folded else "".join(texts))
            out.append("</div>")
    return page_html(course["name"], "\n".join(out))


def main_html(store, failure=""):
    courses = sorted(store.state["courses"].values(), key=lambda c: (-c["start"], c["name"]))
    now = f"{datetime.now():%d.%m.%Y %H:%M}"
    out = ['<h1>НБУ лекции</h1>', f'<p class="warn">Обновяването на {now} не успя: {esc(failure)}</p>' if failure else f'<p class="meta">Обновено на {now}</p>']
    fresh = [p for p in store.added + store.updated if f"/{IMAGES}/" not in p]
    if fresh and len(fresh) <= 200:
        out.append("<h2>Ново при последното обновяване</h2><ul>" + "".join(
            f'<li><a href="{esc(urllib.parse.quote(p))}">{esc(p.rsplit("/", 1)[-1])}</a> <span class="meta">{esc(p.rsplit("/", 1)[0])}</span></li>' for p in fresh) + "</ul>")
    out.append("<h2>Курсове</h2><table>" + "".join(
        f'<tr><td><a href="{esc(urllib.parse.quote(c["folder"] + "/" + INDEX))}">{esc(c["name"])}</a></td><td class="meta">{count(c["files"], "файл", "файла")}</td>'
        f'<td class="meta">{esc(c["synced"])}</td></tr>' for c in courses) + "</table>")
    return page_html("НБУ лекции", "\n".join(out))


# ---------------------------------------------------------------- основната работа

def sync_course(site, store, course):
    """Сваля един курс и пише страницата му. Връща дейностите, които съществуват само онлайн."""
    home = store.folder(f"c{course['id']}", "", course["name"], 60)

    def local(path):  # в текст може да има линк и към файл от друг курс
        return urllib.parse.quote(path[len(home) + 1:] if path.startswith(home + "/") else "../" + path)

    def localize(source, folder):
        """Сваля картинките и файловете, вградени в текст, и насочва текста към тях."""
        def link(url, image):
            if url.startswith("#"):
                return url
            url = urllib.parse.urljoin(site.root + "/", url)
            if is_file(url, site.root):
                path = store.fetch(site, url, f"{folder}/{IMAGES}" if image else folder, file_name(url), once=image)
                return local(path) if path else url.replace("/webservice/pluginfile.php/", "/pluginfile.php/")
            return web(url)
        return rewrite(source, link)

    course["html"] = localize(course["html"], home)
    course["sections"], online = [], Counter()
    for section in site.sections(course):
        number = section["number"]
        folder = store.folder(f"s{section['id']}", home, f"{number:02d} {section['name'] or 'Секция'}", 48)
        section["html"] = localize(section["html"], folder)
        for item in section["items"]:
            for text in item["texts"]:
                text["html"] = localize(text["html"], folder)
            own = item["kind"] in ("folder", "assign", "forum") or len(item["files"]) > 1
            for f in item["files"]:
                target = folder
                if own:
                    target = store.folder(f"m{item['id']}", folder, item["name"], 48)
                    target = "/".join([target] + [safe(p, 48) for p in f["folder"].split("/") if p])
                f["path"] = store.fetch(site, f["url"], target, f["name"], f["size"], f["changed"])
                f["link"] = local(f["path"]) if f["path"] else ""
                if f["path"] and not f["size"]:
                    f["size"] = (store.root / f["path"]).stat().st_size
            if item.get("problem"):
                store.problems.append(f"{course['name']} / {item['name']}: {item['problem']}")
            elif not (item["files"] or item["links"] or item["kind"] in ("label", "page", "book", "assign", "forum", "bigbluebuttonbn")):
                online[KINDS.get(item["kind"], item["kind"])] += 1
        course["sections"].append(section)

    course["synced"] = datetime.now().strftime("%d.%m.%Y %H:%M")
    (store.root / home).mkdir(exist_ok=True)
    write(store.root / home / "данни.json", json.dumps(course, ensure_ascii=False, indent=1))
    write(store.root / home / INDEX, course_html(course, set(store.added + store.updated)))
    store.state["courses"][str(course["id"])] = {
        "name": course["name"], "folder": home, "start": course["start"], "synced": course["synced"],
        "files": sum(1 for f in store.state["files"].values() if f["path"].startswith(home + "/"))}
    return online


def connect(http_):
    """Влиза в сайта: със запазения ключ, а ако няма – с потребителско име и парола."""
    saved = read_json(KEY_FILE).get("token")
    if saved:
        try:
            return Api(http_, SITE, saved)
        except Expired:
            print("Запазеният ключ вече не важи, влез отново.")

    user, password = os.environ.get("NBU_USER"), os.environ.get("NBU_PASS")
    typed = not (user and password)
    if typed and not (sys.stdin and sys.stdin.isatty()):  # с pythonw няма и stdin
        raise Problem("Няма валиден ключ за достъп. Пусни скрипта веднъж на ръка, за да влезеш.")
    for attempt in range(3):
        if typed:
            user = input("Потребителско име в Moodle (факултетен номер с буквата отпред): ").strip()
            password = getpass.getpass("Парола (не се вижда, докато пишеш): ")
        answer = http_.ask(SITE + "/login/token.php", {"username": user, "password": password, "service": SERVICE})
        if answer.get("token"):
            site = Api(http_, SITE, answer["token"])
            write(KEY_FILE, json.dumps({"token": site.token}), 0o600)
            print(f"Влезе като {site.person}. Паролата не е запазена, а само ключ за достъп в {KEY_FILE}")
            return site
        error = moodle_error(answer)
        if not (typed and isinstance(error, BadLogin)) or attempt == 2:
            raise error
        print(error)


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter, usage=argparse.SUPPRESS)
    parser.add_argument("--list", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--only", default="", help=argparse.SUPPRESS)
    parser.add_argument("--out", default=str(Path(__file__).resolve().parent / "НБУ лекции"), help=argparse.SUPPRESS)
    parser.add_argument("--max-mb", type=float, default=0, help=argparse.SUPPRESS)
    parser.add_argument("--logout", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()

    if args.logout:
        if KEY_FILE.exists():
            KEY_FILE.unlink()
        print("Запазеният ключ е изтрит.")
        return 0

    folder = Path(args.out).expanduser().resolve()
    try:
        site = connect(Http())
    except Problem as error:
        if (folder / INDEX).exists():  # ако се пуска само, иначе никой няма да разбере, че е спряло
            write(folder / INDEX, main_html(Store(folder), str(error)))
        raise
    courses = [c for c in site.courses() if args.only.casefold() in f"{c['code']} {c['name']}".casefold()]
    courses.sort(key=lambda c: (-c["start"], c["name"]))
    if not courses:
        raise Problem("Няма курсове" + (f" с „{args.only}“ в името." if args.only else " в профила ти."))
    if args.list:
        print("\n".join(c["name"] for c in courses))
        return 0

    store, online = Store(folder, int(args.max_mb * 1e6)), Counter()
    site.cache = store.state["cache"]
    try:
        for n, course in enumerate(courses, 1):
            print(f"[{n}/{len(courses)}] {course['name']}")
            try:
                online += sync_course(site, store, course)
            except Expired:
                raise
            except Problem as e:
                store.problems.append(f"{course['name']}: {e}")
                print(f"   ! {e}")
            store.save()
    finally:
        store.save()
        write(store.root / INDEX, main_html(store))

    print(f"\nГотово: {count(len(courses), 'курс', 'курса')}, {count(len(store.added), 'нов файл', 'нови файла')}, "
          f"{count(len(store.updated), 'обновен', 'обновени')}.")
    if online:
        print("Само онлайн (в страницата има линк): " + ", ".join(f"{kind} × {n}" for kind, n in online.items()))
    if store.skipped:
        print(f"Прескочени заради --max-mb ({len(store.skipped)}):\n  " + "\n  ".join(store.skipped))
    if store.problems:
        print(f"Проблеми ({len(store.problems)}):\n  " + "\n  ".join(store.problems))
    print(f"Отвори: {store.root / INDEX}")
    return 1 if store.problems else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit("\nСпряно. Пусни го пак и ще продължи оттам, докъдето е стигнало.")
    except (Problem, OSError) as error:
        sys.exit(f"Грешка: {error}")
