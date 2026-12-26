// Adfærdsdom over `site/site-events.js`: de tre hændelser den sender til
// selvhostet Umami, og at den aldrig kan vælte siden.
//
// Filen køres i en vm mod en håndlavet DOM, som en browser ville se den:
//   - klik på et link til en anden vært    -> "Outbound Link: Click" {url}
//   - klik på et link til en fil (.zip …)  -> "File Download" {url} uden query
//   - en gyldig formular der sendes        -> "Form: Submission"
// Navne og prop-nøgler er de samme som den tidligere statistik brugte, fordi historikken er
// importeret under de navne.
//
// Umami har ingen kø før scriptet er hentet. Derfor dømmes også, at et kald der
// kommer før `window.umami` findes bliver sendt, når den dukker op inden for 15
// sekunder, og at det opgives bagefter uden at kaste.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('..', import.meta.url));
const kilde = readFileSync(root + 'site/site-events.js', 'utf8');

let pass = 0, fail = 0;
const ok = (navn, cond, info = '') => { if (cond) pass++; else { fail++; console.log('FEJL:', navn, info); } };

// En lille verden: dokument med lyttere, falsk ur og falsk setTimeout, så de 15
// sekunder kan spoles uden at vente.
function verden({ umami = true, kaster = false, host = 'mahope.tools', path = '/', search = '', nav = {} } = {}) {
  const lyttere = {};
  const kald = [];
  const timere = [];
  let nu = 1000;
  const win = {
    umami: umami ? { track: (...a) => { if (kaster) throw new Error('boom'); kald.push(a); } } : undefined,
    navigator: nav,
  };
  const ctx = {
    window: win,
    location: { host, pathname: path, search },
    URL, URLSearchParams,
    document: { addEventListener: (type, fn, capture) => { (lyttere[type] ||= []).push({ fn, capture }); } },
    Date: { now: () => nu },
    setTimeout: (fn, ms) => { timere.push({ fn, ms }); return timere.length; },
  };
  // Enhver berøring af browserens lager noteres. Lageret har en gammel kampagne,
  // så en læsning også ville kunne ses på linket.
  const roert = [];
  const lager = { getItem: () => '{"utm_source":"gemt"}', setItem: () => {} };
  for (const obj of [ctx, win]) for (const navn of ['sessionStorage', 'localStorage']) {
    Object.defineProperty(obj, navn, { get: () => { roert.push(navn); return lager; } });
  }
  Object.defineProperty(ctx.document, 'cookie', { get: () => { roert.push('cookie'); return ''; }, set: () => { roert.push('cookie'); } });
  vm.createContext(ctx);
  vm.runInContext(kilde, ctx);
  return {
    kald, lyttere, win, roert, location: ctx.location,
    send: (type, event) => (lyttere[type] || []).forEach((l) => l.fn(event)),
    spol: (ms) => { nu += ms; const k = timere.splice(0); k.forEach((t) => t.fn()); return k.length; },
  };
}

const link = (href, host) => ({ tagName: 'A', href, host, parentNode: null });
const klik = (a, extra = {}) => ({ type: 'click', button: 0, target: a, ...extra });

// 1. Lyttere: samme tre som den tidligere statistikkode, og i capture-fasen.
{
  const v = verden();
  ok('klik, auxclick og submit lyttes på, alle i capture-fasen',
    ['click', 'auxclick', 'submit'].every((t) => v.lyttere[t]?.length === 1 && v.lyttere[t][0].capture === true),
    JSON.stringify(Object.keys(v.lyttere)));
}

// 2. Udgående link.
{
  const v = verden();
  v.send('click', klik(link('https://github.com/mahope/x?a=1', 'github.com')));
  ok('udgående link sender "Outbound Link: Click" med hele href',
    JSON.stringify(v.kald) === JSON.stringify([['Outbound Link: Click', { url: 'https://github.com/mahope/x?a=1' }]]),
    JSON.stringify(v.kald));
}

// 3. Link inde i et element: det er ankeret der dømmes, ikke det man ramte.
{
  const v = verden();
  const a = link('https://example.org/', 'example.org');
  v.send('click', klik({ tagName: 'SPAN', parentNode: { tagName: 'B', parentNode: a } }));
  ok('klik på barn af et udgående link tæller', v.kald.length === 1 && v.kald[0][0] === 'Outbound Link: Click', JSON.stringify(v.kald));
}

// 4. Samme vært: intet, medmindre det er en fil.
{
  const v = verden();
  v.send('click', klik(link('https://mahope.tools/blog/', 'mahope.tools')));
  v.send('click', klik({ tagName: 'A', href: 'mailto:a@b.dk', host: '', parentNode: null }));
  ok('link på egen vært og mailto sender ingenting', v.kald.length === 0, JSON.stringify(v.kald));
}

// 5. Filhentning: query fjernes, endelsen skal være på listen.
{
  const v = verden();
  v.send('click', klik(link('https://mahope.tools/downloads/x.zip?v=2', 'mahope.tools')));
  v.send('click', klik(link('https://mahope.tools/downloads/readme.html', 'mahope.tools')));
  ok('.zip på egen vært sender "File Download" uden query, .html sender intet',
    JSON.stringify(v.kald) === JSON.stringify([['File Download', { url: 'https://mahope.tools/downloads/x.zip' }]]),
    JSON.stringify(v.kald));
}

// 6. Udgående hentning tæller kun som udgående (som i den gamle kode).
{
  const v = verden();
  v.send('click', klik(link('https://cdn.example.org/a.pdf', 'cdn.example.org')));
  ok('en pdf på en anden vært er ét udgående klik, ikke to', v.kald.length === 1 && v.kald[0][0] === 'Outbound Link: Click', JSON.stringify(v.kald));
}

// 7. Midterklik tæller, højreklik gør ikke.
{
  const v = verden();
  v.send('auxclick', klik(link('https://example.org/', 'example.org'), { type: 'auxclick', button: 2 }));
  ok('højreklik tæller ikke', v.kald.length === 0, JSON.stringify(v.kald));
  v.send('auxclick', klik(link('https://example.org/', 'example.org'), { type: 'auxclick', button: 1 }));
  ok('midterklik tæller', v.kald.length === 1, JSON.stringify(v.kald));
}

// 8. Formularer: kun gyldige (eller novalidate) tæller.
{
  const v = verden();
  const form = (gyldig, novalidate) => ({ target: { hasAttribute: (n) => n === 'novalidate' && novalidate, checkValidity: () => gyldig } });
  v.send('submit', form(false, false));
  ok('en ugyldig formular sender ingenting', v.kald.length === 0, JSON.stringify(v.kald));
  v.send('submit', form(true, false));
  v.send('submit', form(false, true));
  ok('en gyldig og en novalidate-formular sender "Form: Submission" uden props',
    JSON.stringify(v.kald) === JSON.stringify([['Form: Submission'], ['Form: Submission']]), JSON.stringify(v.kald));
}

// 9. Umami er der ikke endnu: prøv igen, send når den dukker op.
{
  const v = verden({ umami: false });
  v.send('click', klik(link('https://example.org/', 'example.org')));
  ok('før umami findes, sættes en ny prøve i gang i stedet for at miste hændelsen', v.spol(500) === 1 && v.kald.length === 0);
  v.win.umami = { track: (...a) => v.kald.push(a) };
  v.spol(500);
  ok('når umami dukker op, sendes hændelsen præcis én gang',
    JSON.stringify(v.kald) === JSON.stringify([['Outbound Link: Click', { url: 'https://example.org/' }]]), JSON.stringify(v.kald));
}

// 10. Umami kommer aldrig: opgiv efter 15 sekunder, uden at kaste.
{
  const v = verden({ umami: false });
  v.send('click', klik(link('https://example.org/', 'example.org')));
  let runder = 0;
  for (; runder < 100 && v.spol(500) > 0; runder++);
  ok('prøverne holder op efter ca. 15 sekunder', runder >= 28 && runder <= 32, 'runder: ' + runder);
}

// 11. En tracker der kaster, eller en klik-hændelse uden mål, vælter aldrig siden.
{
  const v = verden({ kaster: true });
  let kastede = false;
  try {
    v.send('click', klik(link('https://example.org/', 'example.org')));
    v.send('click', { type: 'click', button: 0, target: null });
    v.send('submit', { target: null });
  } catch { kastede = true; }
  ok('ingen undtagelse når tracker.track kaster eller målet mangler', !kastede);
}

// 12. Købslinks: kampagnen følger med til Stripe, og klikket har produkt og kilde.
const CC = 'https://buy.stripe.com/6oU4gy76PgvgdBIdAXbMQ00';
const stripe = (href = CC) => link(href, new URL(href).host);
{
  const v = verden({ host: 'cleancopy.tools', path: '/blog/copy-table.html', search: '?utm_source=nyheds brev&utm_medium=email&x=1' });
  const a = stripe();
  v.send('click', klik(a));
  ok('købslinket får reference og sidens egne utm, renset', a.href === CC + '?client_reference_id=cleancopy_blog-copy-table_nyheds-brev&utm_source=nyheds-brev&utm_medium=email', a.href);
  ok('udgående klik har ren adresse, og checkout-klik har produkt og kilde',
    JSON.stringify(v.kald) === JSON.stringify([['Outbound Link: Click', { url: CC }], ['checkout-klik', { product: 'clean-copy-pro', source: 'nyheds-brev' }]]), JSON.stringify(v.kald));
  const foer = a.href;
  v.send('click', klik(a));
  ok('andet klik ændrer intet', a.href === foer && v.kald[2][1].url === CC, a.href);
  ok('intet lager eller cookie røres med kampagne', v.roert.length === 0, JSON.stringify(v.roert));
}
{
  const v = verden({ host: 'mahope.tools' });
  const a = stripe();
  v.send('click', klik(a));
  ok('uden kampagne i adressen: direct, intet gammelt fra lageret', a.href === CC + '?client_reference_id=mahope_home_direct' && v.roert.length === 0, a.href + JSON.stringify(v.roert));
}
{
  const v = verden({ host: 'mahope.tools', search: '?utm_source=foer' });
  v.location.search = '?utm_source=nu';
  const a = stripe();
  v.send('click', klik(a));
  ok('adressen læses i klikøjeblikket', a.href.includes('client_reference_id=mahope_home_nu&utm_source=nu'), a.href);
}
for (const nav of [{ doNotTrack: '1' }, { globalPrivacyControl: true }]) {
  const v = verden({ search: '?utm_source=x', nav });
  const a = stripe();
  v.send('click', klik(a));
  ok('DNT/GPC: linket er urørt, og intet gemmes ' + JSON.stringify(nav), a.href === CC && v.roert.length === 0 && v.kald[1][1].source === 'direct', a.href);
}
{
  const v = verden({ host: 'cleancopy.tools', path: '/' + 'a'.repeat(400), search: '?utm_source=' + 'b'.repeat(400) });
  const a = stripe();
  v.send('click', klik(a));
  const q = new URL(a.href).searchParams;
  ok('længderne holder sig inden for Stripes grænser', q.get('client_reference_id').length <= 200 && q.get('utm_source').length === 150);
}
{
  const v = verden();
  const katalog = JSON.parse(readFileSync(root + 'tools/stripe_catalog.json', 'utf8')).products;
  const links = Object.entries(katalog).flatMap(([key, p]) => [[key, p.payment_link], [key + '-lifetime', p.lifetime?.payment_link]]).filter(([, l]) => l);
  const forkerte = links.filter(([key, l]) => { v.kald.length = 0; v.send('click', klik(stripe(l))); return v.kald[1]?.[1].product !== key; });
  ok('hvert betalingslink i kataloget har sit produktnavn', links.length >= 16 && forkerte.length === 0, JSON.stringify(forkerte));
}

console.log(`\nsite-events: ${pass} bestået, ${fail} fejlet`);
process.exit(fail ? 1 : 0);
