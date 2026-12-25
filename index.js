// Прави отметката. Адресът ѝ зависи от това къде е качена страницата, затова работи и от собствено копие (fork).

const SITE = 'https://e-edu.nbu.bg';
const app = new URL('app/app.js', location.href).href;

const code = `(()=>{
  if (location.origin !== '${SITE}') { location.href = '${SITE}/'; return; }
  if (window.nbuLekcii) { window.nbuLekcii(); return; }
  const script = document.createElement('script');
  script.type = 'module';
  script.src = '${app}';
  script.onerror = () => alert('НБУ лекции не се зареди. Провери интернета си и опитай пак.');
  document.head.append(script);
})()`.replace(/\n\s*/g, '');

const mark = document.querySelector('#mark');
const drop = document.querySelector('.drop');
mark.href = `javascript:${encodeURIComponent(code)}`;
mark.addEventListener('dragstart', () => { drop.hidden = false; });
mark.addEventListener('dragend', () => { drop.hidden = true; });
mark.addEventListener('click', (event) => {
  event.preventDefault();
  drop.hidden = false;
  setTimeout(() => { drop.hidden = true; }, 4000);
});

document.querySelector('#copy').addEventListener('click', async () => {
  const copied = document.querySelector('#copied');
  try {
    await navigator.clipboard.writeText(mark.href);
    copied.textContent = 'Копиран е.';
  } catch {
    copied.textContent = 'Браузърът не позволи копиране. Натисни с десен бутон жълтия бутон горе и избери „Копиране на адреса“.';
  }
});

// Линкове към кода, ако страницата е в GitHub Pages: потребител.github.io/хранилище/
const user = /^([\w-]+)\.github\.io$/.exec(location.hostname)?.[1];
if (user === 'petarivanov03') document.querySelector('.report').hidden = false; // страницата за проблеми е на автора, не е за чуждо копие
if (user) {
  const repo = `https://github.com/${user}/${location.pathname.split('/')[1] || location.hostname}`;
  for (const line of document.querySelectorAll('.source')) {
    line.hidden = false;
    line.querySelector('a').href = line.textContent.includes('код') ? repo : `${repo}#автоматично-всеки-ден`;
  }
}
