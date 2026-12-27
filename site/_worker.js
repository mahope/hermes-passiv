/**
 * _worker.js — Cloudflare Pages Worker
 *
 * Two responsibilities:
 * 1. GET /scan-proxy?url=... — fetches a URL server-side (no CORS)
 * 2. Everything else — serves static assets from Pages
 *
 * This file replaces the `functions/` directory approach for
 * maximum compatibility with existing Pages projects.
 */

const TRACKING_DOMAINS = Object.freeze([
  'cleancopy.tools',
  'deskuptime.com',
  'bugbottle.dev',
  'mahope.tools',
]);
const TRACKING_DOMAIN_SET = new Set(TRACKING_DOMAINS);
const UNTRACKED_PATHS = new Set(['/api/track', '/api/stats', '/stats']);
const AUTOMATED_USER_AGENT = /googlebot|google-inspectiontool|bingbot|ahrefsbot|semrushbot|duckduckbot|applebot|chrome-lighthouse|\bbot\b|crawl|spider|curl|wget|headless|github-actions|hermes(?:health|sitemap)check|seo_check|mahope-weekly-report|python-requests|go-http-client|okhttp/i;
const STATS_TRAFFIC_KEY_LIMIT = 5000;
const STATS_SOURCE_KEY_LIMIT = 15;
const TRACKING_RATE_LIMIT = 1000;
// Navnet på den konverteringsbegivenhed, `site/track.js` sender for hvert klik
// på et Stripe-checkoutlink. Det er samme streng som `BUY_CLICK_EVENT` i
// `tools/weekly_report.py` — de to skal ikke kunne glide fra hinanden, så
// `tools/test_health_buy_click.py` dømmer parret.
const BUY_CLICK_EVENT = 'buy-click';
// Per-IP grænser pr. time for de ruter, der henter en URL eller gør tungt
// arbejde for en kaller. Målt 26/9: ingen af dem havde nogen tæller, mens de
// tre billige ruter (lookup, fulfillment, demo) alle havde. Uden en tæller er
// enhver et script en ubremset forstærker af vores Worker-kvota, og alle fire
// domæner deler den samme worker — så en løbet kvote tager også
// /api/license/validate med, altså den rute betalende kunder skal bruge.
// Tallene ligger langt over hvad et menneske bruger på en time.
const SCAN_PROXY_RATE_LIMIT = 60;
const COMPLIANCE_SCAN_RATE_LIMIT = 30;
const URL_INSPECT_RATE_LIMIT = 60;
const HEADER_CHECK_RATE_LIMIT = 60;
const CLEAN_COPY_API_RATE_LIMIT = 120;
const REPORT_RATE_LIMIT = 120;
// `/api/license/devices` er den niende licensrute, og den kom 3/10 uden
// tæller — altså den rute der netop skal findes i en browser, på samme flade som
// `/api/license/lookup`, der har 10/time pr. IP. Nøglen er 128 bit og kan ikke
// brute-forces, så dette er ikke et datalæk: det er en ubremse forstærker af vores
// egen worker-kvota, som alle fire domæner deler. 30 i timen er langt over hvad
// en kunde bruger — én listering pr. besøg plus én efter hver frigjort plads —
// og tallet er målt, ikke gættet: `tests/stripe-worker.test.mjs` kalder ruten 31
// gange og dømmer 429 på det 31., 200 på de 30 første, og at
// `/api/license/validate` stadig svarer 200 bagefter med sin egen tæller.
const LICENSE_DEVICES_RATE_LIMIT = 30;
// `/api/results` er en offentlig *udlæsning* af de resultat-begivenheder, der
// allerede ligger i `VISITS`. Den har samme slags tæller som de andre ruter, for
// den lister to præfixer pr. dag i vinduet, så et script der kører i en løkke
// koster kvota for os alle. 30 i timen er mere end en overvågning bruger.
const RESULTS_RATE_LIMIT = 30;
// Nøglen pr. dag der listes i `/api/results`. `VISITS` har også 90 dages TTL på
// trafiknøglerne, så en dag kan ikke blive ubegrænset stor — men et kunstigt
// højt tal må gøre dagen *ukomplet*, ikke forkortet. Derfor måles grænsen her
// og dagen meldes `unknown`/`partial` i stedet for at blive summeret for kort.
const RESULTS_KEY_LIMIT = 2000;
// Begivenheder der betyder «brugeren fik et resultat», altså hele definitionen
// på hvad `/api/results` tæller. Det er en **navneliste**, ikke et mønster:
// `trackEvent()` kaldes fra siderne med en streng, så et værktøj hvis
// resultatbegivenhed mangler her bliver *usynligt* i rapporten — en synlig
// mangel frem for et opdigtet tal. `tests/stripe-worker.test.mjs` dømmer at alle
// strengene findes i `site/`, så en omdøbt begivenhed gør porten rød frem for at
// tælle med i det stille.
//
// `scan-findings` og `scan-clean` er de to halvdele af *ét* resultat (5/10, så
// de aldrig begge fyrer for samme kørsel), `finish` er NIS2-vurderingerne, og
// `generate`/`generate-da` er de tre generatorer (DPA, privatliv, ro-pas).
// `compliance-report` og `report-dl` er rapporten fra compliance-værktøjerne.
// `contrast-measured` er kontrastmålingen på læserens *eget* billede eller
// gradient (6/10) — altså ikke kernens demo, der udløser den betingelse.
// Bevidst **ikke** med: `buy-click` (det er et forsøg, ikke et resultat, og salget
// står i Stripe), `scan`/`scan-failed` (et forsøg), `cta-*` (et klik på en
// knap), `ai-unavailable` (en hjælpe, der ikke virker).
const RESULT_EVENTS = Object.freeze([
  'scan-findings', 'scan-clean', 'finish', 'generate', 'generate-da',
  'compliance-report', 'report-dl', 'contrast-measured',
]);
// En sti fra `normalizeTrackedPath()` er normaliseret, men den kommer fra en
// `referer` header, som altid kan forfalskes. Derfor spejles emnerne ikke tilbage
// uden denne dom: kun ASCII med snille tegn, og under 100 karakterer — samme
// længde som normaliseringen selv. Alt andet tælles ikke og lander i `dropped`.
// Den er fælles for de to offentlige udlæsninger (`/api/results` og
// `/api/conversion`), fordi de dømmer præcis det samme og en divergerende
// stidom ville give dem to forskellige sandheder om den samme nøgle.
const TRACKED_PATH_RE = /^\/[A-Za-z0-9][A-Za-z0-9/._-]{0,99}$/;
// `/api/conversion` er det andet offentlige *udlæsning* af `VISITS`, og den har
// samme slags tæller som `/api/results` for den lister to præfixer pr. dag i
// vinduet. Den deler tællerrum med `results` pr. rute, så et script der læser
// begge i en løkke koster kvota for os alle — 30 i timen er mere end en
// overvågning af begge bruger.
const CONVERSION_RATE_LIMIT = 30;
// Nøglen pr. dag der listes i `/api/conversion`. Samme begrundelse som
// `RESULTS_KEY_LIMIT`: en kunstigt høj dag skal gøre dagen *ukomplet*, ikke
// forkortet, så den meldes `partial` og tælles ikke i stedet for at blive
// summeret for kort.
const CONVERSION_KEY_LIMIT = 2000;
// Begivenheder der betyder «denne bruger peger mod et køb». Det er **kun**
// købsintents-klik, og det er derfor de står på en anden rute end resultaterne:
// `/api/results` tæller det en værktøj *gjorde* (`RESULT_EVENTS` over), og denne
// tæller det en læser *trykkede på* med vilje til at betale. Et klik er ikke et
// salg, så intet her siger noget om indkomst — det står i Stripe.
//
// `buy-click` er den delegerede lytter i `site/track.js` på ethvert Stripe-
// checkoutlink, og `pro-card-click` er pro-kortets egen knap i scannerens
// resultat (5/10). Begge skrives af klienten med `trackEvent()`, så listen er en
// **navneliste** og ikke et mønster: `tests/stripe-worker.test.mjs` dømmer at alle
// strengene findes i `site/`, så en omdøbt begivenhed gør porten rød frem for at
// tælle med i det stille.
//
// Bevidst **ikke** med: `licenses_issued`, `waitlist`, `checkout-start`,
// `store-click`, `ai-cta` og `cta-*`. De to første er enten en udleveret nøgle
// eller en mailadresse, og de sidste er hverken køb — de er navigation.
const CONVERSION_EVENTS = Object.freeze([
  'buy-click', 'pro-card-click',
]);
const CHECKOUT_SESSION_RE = /^cs_(?:live|test)_[A-Za-z0-9]{10,200}$/;
const FULFILLMENT_PENDING_TTL_SECONDS = 3600;
const STATS_AUTH_CONTEXT = 'stats-auth-v1:';

// === Sentry: uventede fejl fra workeren ===
// Målt 1/10: `POST /api/compliance-ai` har svaret 503 «AI service not
// configured» i dagevis, fordi `OPENROUTER_API_KEY` manglede på workeren —
// ingen så det, før nogen kaldede ruten i hånden. Og 30/9 lå
// `/api/url-inspect` på 500/1101 på *hvert* kald, fordi handleren manglede
// `env`; porten fandt det, overvågningen gjorde ikke. En udgivelse der er
// ude på fire domæner og leverer licenser og betalte downloads skal kunne
// sige "jeg er død" selv.
//
// Derfor melder workerens fetch nu **kun** uventede fejl til Sentry: alt der
// er en håndteret tilstand (429, 404 på en ukendt nøgle, "forbindelsen er
// udløbet") er et Response og kaster ikke, så det når aldrig her.
// Reglerne er ikke valgfrie, og `tools/check_sentry_setup.py` dømmer dem:
//   - kun i produktion (localhost/127.0.0.1 sender ikke),
//   - ingen persondata: ingen headers, ingen cookies, ingen krop, ingen
//     query-streng. `/api/license/lookup` tager `{ order_id, email }` i
//     kroppen, så en rapport med kroppen ville være et datalæk. Mails,
//     IP-adresser og koder i fejltekst og stier skjules af `scrubEvent`,
//   - ingen traces, ingen Session Replay (det kræver samtykke),
//   - ingen auth-token og ingen source maps: begge kræver en hemmelighed,
//   - højst 5 rapporter pr. minut pr. fejl, så en fejl i en løkke ikke kan
//     brænde worker's egen kvota væk — den samme kvota betalende kunder
//     bruger til `/api/license/validate`,
//   - rapporteringen må aldrig kaste: den er pakket i sin egen try/catch,
//     så en fejl i overvågningen aldrig kan tage ruten ned med.
const SENTRY_DSN_FALLBACK = 'https://0867344cfabd4045b042facd2324b9ca@fejlspor.mahoje.dk/66';
const SENTRY_CLIENT = 'mahope-worker/1.0';
const SENTRY_MAX_PER_MINUTE = 5;
// === Sentry: uventede fejl fra en *besøgendes browser* ===
// Målt 5/10: `reportWorkerError` dækker kun fejl i workerens egen fetch. Alt
// der går galt i `site/track.js`, `text-on-image-core.js` eller en af de 300
// sider der indlæser dem, er usynligt — og det er præcis der, en købsvej dør:
// en knap der ikke reagerer efterlader ingen 500, ingen log og ingen Sentry.
// Sentry sagde «ingen uløste fejl», fordi intet blev sendt.
//
// Reglerne er de samme otte som for workerens egen fejl, plus to der kun
// giver mening for en browser. `tools/check_client_errors.py` dømmer dem:
//   - **Kun i produktion**, og kun på de fire familiedomæner — en fork eller en
//     `*.pages.dev`-forhåndsvisning må ikke fylde produktionsprojektet.
//   - **Ingen persondata, og det er håndhævet, ikke håbet.** Ruten læser *kun*
//     seks felter, og `page` udledes af `referer` server-side, aldrig af
//     klienten. Den URL en bruger indtaster ligger i query-strengen — og
//     `/compliance-site-check` tager præcis fem af dem. Derfor afvises en krop
//     med nogen anden nøgle med 400, så en ny feltnavn i `track.js` ikke kan
//     lække noget som en senere tilføjelse har tænkt på at sende.
//   - **Dæmpet to steder.** En egen tæller pr. fejl pr. minut, så en løkke
//     der kaster den *samme* fejl hvert tik ikke kan brænde kvoten væk; og en
//     egen timekvota pr. besøgende, så en der kaster en ny fejltekst hvert tik
//     heller ikke kan. Begge er adskilt fra workerens tæller, fordi den deler
//     kvota med `/api/license/validate`.
const CLIENT_ERROR_MAX_PER_MINUTE = 3;
const CLIENT_ERROR_MAX_PER_HOUR = 20;
const CLIENT_ERROR_FIELDS = new Set(['message', 'name', 'file', 'line', 'col', 'kind']);
const CLIENT_ERROR_KINDS = new Set(['error', 'unhandledrejection']);
const browserSentrySeen = new Map();

const SENTRY_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);
const SENTRY_DSN_RE = /^https:\/\/([a-f0-9]{32})@([a-z0-9.-]+)\/(\d+)$/;
// Nøgle → tidspunkt. Pr. isolate, som de andre tællere i denne fil.
const sentrySeen = new Map();

function sentryTarget(env) {
  const raw = (env && typeof env.SENTRY_DSN === 'string' && env.SENTRY_DSN) || SENTRY_DSN_FALLBACK;
  const m = raw.match(SENTRY_DSN_RE);
  if (!m) return null;
  return {
    publicKey: m[1],
    dsn: raw,
    endpoint: `https://${m[2]}/api/${m[3]}/envelope/`,
  };
}

function sentryRateLimited(key) {
  const now = Date.now();
  // Skaleringen tømmer nøgler, der ikke er brugt for nylig, så et kortlivt
  // worker-isolate ikke kan vokse i en time. Ved 60 nøgler er der langt mere
  // end nok; de ældste ryttes væk.
  for (const [k, t] of sentrySeen) if (now - t > 60_000) sentrySeen.delete(k);
  const last = sentrySeen.get(key) || 0;
  if (now - last < 60_000 / SENTRY_MAX_PER_MINUTE) return true;
  sentrySeen.set(key, now);
  if (sentrySeen.size > 60) {
    for (const [k, t] of [...sentrySeen].sort((a, b) => a[1] - b[1]).slice(0, 20)) sentrySeen.delete(k);
  }
  return false;
}

function sentryFrames(error) {
  const stack = String((error && error.stack) || '');
  if (!stack) return undefined;
  // Kun filnavn og linje. Absolutte stier fra byggemaskinen er værdiløse og
  // kan røbe strukturen af maskinen.
  const frames = [];
  for (const line of stack.split('\n').slice(1, 51)) {
    const m = line.match(/\(?([^()\s]+):(\d+):(\d+)\)?\s*$/);
    if (!m) continue;
    frames.push({ filename: m[1].split('/').slice(-2).join('/'), lineno: Number(m[2]), colno: Number(m[3]) });
  }
  return frames.length ? { frames } : undefined;
}

// Rensning af alt der sendes. En fejltekst eller en sti kan bære en mail, en
// licensnøgle eller et download-token, selv om ingen har lagt dem i et felt.
const SCRUB_HIDDEN = '[skjult]';
const SCRUB_KEPT_PARAMS = new Set(['page', 'sort', 'status', 'id']);

// Klipper uden at efterlade en stump: et halvt token er for kort til at blive
// genkendt som en kode, så det sidste, overskårne ord ryger med.
function cutText(value, max) {
  const text = String(value);
  if (text.length < max) return text;
  const cut = text.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), 0)) || SCRUB_HIDDEN;
}

// Et ord på 16 tegn eller mere er en kode, medmindre det kan læses: en slug
// (`saadan-goer-du-2026`), et funktionsnavn eller en KONSTANT_MED_STREGER.
function looksLikeCode(word) {
  if (/^[A-Z]{2,}(?:_[A-Z]{2,})+$/.test(word)) return false;
  const parts = word.split(/[-_]/);
  if (parts.filter((part) => /\d/.test(part)).length > 1) return true;
  return !parts.every((part) =>
    /^(?:[a-z]{0,24}|[A-Za-z][a-z]+(?:[A-Z][a-z]+)*|\d{1,4}|[a-z]{1,4}\d{1,2})$/.test(part));
}

function scrubText(value) {
  return cutText(value, 4000)
    .replace(/"[^]*"(?:\.\.\.)? is not valid JSON/g, `${SCRUB_HIDDEN} is not valid JSON`)
    .replace(/(JSON Parse error:[^"]*)"[^]*"/g, `$1${SCRUB_HIDDEN}`)
    .replace(/("[^"]{1,60}"\s*:\s*)(?:"(?:[^"\\]|\\.)*"?|[^\s,"{}[\]]+)/g, `$1${SCRUB_HIDDEN}`)
    .replace(/\/\/[^/\s@]+@/g, `//${SCRUB_HIDDEN}@`)
    .replace(/[\p{L}\p{M}\p{N}_.+%-]+(?:@|%40)[\p{L}\p{M}\p{N}_.-]+/giu, SCRUB_HIDDEN)
    .replace(/\b(bearer|basic)\s+[^\s"']+/gi, `$1 ${SCRUB_HIDDEN}`)
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, SCRUB_HIDDEN)
    .replace(/(?<![\w:])(?:[a-f0-9]{0,4}:){3,7}[a-f0-9]{0,4}(?![\w:])/gi, SCRUB_HIDDEN)
    .replace(/(?<![\w:])(?=[a-f0-9]{0,4}::)[a-f0-9:]{3,9}(?![\w:])/gi, SCRUB_HIDDEN)
    .replace(/([\w.[\]-]+)(=|%3D)([^\s&"'<>]+)|[\w~%-]{16,}/gi, (word, name, sign, content) => {
      if (name === undefined) return looksLikeCode(word) ? SCRUB_HIDDEN : word;
      return SCRUB_KEPT_PARAMS.has(name) && /^[\w.~-]+$/.test(content) ? word : `${name}${sign}${SCRUB_HIDDEN}`;
    });
}

function scrubValue(value) {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, scrubValue(inner)]));
  }
  return value;
}

// Kaster aldrig. Fejler rensningen, er fejltypen det eneste der sendes.
function scrubEvent(event) {
  const { event_id, timestamp, platform, level, logger, ...rest } = event;
  const fixed = { event_id, timestamp, platform, level, logger };
  try {
    return { ...fixed, ...scrubValue(rest) };
  } catch {
    const type = event.exception.values[0].type;
    return { ...fixed, exception: { values: [{ type: /^[A-Za-z]{1,40}$/.test(type) ? type : 'Error' }] } };
  }
}

// Den faktiske afsendelse. Uddelt af workerens egne fejl og af
// `/api/client-error`, så der kun er én sted der taler envelope-protokollen —
// og så en ændring i formatet ikke kan ramme den ene og ikke den anden.
// `sdk_name` er en hjælpeparameter for denne funktion, ikke en del af
// begivenheden, så den pakkes ud i stedet for at blive sendt som felt.
// Hændelsen har ingen `length`: modtageren læser den bogstaveligt, og med
// `length: 0` blev hver rapport læst som tom og gik tabt.
async function sendSentryEnvelope(target, event, ctx) {
  const { sdk_name: sdkName, ...unscrubbed } = event;
  const payload = scrubEvent(unscrubbed);
  const envelope =
    `${JSON.stringify({ event_id: payload.event_id, sent_at: payload.timestamp, dsn: target.dsn })}\n` +
    `${JSON.stringify({ type: 'event' })}\n` +
    `${JSON.stringify({ ...payload, sdk: { name: sdkName, version: '1.0.0' } })}\n`;
  const post = fetch(target.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-sentry-envelope',
      'x-sentry-auth': `Sentry sentry_version=7, sentry_client=${SENTRY_CLIENT}, sentry_key=${target.publicKey}`,
    },
    body: envelope,
  }).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(post);
  else await post;
}

async function reportWorkerError(request, url, error, env, ctx, route) {
  try {
    if (!url || SENTRY_LOCAL_HOSTS.has(url.hostname)) return;
    const target = sentryTarget(env);
    if (!target) return;
    const name = cutText((error && error.name) || 'Error', 200);
    const message = cutText((error && error.message) || error || 'ukendt fejl', 1000);
    if (sentryRateLimited(`${name}:${message}`)) return;

    const eventId = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    const sentAt = new Date().toISOString();
    const event = {
      event_id: eventId,
      timestamp: sentAt,
      platform: 'javascript',
      level: 'error',
      logger: 'worker',
      // Ingen persondata: hverken IP, user-agent, headers, cookies eller krop.
      // Path er ok — den er ruten, ikke den der spurgte om den.
      request: { url: `${url.origin}${url.pathname}`, method: String(request.method || 'GET') },
      exception: { values: [{
        type: name,
        value: message,
        ...(sentryFrames(error) ? { stacktrace: sentryFrames(error) } : {}),
      }] },
      tags: { route: String(route || 'ukendt') },
      sdk_name: 'sentry.javascript.worker',
    };
    await sendSentryEnvelope(target, event, ctx);
  } catch {
    // Overvågning må aldrig tage ruten ned. Denne tomme catch er hele
    // pointen med at rapporteringen er sin egen funktion.
  }
}

// Egen tæller til browserfejl. Adskilt fra `sentrySeen` på vilje: den
// workerens tæller deler kvota med `/api/license/validate`, så en besøgendes
// løkke må ikke kunne æde den. Samme opbygning, samme 60 sekunders vindue.
function browserSentryRateLimited(key) {
  const now = Date.now();
  for (const [k, t] of browserSentrySeen) if (now - t > 60_000) browserSentrySeen.delete(k);
  const last = browserSentrySeen.get(key) || 0;
  if (now - last < 60_000 / CLIENT_ERROR_MAX_PER_MINUTE) return true;
  browserSentrySeen.set(key, now);
  if (browserSentrySeen.size > 60) {
    for (const [k, t] of [...browserSentrySeen].sort((a, b) => a[1] - b[1]).slice(0, 20)) browserSentrySeen.delete(k);
  }
  return false;
}

// `/api/client-error` — en uventet fejl i en besøgendes browser.
//
// Ruten er bevidst *ikke* en spejling af `/api/track`: den tager imod data fra
// klienten, så den eneste trygge måde at løse «send ikke noget brugeren har
// skrevet» på er slet ikke at læse det. Derfor:
//   - `page` kommer fra `referer`, server-side. `track.js` sender den slet ikke.
//   - `file` skæres ned til filnavnet. Et script-URL med query-streng er
//     sjældent, men det er derfor reglen skærer i stedet for at stole.
//   - Alt andet end de seks felter giver 400, så feltet kan ikke vokse ind i
//     et læk uden at ruten siger fra.
// Kroppen læses aldrig ind i andre felter, og der lægges ingen headers,
// cookies eller user-agent i rapporten — kun routen, som er en rute.
async function handleClientError(request, url, env, ctx) {
  try {
    if (request.method !== 'POST') {
      return privateJsonResp({ ok: false, error: 'POST only' }, 405);
    }
    const domain = trackingDomain(url);
    if (!domain) return privateJsonResp({ ok: false, error: 'Unknown site.' }, 404);
    // Samme krav som `/api/track`: en fejlrapport må ikke kunne sendes fra en
    // fremmed side, ellers er Sentry-projektet en åben skraldespand for alle
    // der vil fylde det med støj.
    if (request.headers.get('origin') !== url.origin || isCrossSiteRequest(request, url)) {
      return privateJsonResp({ ok: false, error: 'Same-origin requests only.' }, 403);
    }
    const referer = request.headers.get('referer');
    if (!referer) return privateJsonResp({ ok: false, error: 'Same-origin referer required.' }, 403);
    let refererUrl;
    try { refererUrl = new URL(referer); } catch { return privateJsonResp({ ok: false, error: 'Invalid referer.' }, 400); }
    if (refererUrl.origin !== url.origin) {
      return privateJsonResp({ ok: false, error: 'Same-origin referer required.' }, 403);
    }
    if (isAutomatedRequest(request)) return privateJsonResp({ ok: true });
    if (SENTRY_LOCAL_HOSTS.has(url.hostname)) return privateJsonResp({ ok: true });
    const target = sentryTarget(env);
    if (!target) return privateJsonResp({ ok: false }, 503);

    let body;
    try { body = await request.json(); } catch { return privateJsonResp({ ok: false, error: 'Invalid JSON.' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return privateJsonResp({ ok: false, error: 'Invalid payload.' }, 400);
    }
    for (const key of Object.keys(body)) {
      if (!CLIENT_ERROR_FIELDS.has(key)) {
        return privateJsonResp({ ok: false, error: 'Unexpected field.' }, 400);
      }
    }
    const kind = CLIENT_ERROR_KINDS.has(body.kind) ? body.kind : 'error';
    // `error.name` er kort og kontrolleret af browseren (`TypeError` og
    // søskende). `error.message` er ikke: `throw new Error(tekst)` med
    // brugerens egen tekst kan ende her, så den klemmes og ryddes for
    // linjeskift — det er den eneste vej ind i rapporten hvor noget
    // brugeren har skrevet *kan* komme, og den er derfor kortest mulig.
    const name = cutText(String(body.name || 'Error').replace(/[^\w .()<>[\]]/g, ''), 80) || 'Error';
    const message = cutText(String(body.message || '').replace(/\s+/g, ' ').trim(), 300);
    if (!message) return privateJsonResp({ ok: false, error: 'No message.' }, 400);
    const file = cutText(String(body.file || '').split('?')[0].split('#')[0].split('/').pop(), 120);
    const line = Number.isInteger(body.line) && body.line >= 0 && body.line < 1e7 ? body.line : null;
    const col = Number.isInteger(body.col) && body.col >= 0 && body.col < 1e7 ? body.col : null;

    // `normalizeTrackedPath` klipper ved 100 bytes. Klip ved en skråstreg først,
    // så en kode i stien ikke bliver til en stump rensningen ikke genkender.
    if (refererUrl.pathname.length > 96) {
      refererUrl.pathname = refererUrl.pathname.slice(0, refererUrl.pathname.lastIndexOf('/', 96) + 1);
    }
    const route = normalizeTrackedPath(refererUrl.pathname);
    if (browserSentryRateLimited(`${name}:${message}`)) {
      return privateJsonResp({ ok: false, error: 'Too many reports.' }, 429);
    }
    // Timekvota pr. besøgende i KV, som `handleTrack` gør. Uden den kan én
    // besøgende med en beskyldig cyklus sende tusindvis af forskellige fejl,
    // fordi nøglen pr. fejl kun dæmper gentagelser af *den samme*.
    const visitor = await visitorHash(request, domain);
    const hourKey = `ce:v1:${domain}:${Math.floor(Date.now() / 3600000)}:${visitor}`;
    const hourHits = parseInt((await env.VISITS.get(hourKey)) || '0', 10);
    if (hourHits >= CLIENT_ERROR_MAX_PER_HOUR) {
      return privateJsonResp({ ok: false, error: 'Too many reports.' }, 429);
    }
    await env.VISITS.put(hourKey, String(hourHits + 1), { expirationTtl: 7200 });

    const eventId = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    const event = {
      event_id: eventId,
      timestamp: new Date().toISOString(),
      platform: 'javascript',
      level: 'error',
      logger: 'browser',
      // Ingen persondata: ingen IP, ingen user-agent, ingen headers, ingen
      // cookies, ingen krop. `url` er origin + den normaliserede rute, og
      // ruten kommer fra `referer` — aldrig fra klienten.
      request: { url: `${url.origin}${route}`, method: 'POST' },
      exception: { values: [{
        type: name,
        value: message,
        ...(file || line !== null
          ? { stacktrace: { frames: [{ filename: file || 'ukendt', ...(line !== null ? { lineno: line } : {}), ...(col !== null ? { colno: col } : {}) }] } }
          : {}),
      }] },
      tags: { route, source: 'browser', kind },
      sdk_name: 'sentry.javascript.browser',
    };
    await sendSentryEnvelope(target, event, ctx);
    return privateJsonResp({ ok: true }, 202);
  } catch {
    // Samme regel som `reportWorkerError`: overvågningen må aldrig give en
    // besøgende en fejl i stedet for sit resultat. Klienten læser aldrig
    // svaret — den bruger sendBeacon — så 202 her er det mest præcise.
    return privateJsonResp({ ok: true }, 202);
  }
}

// Pakker rutedispatcheren, så en uventet fejl bliver en ren 500 *og* en
// Sentry-rapport i stedet for Cloudflares 1101. Skrevet som en wrapper og ikke
// som et try/catch rundt i ruten, fordi kroppen så kan stå uændret — 215
// linjer af hvidflytning i en diff skjuler den ene linje der betyder noget.
function guard(handler) {
  return async function guardedFetch(request, env, ctx) {
    try {
      return await handler(request, env, ctx);
    } catch (err) {
      // Først her fanges en fejl. Alt andet i filen er håndterede tilstande
      // med deres egen status, så det er kun *uventede* fejl der lander her —
      // og mutationen i testen kører `54fcc7e`-koden igennem for at bevise at.
      let url = null;
      try { url = new URL(request.url); } catch { /* ugyldig URL: intet at vedhænte */ }
      await reportWorkerError(request, url, err, env, ctx, url ? url.pathname : 'ukendt-url');
      return new Response('Internal error', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
  };
}

export default {
  fetch: guard(async (request, env, ctx) => {
    const url = new URL(request.url);
    const path = url.pathname;

    // === Route: scan-proxy ===
    if (path === '/scan-proxy') {
      return handleScanProxy(request, url, env);
    }

    // === Route: AI Compliance Assistant ===
    if (path === '/api/compliance-ai') return handleComplianceAI(request, env);

    // === Route: page profiler ===
    if (path === '/api/profile') return handleProfile(request, url, env);

    // === Route: waitlist signup ===
    if (path === '/api/waitlist') return handleWaitlist(request, env);

    // === Route: cookieless visit tracking ===
    if (path === '/api/track') return handleTrack(request, url, env);
    if (path === '/api/stats') return handleStats(request, url, env);
    if (path === '/api/results') return handleResults(request, url, env);
    if (path === '/api/conversion') return handleConversion(request, url, env);

    // === Route: uventede JS-fejl fra besøgerens browser ===
    if (path === '/api/client-error') return handleClientError(request, url, env, ctx);

    // === Route: self-monitoring health check ===
    if (path === '/api/health') return handleHealth(url, env);

    // === Route: hvilke betalte downloads der faktisk kan leveres lige nu ===
    if (path === '/api/paid-files') return handlePaidFiles(url, env);

    // === Route: arkiver der er taget ud af repoet (opgave 28) ===
    // Cloudflare Pages fjerner ikke slettede assets, så en arkivfil der forsvinder
    // fra git ligger stadig i CDN'en og kan hentes — med gammel kode og gammel
    // tekst. 1.5.3 lovede "nothing leaves your browser", mens license.js poster
    // nøglen til mahope.tools. Kildesandheden er `tools/retired_downloads.json`,
    // og `tools/check_retired_downloads.py` fejler hvis de to er uenige — eller
    // hvis et arkiv er slettet i git-historikken uden at stå nogen af steder.
    //
    // 1.3.3 er den anden slettede fil, der stadig svarede 200: dens index.html
    // lovede "$19/year" for et produkt uden product_key (opgave 37/38).
    //
    // 1.2.0 er den tredje, og den var værre: `page-profile --activate` blev
    // stoppet af Cloudflare med 403 Error 1010, fordi klienten sende
    // `Python-urllib/3.x` som User-Agent. Målt 1/10 kl. 07:26 UTC — stadig 200
    // med 13588 byte, altså en køber kunne hente den udgave og aldrig aktivere
    // sin nøgle. 1.2.1 sender en User-Agent, så den gamle fil skal pege på den.
    // 1.2.2 tilføjer `--json` til `--compare`, så diffet er data og ikke tekst.
    const RETIRED_DOWNLOADS = {
    '/downloads/clean-copy-firefox-v1.5.3.zip': '/downloads/clean-copy-firefox-v1.5.4.zip',
    '/downloads/eaa-scanner-desktop-src-1.3.3.zip': '/downloads/eaa-scanner-desktop-src-1.3.4.zip',
    '/downloads/page-profile/page-profile-1.2.0.tar.gz': '/downloads/page-profile/page-profile-1.2.2.tar.gz',
    '/downloads/page-profile/page-profile-1.2.1.tar.gz': '/downloads/page-profile/page-profile-1.2.2.tar.gz',
    };
    if (RETIRED_DOWNLOADS[path]) {
      return Response.redirect(new URL(RETIRED_DOWNLOADS[path], request.url).toString(), 301);
    }

    // === Route: download counting for /downloads/* files ===
    // Betalte bundle-filer sælges via Stripe og må ikke kunne hentes frit
    if (/^\/downloads\/compliance-bundle/.test(path)) return new Response('Not found', { status: 404 });
    if (path.startsWith('/downloads/')) return handleDownload(request, url, env);

    // === Routes: Clean Copy Pro licensing ===
    if (path === '/api/license/activate') return handleLicenseActivate(request, env);
    if (path === '/api/license/lookup') return handleLicenseLookup(request, env);
    if (path === '/api/license/validate') return handleLicenseValidate(request, env);
    if (path === '/api/license/deactivate') return handleLicense(request, env, 'deactivate');
    if (path === '/api/license/devices') return handleLicenseDevices(request, env);

    // === Route: EUComply Pro report (server-side analysis, license-gated) ===
    if (path === '/api/report') return handleReport(request, env);

    // === Route: Clean Copy API (HTML → Markdown) ===
    if (path === '/api/clean-copy') return handleCleanCopyAPI(request, env);

    // === Route: Security Headers Checker ===
    if (path === '/api/header-check') return handleHeaderCheck(request, url, env);

    // === Route: Compliance Site Check (9 checks, server-side) ===
    if (path === '/api/compliance-scan') return handleComplianceScan(request, url, env);

    // === Route: bugbottle live demo (receive + list reports) ===
    if (path === '/api/bugbottle-demo') return handleBugbottleDemo(request, url, env);

    // === Route: BugBottle inbox for every Mahope site (mail via Resend) ===
    if (path === '/api/bugreport') return handleBugreport(request, url, env);

    // === Routes: Stripe (levering af licenser og downloads) ===
    if (path === '/api/stripe-webhook') return handleStripeWebhook(request, env, ctx);
    if (path === '/api/stripe/fulfillment') return handleStripeFulfillment(request, url, env, ctx);
    if (path.startsWith('/api/download/')) return handlePaidDownload(url, env);

    // === Route: IndexNow key verification (key file generated on the fly) ===
    if (path.startsWith('/indexnow-')) {
      return new Response(path.slice('/indexnow-'.length), {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    // === Route: Clean Copy Pro checkout URL (dynamic embed) ===
    if (path === '/api/checkout') return handleCheckout(request, url, env);

    // === Route: URL Inspector (redirect chain + security headers) ===
    if (path === '/api/url-inspect') return handleUrlInspect(request, url, env);

    if (path.startsWith('/api/')) return new Response('Not found', { status: 404 });

    // === Route: Danish posts moved from /blog to /da/blog (301) ===
    const DA_BLOG_REDIRECTS = {
    'cookie-consent-gdpr-2026': true,
    'dbbaftale-webbureau': true,
    'eaa-frister-2026': true,
    'eaa-haandhaevelse-2026': true,
    'gdpr-boeder-2026': true,
    '/da/blog/gdpr-webbureau-da': true,
    'gdpr-webbureau-da': true,
    'gratis-eaa-saetninger': true,
    'gratis-nis2-vaerktoejer': true,
    'kopier-tabel-fra-pdf': true,
    'kopier-tabel-hjemmeside-til-excel': true,
    'kopier-tabel-hjemmeside-til-notion': true,
    'nis2-guide-da': true,
    'nis2-leverandoerkaede-sikkerhed': true,
    'pris-tilgaengelighedsgennemgang': true,
    'teknisk-seo-tjek-hjemmeside': true,
    'tilgaengeligheds-overlays-eaa': true,
    'tilgaengelighedsscanner-cli': true,
    'wcag-22-aendringer': true,
    };
    const daMatch = path.match(/^\/blog\/([a-z0-9-]+)\/?(?:#.*)?$/);
    if (daMatch && DA_BLOG_REDIRECTS[daMatch[1]]) {
      return Response.redirect(new URL(`/da/blog/${daMatch[1]}`, request.url).toString(), 301);
    }

    // Iter 244: gdpr-rolle-webbureau was a near-duplicate of gdpr-webbureau-da
    // (same H2 structure). Merged: 301 the duplicate to the canonical DA post.
    const DA_BLOG_DUP_REDIRECTS = {
      'gdpr-rolle-webbureau': 'gdpr-webbureau-da',
    };
    const dupSlug = path.replace(/^\/da\/blog\//, '').replace(/\/$/, '');
    if (DA_BLOG_DUP_REDIRECTS[dupSlug]) {
      return Response.redirect(
        new URL(`/da/blog/${DA_BLOG_DUP_REDIRECTS[dupSlug]}`, request.url).toString(),
        301
      );
    }

    // Iter 242: 19 English posts were wrongly moved to /da/blog in iter 241.
    // They are back under /blog; redirect the old /da/blog paths.
    const EN_BLOG_BACK_REDIRECTS = {
    'accessibility-audit-cost': true,
    'copy-as-markdown-chrome-extension': true,
    'copy-clean-text-from-website': true,
    'copy-from-chatgpt-into-word': true,
    'copy-table-from-website-to-excel': true,
    'copy-table-website-iphone-ipad': true,
    'eaa-deadline-2026': true,
    'free-accessibility-testing-tools': true,
    'free-nis2-assessment-tools': true,
    'gdpr-agency-role': true,
    'how-to-write-accessibility-statement': true,
    'html-to-markdown-converter': true,
    'html-to-markdown-vscode': true,
    'meta-tag-checker': true,
    'open-graph-checker': true,
    'paste-into-obsidian-clean-markdown': true,
    'paste-without-formatting-chrome': true,
    'url-to-markdown-converter': true,
    'wcag-22-what-changes': true,
    };
    const enBackMatch = path.match(/^\/da\/blog\/([a-z0-9-]+)\/?(?:#.*)?$/);
    if (enBackMatch && EN_BLOG_BACK_REDIRECTS[enBackMatch[1]]) {
      return Response.redirect(new URL(`/blog/${enBackMatch[1]}`, request.url).toString(), 301);
    }

    // === Redirect old DA slugs to new (iter 460: renamed 5 DA mirrors) ===
    const DA_SLUG_REDIRECTS = {
      'pris-tilgaengelighedsgennemgang': 'hvad-koster-tilgaengelighedsgennemgang',
      'ren-tekst-fra-hjemmeside': 'kopier-ren-tekst-fra-hjemmeside',
      'tjek-hjemmeside-hastighed-uden-lighthouse': 'tjek-hastighed-uden-lighthouse',
      'kopier-tabel-fra-pdf': 'kopier-tabel-fra-pdf-til-excel',
      'open-graph-tjekker': 'open-graph-tjekker-guide',
    };
    const daSlugMatch = path.match(/^\/da\/blog\/([a-z0-9-]+)\/?(?:#.*)?$/);
    if (daSlugMatch && DA_SLUG_REDIRECTS[daSlugMatch[1]]) {
      return Response.redirect(new URL(`/da/blog/${DA_SLUG_REDIRECTS[daSlugMatch[1]]}`, request.url).toString(), 301);
    }

    // === Redirect cleancopy.tools' two duplicate homepages (iter: canonical dublet) ===
    // `site/clean-copy.html` is the front page *and* was published a second
    // time as `/clean-copy` (and `/da/clean-copy`), byte-identical, canonical
    // pointing at `/`. Two URLs for one page, which search engines collapse —
    // worse when the duplicate carries a buy button. `build_sites.py` no longer
    // publishes the files; this keeps old inbound links alive as a real 301.
    // Host-scoped on purpose: `/clean-copy` is a 404 on the other three
    // domains, and redirecting it to their home page would be a lie.
    if (trackingDomain(url) === 'cleancopy.tools') {
      const CANONICAL_HOME_REDIRECTS = {
        '/clean-copy': '/',
        '/da/clean-copy': '/da/',
      };
      const canonKey = path.replace(/\/+$/, '') || '/';
      if (CANONICAL_HOME_REDIRECTS[canonKey]) {
        return Response.redirect(new URL(CANONICAL_HOME_REDIRECTS[canonKey], request.url).toString(), 301);
      }
    }

    // === Route: everything else — serve static assets ===
    try {
      const response = await env.ASSETS.fetch(request);
      // If the asset exists, return it
      if (response.status !== 404) return response;
    } catch {
      // ASSETS.fetch throws when no matching asset
    }

    // Fallback: a real 404 with the site's own not-found page (Danish under /da/)
    const nfPath = path.startsWith('/da/') ? '/da/404.html' : '/404.html';
    const nf = await env.ASSETS.fetch(new Request(new URL(nfPath, request.url), { headers: request.headers }));
    return new Response(nf.body, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  }),
};

async function handleDownload(request, url, env) {
  const file = url.pathname.slice('/downloads/'.length).split('?')[0];
  const response = await env.ASSETS.fetch(new Request(new URL(url.pathname, request.url), request));
  const domain = trackingDomain(url);
  if (response.ok && domain && env.VISITS) {
    try {
      await recordTraffic(env, request, domain, 'download', file);
    } catch {}
  }
  return response;
}

/**
 * Reduce a response header to a type/subtype we are willing to echo back.
 *
 * `handleScanProxy` puts the target's own `Content-Type` in its error text, and
 * that text lands in `/scan`'s result box. A header is attacker-controlled:
 * `Content-Type: application/json<img src=x onerror=…>` survives `fetch`, so
 * without this the scanned site decides what markup our own page writes. Only
 * the RFC 9110 token characters are kept, and nothing longer than 80 — so the
 * message can name the type without ever carrying markup.
 */
function safeContentType(value) {
  const clean = String(value || '')
    .replace(/[^A-Za-z0-9!#$%*+.^_`|~/\-;,= ]/g, '')
    .slice(0, 80);
  return clean || 'an unknown content type';
}

// Hvor mange sider ét kald på `/scan-proxy` må hente. De **to ruter er ulige**:
// `/scan` læser præcis den side du skrev, uden at følge links, så hver linje
// koster én hentning, og `SCAN_PROXY_MAX_URLS = 5` er fem sider pr. kørsel.
// `/api/compliance-scan` følger derimod links til de juridiske sider, så dens
// loft er `CSC_MAX_PAGES = 12` pr. kald. `tools/check_scan_page_claims.py`
// dømmer at de to tal ikke kan glide fra hinanden — eller fra klientens tekst.
const SCAN_PROXY_MAX_URLS = 5;
// Et sitemap-kald må læse flere sider end et manuelt kald, fordi bureauet ikke
// selv har valgt dem en ad gangen — de kommer fra sidens egen sitemap. 20 sider
// er nok til at dække de fleste kundesider, og stort nok til at en fejl ikke
// tager hele kvoten.
const SITEMAP_MAX_URLS = 20;
// Ét kald må ikke hente fem sider hver med sin egen fulde timeout: runtime'en
// dræber en arbejdsløs anmodning, og kunden ville få en 502 uden at vide hvor
// langt den nåede. 25 s er rigeligt til fem sider der svarer normalt, og
// `Math.min` med resten af budgettet gør den **sidste** side ikke stå med et
// timeout runtime'en dræber under sig.
const SCAN_PROXY_BATCH_MS = 25000;
const SCAN_PROXY_ONE_MS = 10000;

/**
 * Hent en sitemap og udtræk alle side-URL'er. Følger sitemap-indekser
 * (sitemap der peger på andre sitemaps) op til 2 niveau dyb, og afviser
 * alt der ikke er en offentlig http(s)-adresse.
 */
async function fetchSitemapUrls(sitemapUrl, request, env) {
  const parsed = parseTargetUrl(sitemapUrl);
  if (!parsed) {
    return { error: 'Invalid sitemap URL — pass a full http:// or https:// address.', status: 400 };
  }
  if (!targetIsPublic(parsed)) {
    return { error: 'That host cannot be scanned. Only public websites can be scanned — local and private network addresses are not reachable from here.', status: 400 };
  }
  const limited = await rateLimitIp(request, env, 'scan-proxy', SCAN_PROXY_RATE_LIMIT);
  if (limited) {
    return { error: 'Too many scans this hour. Try again later.', status: 429 };
  }
  const allUrls = [];
  const queue = [{ url: parsed.toString(), depth: 0 }];
  const seen = new Set();
  while (queue.length > 0 && allUrls.length < SITEMAP_MAX_URLS) {
    const { url: currentUrl, depth } = queue.shift();
    if (seen.has(currentUrl)) continue;
    seen.add(currentUrl);
    let response;
    try {
      const { response: res } = await followChecked(currentUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'HermesPassiv-Scanner/1.0 (compliance scanner; +https://mahope.tools)',
          'Accept': 'application/xml,text/xml,*/*',
        },
      });
      response = res;
    } catch (err) {
      continue;
    }
    const text = await response.text();
    const locRegex = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
    let match;
    const childSitemaps = [];
    while ((match = locRegex.exec(text)) !== null) {
      const u = match[1].trim();
      if (!u || !/^https?:\/\//i.test(u)) continue;
      if (/\.xml($|\?)/i.test(u) || /sitemap/i.test(u)) {
        if (depth < 2 && !seen.has(u)) childSitemaps.push(u);
      } else {
        allUrls.push(u);
      }
    }
    for (const child of childSitemaps) queue.push({ url: child, depth: depth + 1 });
  }
  if (allUrls.length === 0) {
    return { error: 'No page URLs found in the sitemap. Make sure it is a valid XML sitemap.', status: 400 };
  }
  const unique = [];
  const seenUrls = new Set();
  for (const u of allUrls) {
    const key = cscNormalizeUrl(u) || u;
    if (!seenUrls.has(key)) {
      seenUrls.add(key);
      unique.push(u);
    }
  }
  if (unique.length > SITEMAP_MAX_URLS) {
    return { error: `Sitemap has ${unique.length} pages — only the first ${SITEMAP_MAX_URLS} were scanned.`, status: 400, urls: unique.slice(0, SITEMAP_MAX_URLS) };
  }
  return { urls: unique };
}

/**
 * Læs én side. Samme fejlsvar som den gamle rute gav, pr. side, så et kald med
 * én URL svarer præcis som før — det er hele grunden til at formen er delt.
 */
async function scanProxyReadPage(targetUrl, signal) {
  const { response } = await followChecked(targetUrl.toString(), {
    method: 'GET',
    signal,
    headers: {
      'User-Agent': 'HermesPassiv-Scanner/1.0 (compliance scanner; +https://mahope.tools)',
      'Accept': 'text/html,application/xhtml+xml,*/*',
    },
  });

  const contentType = safeContentType(response.headers.get('content-type'));
  if (!contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
    return { ok: false, status: 400,
      error: `Target returned ${contentType} — not an HTML page. Only HTML pages can be scanned.` };
  }

  const text = await response.text();
  const MAX_SIZE = 500 * 1024;
  if (text.length > MAX_SIZE) {
    return { ok: false, status: 413,
      error: `Page is too large (${(text.length / 1024).toFixed(0)} KB). Maximum is 500 KB.` };
  }

  return { ok: true, html: text, url: targetUrl.toString(), size: text.length };
}

/**
 * Handle the scan-proxy endpoint.
 * Fetches a URL server-side and returns the HTML as JSON.
 *
 * `?url=` tager **én URL pr. linje**, op til SCAN_PROXY_MAX_URLS. Ét URL
 * svarer i den gamle form, så GitHub Action'en, alt hvad der har kaldt ruten
 * siden den blev skrevet, og enhver klient der læser `html` bliver ved med at
 * virke. Flere URL'er svarer i `multi`-formen med én rapport pr. side.
 */
async function handleScanProxy(request, url, env) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };

  // Preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  let targetUrlParam;
  let sitemapParam;

  if (request.method === 'POST') {
    try {
      const body = await request.json();
      targetUrlParam = body.url || null;
      sitemapParam = body.sitemap || null;
    } catch {
      return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers });
    }
  } else {
    targetUrlParam = url.searchParams.get('url');
    sitemapParam = url.searchParams.get('sitemap');
  }

  const isSitemap = !!sitemapParam;
  const maxUrls = isSitemap ? SITEMAP_MAX_URLS : SCAN_PROXY_MAX_URLS;
  if (sitemapParam) {
    const sitemapResult = await fetchSitemapUrls(sitemapParam, request, env);
    if (sitemapResult.error) {
      return new Response(JSON.stringify({ ok: false, error: sitemapResult.error }), { status: sitemapResult.status || 400, headers });
    }
    targetUrlParam = sitemapResult.urls.join('\n');
  }

  // Validate URL parameter
  if (!targetUrlParam) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Missing ?url= or ?sitemap= parameter' }),
      { status: 400, headers }
    );
  }

  // Én URL pr. linje. Gentagne linjer tælles én gang — samme side to gange er
  // samme svar, og den må hverken spise budget to gange eller få to kort.
  const rå = targetUrlParam.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
  const settes = [];
  for (const r of rå) {
    // En tom nøgle betyder «kun scheme og/eller skråstreger» — 'https://',
    // 'http://', '///'. Den er præcis den tegnsfejl 400'en herunder er skrevet
    // til at fange, så den må ALDRIG bruges som adgangsbetingelse: før denne
    // rettelse forsvandt sådanne linjer stille, og gik de alle tabt, blev
    // `sider` tom og `sider[0].error` kastede en TypeError, så denne åbne rute
    // svarede 500 uden en eneste sætning. En linje med tom nøgle identificeres
    // derfor på sin egen rå tekst — den kan ikke dedupes på normaliseringen,
    // fordi den ikke har nogen.
    const nøgle = cscNormalizeUrl(r);
    if (!settes.some(x => (cscNormalizeUrl(x) || x) === (nøgle || r))) settes.push(r);
  }
  if (settes.length > maxUrls) {
    return new Response(JSON.stringify({ ok: false,
      error: 'Scan up to ' + maxUrls + ' pages at a time — you sent ' + settes.length + '. Run them in batches.' }),
      { status: 400, headers });
  }

  // En ugyldig linje er et 400 med hele linjen, også når de andre er gyldige:
  // en bureau der har indsat en tegnsfej ville ellers få to rapporter og en
  // stille skuffelse for den tredje. Samme regel som `/api/compliance-scan`.
  const targetUrls = [];
  for (const raw of settes) {
    const parsed = parseTargetUrl(raw);
    if (!parsed) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Invalid URL — pass a full http:// or https:// address, or just the domain. (' + raw + ')' }),
        { status: 400, headers }
      );
    }

    // Samme værn som på den betalte rapportrute. Uden det hentede denne åbne rute
    // loopback, RFC1918, link-local og CGNAT og *gav body'en tilbage til kalderen*,
    // altså en informationsudlæsning der ikke kræver en licens. Den skal også
    // ligge her, fordi de to ruter ellers ville svare forskelligt på samme URL.
    // Hop-værnet kommer herfra: følger vi kæden med redirect:'follow', ser
    // runtime'en den, og et offentligt mål der 302er ind i 169.254.169.254 er
    // det samme som at skrive den private adresse direkte.
    if (!targetIsPublic(parsed)) {
      return new Response(
        JSON.stringify({ ok: false, error: 'That host cannot be scanned. Only public websites can be scanned — local and private network addresses are not reachable from here.' }),
        { status: 400, headers }
      );
    }
    targetUrls.push(parsed);
  }

  // Tælleren før selve hentningen: en rute der henter en URL for en kaller er
  // en forstærker af vores kvote, så den skal være dækket inden arbejdet starter.
  // **Én slot pr. side**, ikke ét pr. kald — ellers blev fem sider gratis, fordi de
  // kom i samme kasse. Det er præcis den kvote-per-tid den gamle ene-URL-rute havde,
  // så en læser der scanner én ad gangen har præcis samme budget. Tælles
  // *efter* valideringen, så et kald med en ugyldig linje ikke brænder kvote.
  for (let i = 0; i < targetUrls.length; i++) {
    const flere = await rateLimitIp(request, env, 'scan-proxy', SCAN_PROXY_RATE_LIMIT);
    if (flere) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Too many scans this hour. Try again later.' }),
        { status: 429, headers }
      );
    }
  }

  // Ét abort for hele kaldet og ét pr. side. Uden det kunne den tredje af fem sider
  // bruge hele sin egen timeout efter at de to første brugte hver sin, og
  // runtime'en dræbte kaldet mens det stadig ventede på svar.
  const batch = new AbortController();
  const deadline = Date.now() + SCAN_PROXY_BATCH_MS;
  const batchTimer = setTimeout(() => batch.abort(), SCAN_PROXY_BATCH_MS);
  const sider = [];
  try {
    for (const target of targetUrls) {
      const en = new AbortController();
      const stop = setTimeout(
        () => en.abort(),
        Math.max(1, Math.min(SCAN_PROXY_ONE_MS, deadline - Date.now()))
      );
      const vedBatch = () => en.abort();
      batch.signal.addEventListener('abort', vedBatch);
      try {
        const side = await scanProxyReadPage(target, en.signal);
        side.url = target.toString();
        sider.push(side);
      } catch (err) {
        sider.push({ ok: false, status: 502,
          error: `Could not fetch the page: ${err.message || 'Unknown error'}`,
          url: target.toString() });
      } finally {
        clearTimeout(stop);
        batch.signal.removeEventListener('abort', vedBatch);
      }
    }
  } finally {
    clearTimeout(batchTimer);
  }

  // Ét URL svarer i den gamle form, med pr. sides egen status. GitHub Action'en,
  // alt hvad der har kaldt ruten siden den blev skrevet, og enhver klient der
  // læser `html`, skal blive ved med at virke — og en 413 på en for stor side
  // må ikke blive en 200 med `failed: 1`.
  if (sider.length === 1) {
    const en = sider[0];
    if (!en.ok) {
      return new Response(JSON.stringify({ ok: false, error: en.error, url: en.url }),
        { status: en.status || 502, headers });
    }
    return new Response(
      JSON.stringify({ ok: true, html: en.html, url: en.url, size: en.size }),
      { status: 200, headers }
    );
  }

  const okSider = sider.filter(s => s.ok);
  // Hvis ingen af dem kom igennem, er det et fejlsvar — ikke to rækker fejltekster,
  // som om kunden havde fået sine sider læst.
  if (okSider.length === 0) {
    // `sider[0]` kan ikke være undefined, så længe hver `targetUrls`-indgang
    // skriver præcis én side (try *eller* catch). Skulle en fremtidig afvigelse
    // bryde det, skal svaret stadig være en læsbar 502 og ikke en TypeError fra
    // en åben rute.
    return new Response(JSON.stringify({ ok: false, error: sider[0]?.error || 'No pages were scanned.' }),
      { status: 502, headers });
  }

  return new Response(
    JSON.stringify({
      ok: true,
      multi: true,
      requested: targetUrls.length,
      scanned: okSider.length,
      failed: sider.length - okSider.length,
      pages: sider,
      version: '2.0',
    }),
    { status: 200, headers }
  );
}
/**
 * Handle the page-profile endpoint.
 * GET /api/profile?url=... — fetches the page server-side and returns
 * a structured profile (meta, OG, JSON-LD, headings, alt, security)
 * with a 21-point weighted score and letter grade. Mirrors the CLI.
 */
async function handleProfile(request, url, env) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });

  // === Rate limit: max 30 profiles per visitor per day (UTC) ===
  // Keeps server-side fetching bounded so the free API can run unattended.
  if (env && env.VISITS) {
    try {
      const vh = await visitorHash(request);
      const rlKey = `pprl:${dailySalt()}:${vh}`;
      const used = parseInt((await env.VISITS.get(rlKey)) || '0', 10);
      if (used >= 30) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'Daily profile limit reached (30). Please come back tomorrow — the limit resets at midnight UTC.',
            limitReached: true,
          }),
          { status: 429, headers }
        );
      }
      await env.VISITS.put(rlKey, String(used + 1), { expirationTtl: 2 * 86400 });
    } catch { /* rate-limit must never block a working answer */ }
  }

  const targetUrlParam = url.searchParams.get('url');
  if (!targetUrlParam) {
    return new Response(JSON.stringify({ ok: false, error: 'Missing ?url= parameter' }), { status: 400, headers });
  }

  // Samme regel som på de tre andre ruter med en kaldersstyret URL. Denne rute
  // svarede 400 «Invalid URL» på `?url=example.com` (målt live 6/10), mens
  // /api/url-inspect svarede 200 på samme streng. Svaret fortæller både `url` og
  // `final_url`, og begge skal være den adresse der faktisk blev læst.
  const targetUrl = parseTargetUrl(targetUrlParam);
  if (!targetUrl) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid URL — pass a full http:// or https:// address, or just the domain.' }), { status: 400, headers });
  }
  // never profile ourselves — infinite loop risk
  if (/(^|\.)hermes-passiv\.pages\.dev$/.test(targetUrl.hostname)) {
    return new Response(JSON.stringify({ ok: false, error: 'Cannot profile this site itself.' }), { status: 400, headers });
  }
  // Målt 30/9 af review: ruten er åben, henter en kaldersstyret URL og
  // *returnerer tekst fra den* — titel, beskrivelse, overskrifter og hreflang.
  // Uden dette var den en fuld læseprimitiv mod private adresser, gratis.
  if (!targetIsPublic(targetUrl)) {
    return new Response(JSON.stringify({ ok: false, error: 'That host cannot be profiled. Only public websites can be profiled — local and private network addresses are not reachable from here.' }), { status: 400, headers });
  }

  let resp;
  let finalUrl;
  try {
    // Hop for hop, som /scan-proxy og /api/header-check. Med `redirect:
    // 'follow'` ser targetIsPublic() kun første hop, så et offentligt mål der
    // 302er ind i 169.254.169.254 blev hentet alligevel — og analyzeHtml() lagde
    // title, description, overskrifter og hreflang fra den side i svaret.
    // Målt af review 29/9; ruten var den sidste af fire.
    const hop = await followChecked(targetUrl.toString(), {
      method: 'GET',
      headers: { 'User-Agent': 'HermesPassiv-PageProfile/1.0 (+https://mahope.tools/page-profile)', Accept: 'text/html,application/xhtml+xml,*/*' },
    });
    resp = hop.response;
    finalUrl = hop.finalUrl;
  } catch (err) {
    // En privat hop er besøgerens adresse, ikke vores driftstid — 400 som de to
    // andre ruter, så siden kan sige hvad der faktisk skete.
    if (err.privateTarget || err.tooManyHops) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 400, headers });
    }
    return new Response(JSON.stringify({ ok: false, error: `Could not fetch the page: ${err.message || 'unknown error'}` }), { status: 502, headers });
  }

  const html = await resp.text();
  const MAX_SIZE = 500 * 1024;
  if (resp.status >= 400) {
    return new Response(JSON.stringify({ ok: false, error: `The page returned HTTP ${resp.status}. Check that the URL is correct and publicly reachable.` }), { status: 200, headers });
  }
  if (html.length > MAX_SIZE) {
    return new Response(JSON.stringify({ ok: false, error: `Page is too large (${(html.length / 1024).toFixed(0)} KB). Maximum is 500 KB.` }), { status: 413, headers });
  }

  const profile = analyzeHtml(html, {
    finalUrl,
    status: resp.status,
    hsts: resp.headers.has('strict-transport-security'),
    csp: resp.headers.has('content-security-policy'),
    xfo: resp.headers.has('x-frame-options'),
    xcto: resp.headers.has('x-content-type-options'),
  });
  const scored = scoreProfile(profile);

  return new Response(JSON.stringify({ ok: true, url: targetUrl.toString(), final_url: finalUrl, status: resp.status, ...profile, ...scored }), { status: 200, headers });
}

const PP_WEIGHTS = {
  title_present: 2, title_length_ok: 1,
  meta_description_present: 2, meta_description_length_ok: 1,
  canonical_present: 1.5,
  og_title_present: 1, og_description_present: 1, og_image_present: 1,
  twitter_card_present: 0.5,
  json_ld_present: 1,
  h1_count_ok: 1,
  images_alt_ok: 2,
  hsts_present: 1, csp_present: 1, xfo_present: 0.5, xcto_present: 0.5,
  lang_present: 1, charset_present: 0.5,
  https: 1,
  no_hreflang_issues: 0.5,
};
const PP_MAX = Object.values(PP_WEIGHTS).reduce((a, b) => a + b, 0);

function analyzeHtml(html, net) {
  const getAttr = (attrs, name) => {
    for (let i = 0; i < attrs.length; i++) if (attrs[i][0] === name || attrs[i][0].toLowerCase() === name) return attrs[i][1];
    return null;
  };
  const meta = { title: null, description: null, canonical: null, language: null, charset: null, og: {}, twitter: {}, hreflang: [] };
  const headings = { h1: [], h2: [], h3: [], h4: [], h5: [], h6: [] };
  const images = { total: 0, with_alt: 0, without_alt: 0 };
  let jsonLdBlocks = 0;
  const jsonLdTypes = [];
  let currentHeading = null;

  // charset from early bytes/meta
  const csMatch = html.slice(0, 2048).match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i);
  if (csMatch) meta.charset = csMatch[1].toLowerCase();

  // JSON-LD blocks via regex over raw HTML (script content not needed beyond @type)
  const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = ldRe.exec(html)) !== null) {
    jsonLdBlocks++;
    try {
      const data = JSON.parse(m[1].trim());
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        if (item && typeof item === 'object' && item['@type']) {
          if (Array.isArray(item['@type'])) jsonLdTypes.push(...item['@type'].map(String));
          else jsonLdTypes.push(String(item['@type']));
        }
      }
    } catch { /* invalid JSON-LD counts as block but no type */ }
  }

  // tag-level parsing with a simple regex scanner (Workers have no DOMParser)
  const tagRe = /<(\/?)(title|meta|link|h[1-6]|img|html)\b([^>]*)>/gi;
  while ((m = tagRe.exec(html)) !== null) {
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrStr = m[3];
    // parse attributes
    const attrs = [];
    const attrRe = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) attrs.push([am[1].toLowerCase(), am[2] ?? am[3] ?? am[4] ?? '']);

    if (closing) {
      if (tag === 'title') meta.title = (meta.titleRaw || '').trim().slice(0, 300) || null;
      if (currentHeading) { headings[currentHeading].push((headings[currentHeading + '_raw'] || '').trim()); delete headings[currentHeading + '_raw']; currentHeading = null; }
      continue;
    }

    if (tag === 'title') { meta.titleRaw = ''; continue; }
    if (tag === 'html') { const lang = getAttr(attrs, 'lang'); if (lang && !meta.language) meta.language = lang; continue; }

    if (tag === 'meta') {
      const name = (getAttr(attrs, 'name') || '').toLowerCase();
      const prop = (getAttr(attrs, 'property') || '').toLowerCase();
      const content = getAttr(attrs, 'content');
      const httpEquiv = (getAttr(attrs, 'http-equiv') || '').toLowerCase();
      if (name === 'description' && content && !meta.description) meta.description = content.trim();
      else if (prop === 'og:title' && content) meta.og.title = content;
      else if (prop === 'og:description' && content) meta.og.description = content;
      else if (prop === 'og:image' && content) meta.og.image = content;
      else if (name === 'twitter:card' && content) meta.twitter.card = content;
      else if (httpEquiv === 'content-type' && content && !meta.charset) {
        const c = content.match(/charset=([\w-]+)/i); if (c) meta.charset = c[1].toLowerCase();
      }
      continue;
    }

    if (tag === 'link') {
      const rel = (getAttr(attrs, 'rel') || '').toLowerCase();
      const href = getAttr(attrs, 'href');
      if (rel === 'canonical' && href && !meta.canonical) meta.canonical = href;
      else if (rel === 'alternate' && href && getAttr(attrs, 'hreflang')) meta.hreflang.push({ lang: getAttr(attrs, 'hreflang'), href });
      continue;
    }

    if (/^h[1-6]$/.test(tag)) { currentHeading = tag; headings[tag + '_raw'] = ''; continue; }

    if (tag === 'img') {
      images.total++;
      if (getAttr(attrs, 'alt') !== null && getAttr(attrs, 'alt').trim() !== '') images.with_alt++;
      else images.without_alt++;
      continue;
    }
  }

  // capture text inside the currently-open title/heading tags between matches:
  // simpler approach — extract title and heading texts with dedicated scans
  if (!meta.title) {
    const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (t) meta.title = t[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 300) || null;
  }
  delete meta.titleRaw;
  for (const lvl of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
    delete headings[lvl + '_raw'];
    headings[lvl] = headings[lvl].filter(Boolean);
    if (headings[lvl].length === 0) {
      // fallback scan for this level
      const re = new RegExp(`<${lvl}[^>]*>([\\s\\S]*?)</${lvl}>`, 'gi');
      let hm; const texts = [];
      while ((hm = re.exec(html)) !== null && texts.length < 50) {
        const txt = hm[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (txt) texts.push(txt);
      }
      headings[lvl] = texts;
    } else {
      headings[lvl] = headings[lvl].filter(Boolean);
    }
  }

  return {
    title: meta.title,
    title_length: meta.title ? meta.title.length : 0,
    meta_description: meta.description,
    meta_description_length: meta.description ? meta.description.length : 0,
    canonical: meta.canonical,
    language: meta.language,
    charset: meta.charset,
    og: meta.og,
    twitter: meta.twitter,
    json_ld_count: jsonLdBlocks,
    json_ld_types: [...new Set(jsonLdTypes)].slice(0, 20),
    headings,
    images,
    hreflang_count: meta.hreflang.length,
    security: { hsts: !!net.hsts, csp: !!net.csp, xfo: !!net.xfo, xcto: !!net.xcto },
    https: net.finalUrl.startsWith('https://'),
  };
}

function scoreProfile(r) {
  let s = 0;
  const penalties = [];
  if (r.title) {
    s += PP_WEIGHTS.title_present;
    if (r.title_length >= 20 && r.title_length <= 70) s += PP_WEIGHTS.title_length_ok;
    else penalties.push(`Title length (${r.title_length} chars) outside recommended 20-70`);
  } else penalties.push('Missing <title>');

  if (r.meta_description) {
    s += PP_WEIGHTS.meta_description_present;
    if (r.meta_description_length >= 50 && r.meta_description_length <= 165) s += PP_WEIGHTS.meta_description_length_ok;
    else penalties.push(`Meta description length (${r.meta_description_length} chars) outside recommended 50-165`);
  } else penalties.push('Missing meta description');

  if (r.canonical) s += PP_WEIGHTS.canonical_present;
  if (r.og.title) s += PP_WEIGHTS.og_title_present;
  if (r.og.description) s += PP_WEIGHTS.og_description_present;
  if (r.og.image) s += PP_WEIGHTS.og_image_present;
  if (r.twitter.card) s += PP_WEIGHTS.twitter_card_present;
  if (r.json_ld_count > 0) s += PP_WEIGHTS.json_ld_present;

  const h1c = r.headings.h1.length;
  if (h1c === 1) s += PP_WEIGHTS.h1_count_ok;
  else if (h1c > 1) penalties.push(`Multiple H1 tags (${h1c}) — should be exactly 1`);
  else penalties.push('Missing H1 tag');

  if (r.images.total > 0) {
    const ratio = r.images.with_alt / r.images.total;
    if (ratio >= 0.9) s += PP_WEIGHTS.images_alt_ok;
    else if (ratio >= 0.5) s += PP_WEIGHTS.images_alt_ok * 0.5;
    else penalties.push(`Low alt-text coverage: ${r.images.with_alt}/${r.images.total} images have alt`);
  } else s += PP_WEIGHTS.images_alt_ok;

  if (r.security.hsts) s += PP_WEIGHTS.hsts_present;
  if (r.security.csp) s += PP_WEIGHTS.csp_present;
  if (r.security.xfo) s += PP_WEIGHTS.xfo_present;
  if (r.security.xcto) s += PP_WEIGHTS.xcto_present;
  if (r.language) s += PP_WEIGHTS.lang_present;
  if (r.charset) s += PP_WEIGHTS.charset_present;
  if (r.https) s += PP_WEIGHTS.https;
  if (r.hreflang_count > 0) s += PP_WEIGHTS.no_hreflang_issues;

  s = Math.round(s * 10) / 10;
  const pct = (s / PP_MAX) * 100;
  const grade = pct >= 90 ? 'A' : pct >= 75 ? 'B' : pct >= 55 ? 'C' : pct >= 35 ? 'D' : 'F';
  return { score: s, max_score: PP_MAX, grade, penalties };
}

/**
 * Handle the AI Compliance Assistant endpoint.
 * Accepts a user question, calls OpenRouter (Ox Alpha / fallback),
 * and returns the answer as JSON.
 */
async function handleComplianceAI(request, env) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  // GET = capability probe. It reads one env var, spends no OpenRouter call,
  // takes no rate-limit slot and writes nothing, so the page can find out
  // whether the assistant is switched on *before* the visitor writes a
  // question — instead of letting them type one and then telling them to
  // contact the site owner. Measured 1/10: with no key, every POST is a 503
  // saying exactly that, on a page that is in the sitemap.
  //
  // It is a read, so GET changing nothing here is deliberate, and `available`
  // separates "not switched on" from "broken right now": the second keeps the
  // retry, the first must not send the visitor round in circles.
  if (request.method === 'GET') {
    return new Response(
      JSON.stringify({ ok: true, available: Boolean(env.OPENROUTER_API_KEY) }),
      { status: 200, headers }
    );
  }

  if (request.method !== 'POST') {
    return new Response(
      JSON.stringify({ ok: false, error: 'POST only' }),
      { status: 405, headers }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(
      JSON.stringify({ ok: false, error: 'Invalid JSON body' }),
      { status: 400, headers }
    );
  }

  const question = (body.question || '').trim().slice(0, 2000);
  if (!question) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Missing question' }),
      { status: 400, headers }
    );
  }

  const harmful = /(how\s+to\s+hack|exploit|sql\s+injection|malware|illegal)/i;
  if (harmful.test(question)) {
    return new Response(
      JSON.stringify({ ok: false, error: 'I can only answer compliance-related questions. Please rephrase.' }),
      { status: 400, headers }
    );
  }

  const apiKey = env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return new Response(
      JSON.stringify({ ok: false, error: 'AI service not configured. Contact the site owner.' }),
      { status: 503, headers }
    );
  }

  // === Rate limit: max 20 questions per visitor per day (UTC) ===
  // Keeps OpenRouter spend bounded so the assistant can run unattended.
  //
  // The slot is taken before the upstream call and *given back* if that call
  // fails (see releaseAiSlot below). A 502 from OpenRouter is our outage, not
  // the visitor spending their allowance, and the client retries — so without
  // the refund one bad minute cost a visitor three of twenty slots and the page
  // then told them the daily limit was reached. The refund is what makes the
  // client's single retry free of quota, as the CEO queue requires.
  let aiSlotTaken = false;
  let aiSlotKey = null;
  let aiSlotValue = null;
  if (env.VISITS) {
    try {
      const vh = await visitorHash(request);
      const rlKey = `airl:${dailySalt()}:${vh}`;
      const used = parseInt((await env.VISITS.get(rlKey)) || '0', 10);
      if (used >= 20) {
        try {
          const hk = `airl-hit:${dailySalt()}`;
          const hp = parseInt((await env.VISITS.get(hk)) || '0', 10);
          await env.VISITS.put(hk, String(hp + 1), { expirationTtl: 2 * 86400 });
        } catch { /* best-effort */ }
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'Daily question limit reached (20). Please come back tomorrow — the limit resets at midnight UTC.',
            limitReached: true,
          }),
          { status: 429, headers }
        );
      }
      await env.VISITS.put(rlKey, String(used + 1), { expirationTtl: 2 * 86400 });
      aiSlotTaken = true;
      aiSlotKey = rlKey;
      aiSlotValue = used + 1;
    } catch { /* rate-limit must never block a working answer */ }

    // Anonymous usage counter (no content stored) for /api/stats visibility.
    try {
      const cKey = 'ai-ask-count';
      const prev = parseInt((await env.VISITS.get(cKey)) || '0', 10);
      await env.VISITS.put(cKey, String(prev + 1), { expirationTtl: 365 * 86400 });
    } catch { /* counting is best-effort */ }
  }


  const systemPrompt = `You are a practical EU digital compliance expert for small web agencies (1-50 employees). You answer questions about:

1. **EAA (European Accessibility Act)** — WCAG 2.1/2.2 AA requirements, accessibility statements, enforcement since June 2025, exemptions for micro-enterprises
2. **NIS2 Directive** — cybersecurity requirements for digital service providers, vendor security assessments, incident reporting (24h/72h), supply chain security
3. **GDPR** — data processing agreements, controller vs processor roles, cookie consent, subject access requests, data breach notification
4. **Practical compliance** — documentation templates, contract clauses, audit checklists, implementing compliance without a dedicated team

Guidelines:
- Be PRACTICAL and ACTIONABLE. Give specific steps, not just theory.
- Reference exact regulation articles where relevant (e.g., NIS2 Art. 20, GDPR Art. 28, EAA Annex I).
- If you don't know something, say so honestly — don't make up regulation numbers.
- Keep answers concise but complete. Aim for 2-5 paragraphs unless the question needs more.
- Use plain English, not legalese.
- IMPORTANT: You are NOT a lawyer. Always include a brief disclaimer when giving specific legal interpretation.
- End with a practical next-step suggestion where appropriate.

The user's site is: https://mahope.tools — a free resource with an EAA scanner, platform guides, and compliance templates. Mention it only when directly relevant to their question.`;

  const openRouterUrl = 'https://openrouter.ai/api/v1/chat/completions';
  const payload = {
    model: 'openrouter/auto',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: question },
    ],
    max_tokens: 1500,
    temperature: 0.3,
  };

  // Hand the daily slot back when the upstream call failed. Best-effort: a
  // visitor who loses a slot we cannot refund is a far smaller harm than a
  // response that hangs on a KV write.
  //
  // KV har ingen atomisk decrement, så dette er en read-modify-write og kan
  // løbe ind i en tabt opdatering. Målt 30/9 af review: to samtidige
  // forespørgsler kan begge læse 5, begge skrive 6, og så refunderer den ene
  // ned til 5 — altså en kvote, der drifter *mod* at blive delt ud. Derfor
  // gemmer vi den værdi vi faktisk skrev, og refunderer kun ned til den, hvis
  // den stadig er den seneste. Det gør refusionen til det konservative valg:
  // en kasse kan miste et tal, men aldrig finde på flere.
  async function releaseAiSlot() {
    if (!aiSlotTaken || !env.VISITS || !aiSlotKey) return;
    aiSlotTaken = false;
    try {
      const cur = parseInt((await env.VISITS.get(aiSlotKey)) || '0', 10);
      // Kun ned til det vi selv skrev. Hvis nogen anden har rykket tælleren
      // siden, ved vi ikke om de fik et svar, så vi rører ikke ved det.
      if (cur === aiSlotValue && cur > 0) {
        await env.VISITS.put(aiSlotKey, String(cur - 1), { expirationTtl: 2 * 86400 });
      }
    } catch { /* best-effort */ }
  }

  try {
    const orResponse = await fetch(openRouterUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://mahope.tools',
        'X-Title': 'Hermes Passiv Compliance AI',
      },
      body: JSON.stringify(payload),
    });

    if (!orResponse.ok) {
      const errText = await orResponse.text().catch(() => 'Unknown error');
      await releaseAiSlot();
      return new Response(
        JSON.stringify({ ok: false, error: 'The AI service is temporarily unavailable. Please try again in a moment.' }),
        { status: 502, headers }
      );
    }

    const data = await orResponse.json();
    const answer = (data.choices?.[0]?.message?.content || '').trim();

    if (!answer) {
      // Målt 30/9 af review: OpenRouter svarede *200* — vi fik altså et svar,
      // bare uden indhold. Det er ikke vores nedetid, så kvoten bliver stående,
      // og det er endeligt (400) så klienten ikke genkalder: en tom kompletion er
      // typisk en filtrering, og at genkalde den tre gange for det samme
      // spørgsmål ville brænde kvote *og* penge på et svar der ikke kommer.
      // Refusionen er reserveret til `!orResponse.ok` og netværksfejlen, hvor
      // vi reelt ikke fik noget svar.
      return new Response(
        JSON.stringify({ ok: false, error: 'The assistant could not answer that. Please rephrase your question.' }),
        { status: 400, headers }
      );
    }

    headers['Content-Type'] = 'application/json';
    return new Response(
      JSON.stringify({ ok: true, answer }),
      { status: 200, headers }
    );
  } catch (err) {
    await releaseAiSlot();
    return new Response(
      JSON.stringify({ ok: false, error: 'Network error contacting the AI service. Please try again.' }),
      { status: 502, headers }
    );
  }
}
/**
 * Cookieless visit tracking.
 *
 * Privacy: no cookies, no localStorage, no cross-site identifiers.
 * A daily salt (rotates at 00:00 UTC) is hashed with the visitor IP so
 * unique counts work without ever storing an IP address. Each pageview is
 * an event key, so concurrent writes cannot overwrite a shared counter.
 */

function dailySalt() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

async function visitorHash(request, scope = '') {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const ua = request.headers.get('user-agent') || '';
  const data = new TextEncoder().encode(scope ? `${dailySalt()}|${scope}|${ip}|${ua}` : `${dailySalt()}|${ip}|${ua}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    },
  });
}

function privateJsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

async function statsAuthToken(env) {
  // /api/stats' egen hemmelighed. Før dette var den mailnøglen, så den nøgle der
  // sender købermail fra orders@mahope.dk også gav adgang til salgstotal, og en
  // lækket mailnøgle lækkede begge. STATS_TOKEN tages først, og mailnøglen er
  // kun fallback, så Mads kan sætte den nye nøgle uden at rapporten eller en
  // kunde låses ude — og-tokenet er byte-identisk med det gamle, fordi
  // STATS_AUTH_CONTEXT er uændret.
  const secret = String(env.STATS_TOKEN || env.RESEND_API_KEY || '');
  if (!secret) return '';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(STATS_AUTH_CONTEXT + secret));
  return hex(new Uint8Array(digest));
}

async function readKvCounter(env, key) {
  try {
    const raw = await env.VISITS.get(key);
    if (raw === null || !/^(?:0|[1-9]\d*)$/.test(String(raw))) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Clean Copy Pro licensing.
 *
 * Design: license keys are random 32-hex tokens generated server-side,
 * stored in KV (lic:<key> → JSON record). No HMAC needed because the key
 * itself is the secret and never leaves the customer. Activation binds a
 * device fingerprint (hashed) — max 5 devices per key, re-activating the
 * same device is free. Validation is idempotent and rate-limit friendly.
 *
 * Keys are issued server-side after verified payment. Manual issuance is
 * available via `node tools/license-admin.js issue N`.
 */

const LICENSE_MAX_DEVICES = 5;

/**
 * Normaliser en `rec.devices`-post til `{ device_id, first_seen, last_seen }`.
 *
 * Før 3/10 var hver post en ren streng, så en gammel nøgle har **ingen** dato at
 * vise kunden. Nye aktiveringer gemmer et objekt, så `/license-lookup` kan
 * fortælle hvilken maskine der sidst var i brug — uden det kan kunden ikke se
 * hvilken af tre maskiner der skal frigøres. Objektformen er derfor additiv:
 * `deviceList` læser begge, og intet andet sted i workeren rører feltet direkte.
 */
function deviceList(rec) {
  return (rec.devices || []).map(d => {
    if (d && typeof d === 'object' && typeof d.id === 'string') {
      return { device_id: d.id, first_seen: d.first_seen || null, last_seen: d.last_seen || d.first_seen || null };
    }
    return { device_id: String(d), first_seen: null, last_seen: null };
  });
}

/** Enheds-id'et i en post, uanset om den er streng (før 3/10) eller objekt. */
function deviceIdOf(post) {
  return (post && typeof post === 'object') ? post.id : post;
}

/**
 * `POST /api/license/devices` — hvilke maskiner sidder på nøglen.
 *
 * Findes kun fordi kunden ellers ikke kan frigøre en plads: `device_id` er en
 * maskineidentitet, klienten danner den selv (uuid, hostname, tilfældig streng),
 * så **ingen** kunde kan gætte den, og appen har ingen deaktiveringsknap. Uden
 * denne listering er en kunde der rammer 409 kun skrive til Mads.
 *
 * Adgangskravet er selve nøglen, ikke ordreference og mail: nøglen er den
 * hemmelighed hele licensemodellen bygger på («the key itself is the secret»),
 * og den er det kunden har. Svaret nævner hverken kunde, mail eller ord, og
 * røber intet der kan bruges på en anden nøgle.
 *
 * Ruten har sin egen time-tæller pr. IP, som de otte andre licens- og
 * scanningsruter har. Se `LICENSE_DEVICES_RATE_LIMIT`.
 */
async function handleLicenseDevices(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
  }
  // GET må ikke ændre noget, og en listering skal ikke kunne ligge i en
  // link-scanner, såkun POST.
  if (request.method !== 'POST') {
    return jsonResp({ ok: false, error: 'POST only' }, 405);
  }
  if (!env.VISITS) {
    return jsonResp({ ok: false, error: 'Service temporarily unavailable.' }, 503);
  }
  // Før nøglen læses: en løbet kvote tager også `/api/license/validate` med,
  // altså den rute betalende kunder skal bruge. Sætningen er skrevet til
  // `/license-lookup`s egen 429-gren, der lægger «Try again later» på, fordi
  // tælleren er pr. igangværende klokketime — det samme som resten af siden.
  const limited = await rateLimitIp(request, env, 'license-devices', LICENSE_DEVICES_RATE_LIMIT);
  if (limited) {
    return jsonResp({ ok: false, error: 'Too many machine lookups this hour.' }, 429);
  }
  let body;
  try { body = await request.json(); } catch {
    return jsonResp({ ok: false, error: 'Bad request.' }, 400);
  }
  const key = String(body.license_key || '').trim().toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(key)) {
    return jsonResp({ ok: false, error: 'Invalid license key format.' }, 400);
  }
  const recRaw = await env.VISITS.get(`lic:${key}`);
  if (!recRaw) {
    return jsonResp({ ok: false, error: 'License key not found. Check for typos.' }, 404);
  }
  let rec;
  try { rec = JSON.parse(recRaw); } catch { rec = { devices: [] }; }
  const now = new Date().toISOString();
  if (rec.status === 'revoked') {
    return jsonResp({ ok: false, error: 'This license has been revoked.' }, 403);
  }
  if (rec.expires_at && rec.expires_at < now) {
    return jsonResp({ ok: false, error: 'This license has expired.' }, 403);
  }
  let devices = deviceList(rec);
  // Gamle nøkler har ingen dato. Skriver vi dem ikke her, vilde en kunde med tre
  // ældre maskiner se «onbekendt» tre gange og ikke kunne vælge — så brugtidspunktet
  // skrives, fordi kunden netop har læst siden. `devices` læses igen bagefter,
  // ellers ville svaret sende de `null` den lige blev skrevet væk fra.
  if (devices.some(d => !d.last_seen)) {
    rec.devices = (rec.devices || []).map(post => (typeof post === 'object' && post.id)
      ? post
      : { id: String(post), first_seen: now, last_seen: now });
    await env.VISITS.put(`lic:${key}`, JSON.stringify(rec));
    devices = deviceList(rec);
  }
  return jsonResp({
    ok: true,
    product: rec.product || null,
    plan: rec.plan || 'pro-yearly',
    expires_at: rec.expires_at || null,
    ...lifetimeField(rec),
    max_devices: rec.max_devices || LICENSE_MAX_DEVICES,
    devices_in_use: devices.length,
    devices: devices.map(d => ({
      device_id: d.device_id,
      first_seen: d.first_seen,
      last_seen: d.last_seen,
    })),
  });
}

async function handleLicenseActivate(request, env) {
  return handleLicense(request, env, 'activate');
}

async function handleLicenseValidate(request, env) {
  return handleLicense(request, env, 'validate');
}

async function handleLicense(request, env, mode) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
  }
  if (request.method !== 'POST') {
    return jsonResp({ ok: false, error: 'POST only' }, 405);
  }
  if (!env.VISITS) {
    return jsonResp({ ok: false, error: 'Service temporarily unavailable.' }, 503);
  }
  try {
    const body = await request.json();
    const key = String(body.license_key || '').trim().toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(key)) {
      return jsonResp({ ok: false, error: 'Invalid license key format.' }, 400);
    }

    const recRaw = await env.VISITS.get(`lic:${key}`);
    if (!recRaw) {
      return jsonResp({ ok: false, error: 'License key not found. Check for typos or contact support.' }, 404);
    }
    let rec;
    try { rec = JSON.parse(recRaw); } catch { rec = { devices: [] }; }

    const now = new Date().toISOString();
    if (rec.status === 'revoked') {
      return jsonResp({ ok: false, error: 'This license has been revoked.' }, 403);
    }
    if (rec.expires_at && rec.expires_at < now) {
      const home = (STRIPE_PRODUCTS[rec.product] && STRIPE_PRODUCTS[rec.product].home) || 'https://mahope.tools/';
      return jsonResp({ ok: false, valid: false, error: `License expired. Renew at ${home}` }, 403);
    }
    // Nøgler er bundet til ét produkt (ældre nøgler uden kendt produkt accepteres).
    // Aktivering af en Stripe-nøgle kræver produktet, så en billig nøgle ikke
    // kan låse et dyrere produkt op ved blot at udelade feltet.
    const wanted = String(body.product || '').trim();
    const stripeKey = !!STRIPE_PRODUCTS[rec.product];
    if (stripeKey && mode === 'activate' && !wanted) {
      return jsonResp({ ok: false, error: 'Missing product.' }, 400);
    }
    if (wanted && stripeKey && wanted !== rec.product) {
      return jsonResp({ ok: false, valid: false, error: 'This license key is for another product.' }, 403);
    }
    const maxDevices = rec.max_devices || LICENSE_MAX_DEVICES;

    // `instance_id` is accepted as an alias for `device_id`, and it is not a
    // guess: the shipped DeskUptime/Transmute binaries address their machine
    // with the Lemon Squeezy field name `instance_id` (measured in the
    // `desktop-v0.2.7` release of mahope/deskuptime), and repointing a URL is a
    // much smaller fix for those apps than renaming the field in Rust. Without
    // this alias, a repointed app gets a hard 400 on the one call it can make.
    //
    // `instance_name` is deliberately NOT accepted. The same binaries send a
    // human label there ("Mads' MacBook"), not a stable machine identity, and
    // their own deactivate call uses `instance_id` — so binding a device slot
    // to the label would spend one of the customer's three machines on
    // something deactivate could never free.
    const device = String(body.device_id || body.instance_id || '').slice(0, 128);
    if (!device) {
      return jsonResp({ ok: false, error: 'Missing device_id.' }, 400);
    }

    // Alle tre nedenstående modes sammenligner på **id**, aldrig på hele
    // posten: fra 3/10 er en post `{ id, first_seen, last_seen }`, så en
    // `.includes(device)` ville aldrig finde en allerede bundet maskine, og
    // hver aktivering ville tælle som en ny enhed indtil grænsen så den fejle
    // med 409 på en kunde der bare genaktiverede. `deviceList` læser begge
    // former, så en nøgle fra før ændringen stadig virker.
    const bound = deviceList(rec);

    // Deactivate mode: frigør enheden, så licensen kan flyttes til en ny maskine.
    if (mode === 'deactivate') {
      const kept = bound.filter(d => d.device_id !== device);
      if (kept.length !== bound.length) {
        rec.devices = kept.map(d => {
          const old = (rec.devices || []).find(x => deviceIdOf(x) === d.device_id);
          return (old && typeof old === 'object') ? old : { id: d.device_id, first_seen: d.first_seen, last_seen: d.last_seen };
        });
        await env.VISITS.put(`lic:${key}`, JSON.stringify(rec));
      }
      return jsonResp({ ok: true, deactivated: kept.length !== bound.length, devices_in_use: kept.length });
    }

    // Validate mode: just report status without mutating anything.
    if (mode === 'validate') {
      const known = bound.some(d => d.device_id === device);
      if (!known && stripeKey) {
        // Stripe-nøgler er kun gyldige på enheder, der er aktiveret.
        return jsonResp({ ok: true, valid: false, reason: 'not_activated', devices_in_use: bound.length });
      }
      if (!known && bound.length >= maxDevices) {
        return jsonResp({ ok: true, valid: false, reason: 'device_limit', devices_in_use: bound.length });
      }
      return jsonResp({ ok: true, valid: true, plan: rec.plan || 'pro-yearly', expires_at: rec.expires_at || null, ...lifetimeField(rec) });
    }

    // Activate mode: bind the device.
    rec.devices = rec.devices || [];
    const already = bound.find(d => d.device_id === device);
    if (!already) {
      if (bound.length >= maxDevices) {
        // 409 er **endelig** (missionens fejlkode-tabel): den siger at grænsen
        // er nået, og kun en deaktivering ændrer det. Rettes den her, ville en
        // klient der læser koden træffe en anden sti end den, der står i
        // `docs/stripe-kontrakt.md`, så koden skal blive ved at være 409.
        return jsonResp({ ok: false, error: `Device limit reached (${maxDevices}). Deactivate a device first.` }, 409);
      }
      rec.devices.push({ id: device, first_seen: now, last_seen: now });
      await env.VISITS.put(`lic:${key}`, JSON.stringify(rec));
    } else {
      const old = (rec.devices || []).find(x => deviceIdOf(x) === device);
      if (old && typeof old === 'object' && old.last_seen !== now) {
        old.last_seen = now;
        await env.VISITS.put(`lic:${key}`, JSON.stringify(rec));
      }
    }

    return jsonResp({
      ok: true,
      activated: true,
      plan: rec.plan || 'pro-yearly',
      expires_at: rec.expires_at || null,
      ...lifetimeField(rec),
      devices_in_use: bound.length + (already ? 0 : 1),
    });
  } catch {
    // Licensing must fail safe, never leak stack traces.
    return jsonResp({ ok: false, error: 'Service temporarily unavailable.' }, 503);
  }
}

/* ── EUComply Pro report — POST /api/report ───────────────────────
 * This is the one thing EUComply Pro ($79/website/year) sells, and it used
 * to be a button rather than a gate: the GDPR/cookie, NIS2/security and
 * metadata findings were computed in the visitor's browser from the HTML that
 * /scan-proxy handed back, written into the DOM before a key was ever typed,
 * and @media print simply hid the license box. Ctrl+P produced the same PDF
 * the paid button was supposed to unlock (❓ 14).
 *
 * So the analysis that makes up the deliverable now runs here. The browser
 * keeps the accessibility grade — that is the free product, and the pricing
 * copy says so — and nothing about NIS2/GDPR ever reaches the DOM without a
 * license that the server accepted first.
 *
 * License checking is delegated to handleLicense() in 'validate' mode, so this
 * route cannot drift from /api/license/validate on revoked, expired,
 * wrong-product or not-activated keys: one implementation, one answer.
 */
const REPORT_FETCH_TIMEOUT_MS = 10000;

// Consent platforms, recognised by the host they serve their stub from. A CMP
// injects the banner itself, so its script is proof the banner exists.
const CMP_VENDOR = /cookiebot|cookielaw|cadalog|trustarc|onetrust|onetrustconsent|usercentrics|consentmanager|cookieconsent|cookieyes|termly|getbeamer|didomi|quantcast|sourcepoint|osano|iubenda|borlabs|klaro|cookie-script|complianz|borlabs-cookie/i;

// Non-essential trackers, recognised by the host they are served from. These
// are what makes a consent banner a legal requirement rather than good
// manners, so they decide whether the GDPR findings below say anything at all.
const TRACKING_SCRIPT = /google-analytics\.com|googletagmanager\.com|analytics\.js|connect\.facebook\.net|ads\.linkedin\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|adsystem\.com|bat\.bing\.com|clarity\.ms|hotjar|matomo|piwik|plausible\.io|mixpanel|amplitude|segment\.(com|io)|fullstory|mouseflow|criteo|taboola|tiktok|snapchat|licdn\.com|pinterest|redditstatic/i;

// A container the site marks as the banner itself. Only tag attributes count —
// never body text, because "cookie" in a sentence is not a consent mechanism.
// Anchors are deliberately excluded: a link to a cookie *policy* is the page
// GDPR requires, and treating it as the banner is exactly the bug this
// replaces.
const CONSENT_CONTAINER = /<(?:div|section|aside|iframe|nav|form|p)\b[^>]{0,300}?\b(?:id|class|data-testid|data-consent|data-qc|aria-label)\s*=\s*["'][^"']{0,200}?(?:cookie[-_\s]?(?:banner|bar|notice|consent|wall|dialog|box)|consent[-_\s]?(?:banner|bar|notice|wall|dialog|manager|modal|box)|gdpr[-_\s]?(?:banner|bar|modal|consent|popup)|onetrust|usercentrics|consentmanager|didomi|borlabs|klaro|cookieyes|cmp[-_\s]?(?:container|banner|wrapper|box)|qc[-_\s]?cmp)/i;

// Any endpoint that fetches an attacker-chosen URL is an SSRF primitive, and
// cscFetch() has no guard of its own, so the guard lives with the routes. It
// must sit on *both* of them: /api/report is the paid one, and /scan-proxy is
// the open one that six public tools share, so a guard on only the paid route
// leaves the cheaper door open — and makes the two routes disagree, so a
// customer can pass a host the free scanner accepts and then be told their
// license was refused by the paid report.
function targetIsPublic(target) {
  if (!target || !['http:', 'https:'].includes(target.protocol)) return false;
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
      || host.endsWith('.internal') || host.endsWith('.home.arpa')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    if (!ipv4IsPublic(host)) return false;
  }
  if (host === '::1' || host === '::' || /^f[cd]/.test(host) || host.startsWith('fe80')) return false;
  // IPv4-mapped IPv6 (::ffff:127.0.0.1) is the same host as the IPv4 the block
  // above already rejects, but URL parsing normalises it to hex ("::ffff:7f00:1"),
  // so it slipped past both the dotted-quad branch and the f[cd]/fe80 branch.
  // Unwrap it to IPv4 and run the same rules — otherwise every private range is
  // reachable through the mapped spelling. NAT64 (64:ff9b::/96) is the same trick
  // and is rejected for the same reason.
  if (/^(?:::ffff:|0:0:0:0:0:ffff:)/.test(host)) {
    const tail = host.split(':').filter(Boolean).slice(-2);
    if (tail.length !== 2 || tail.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return false;
    const hi = parseInt(tail[0], 16);
    const lo = parseInt(tail[1], 16);
    return ipv4IsPublic([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  if (/^64:ff9b:/.test(host)) return false;
  // Anything else that is still a literal IPv6 address is a public address we do
  // not enumerate; a name that merely looks like one is handled above.
  return true;
}

// One rule for every caller-chosen URL on the open surface, so one address gets
// one answer whichever route is called. Measured 6/10 on live: `?url=example.com`
// was a 400 «Invalid URL» on /api/url-inspect, /api/header-check and
// /api/profile, while /api/compliance-scan returned a report for the same string
// and the paid /api/report had a third rule of its own — six routes, three
// spellings of the same normalisation. All six are open to
// any client (CORS `*`), so `developers.html` handing out curl lines is not a
// reason to answer differently from the form on the front page.
//
// `ftp:` still fails and `//example.com` is the same input as `example.com`,
// exactly as on /api/url-inspect. Deliberately NOT doing the private-address
// check here: that stays with targetIsPublic() at each route, so nothing can
// reach a hop by accident of parsing order. Returns null when the input is not
// an http(s) URL, and the caller keeps its own 400 wording.
function parseTargetUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed.replace(/^\/+/, '');
  let parsed;
  try {
    parsed = new URL(absolute);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
  } catch (_) {
    return null;
  }
  return parsed;
}

// Shared by the dotted-quad branch and the IPv4-mapped-IPv6 branch, so a range
// only has to be added once or the two spellings of the same host disagree.
function ipv4IsPublic(host) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  const p = host.split('.').map(Number);
  if (p.some(n => n > 255)) return false;
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return false;
  if (p[0] === 169 && p[1] === 254) return false;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
  if (p[0] === 192 && p[1] === 168) return false;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return false;
  return true;
}

// Follow a redirect chain by hand so targetIsPublic() can see every hop. With
// `redirect: 'follow'` the runtime walks the chain on our behalf and the guard
// only ever sees the first URL — which is exactly the case that turns a public
// inspector into a way to read 169.254.169.254.
//
// Returns the final response plus where it ended up. Throws when a hop points
// at a private address, so the caller turns it into a 400 with its own text
// rather than a generic 502.
async function followChecked(startUrl, init, maxHops = 15) {
  let current = new URL(startUrl);
  let redirected = false;
  for (let hop = 0; hop <= maxHops; hop++) {
    if (!targetIsPublic(current)) {
      const err = new Error('That host cannot be checked — it is a local or private network address.');
      err.privateTarget = true;
      throw err;
    }
    const response = await fetch(current.toString(), { ...init, redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && response.status !== 304 && location) {
      current = new URL(location, current);
      redirected = true;
      continue;
    }
    return { response, finalUrl: current.toString(), redirected };
  }
  const err = new Error('Too many redirects (> ' + maxHops + ' hops)');
  err.tooManyHops = true;
  throw err;
}

// The same checks the page used to run client-side, expressed as string
// matches so they work on raw HTML with no DOM. Ids and messages are kept
// byte-identical to the client version because FIXES[] in
// site/compliance-report.html is keyed on them and a renamed id would drop the
// fix text a paying customer sees.
function reportProFindings(html, headers) {
  const findings = [];
  const push = (id, sev, msg, count) =>
    findings.push(count === undefined ? { id, sev, msg } : { id, sev, msg, count });
  const srcs = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]);

  // Cookie / GDPR
  //
  // hasCookieBanner used to be /cookie|consent|gdpr|cmp|…/i over the whole
  // HTML. That measured vocabulary, not a banner, and it failed in both
  // directions. Measured on our own 298 published pages: 254 passed it with no
  // consent script at all — mostly because their <title> says "GDPR" — while
  // the case the check exists for, Google Analytics plus the cookie policy GDPR
  // itself demands, passed too, because the policy link contains the word
  // "cookie". So a customer tracking people without consent was told they were
  // clean. And 295 of those 298 pages set no cookies at all, yet 36 of them got
  // a red error claiming they break GDPR "for EU visitors using tracking
  // technologies" they do not use. Evidence instead: a CMP script, a
  // consent script the site hosts itself, or a container marked as a banner —
  // and only report a missing one when something is actually tracked, which
  // NO_ANALYTICS below then says out loud.
  const srcHas = (re) => srcs.some(s => re.test(s));
  const cookieScripts = srcs.filter(s => CMP_VENDOR.test(s) || /cookie|consent|gdpr|cmp/i.test(s));
  const hasConsentContainer = CONSENT_CONTAINER.test(html);
  const hasCookieBanner = cookieScripts.length > 0 || hasConsentContainer;
  const hasGtm = srcHas(/googletagmanager\.com/i);
  const hasGA = srcHas(/google-analytics\.com|googletagmanager\.com\/gtag/i);
  const hasFb = srcHas(/connect\.facebook\.net/i);
  const hasTracking = srcHas(TRACKING_SCRIPT);
  const footer = (html.match(/<footer[\s\S]*?<\/footer>/i) || [''])[0];
  // The client only accepted legal/imprint inside a <footer>, the rest anywhere.
  const hasPrivacyLink = /<a[^>]+href=["'][^"']*(privacy|cookie|datenschutz)/i.test(html)
    || /<a[^>]+href=["'][^"']*(legal|imprint)/i.test(footer);

  if (hasTracking && !hasCookieBanner) push('COOKIE_BANNER', 'error', 'No cookie consent banner found — required by GDPR/ePrivacy for EU visitors using tracking technologies');
  if (hasTracking && hasGA && !hasCookieBanner) push('GA_NO_CONSENT', 'error', 'Google Analytics detected but no consent banner — GA sets cookies and requires prior consent in the EU');
  if (hasTracking && hasFb && !hasCookieBanner) push('FB_NO_CONSENT', 'error', 'Facebook/Meta pixel detected but no consent banner — pixel sets cookies and requires prior consent in the EU');
  if (!hasPrivacyLink) push('PRIVACY_LINK', 'warning', 'No privacy policy or cookie link found in the footer — GDPR requires easy access to privacy information');
  if (cookieScripts.length > 0) push('COOKIE_SCRIPTS', 'notice', cookieScripts.length + ' cookie/consent management script(s) found on the page');

  // NIS2 / security
  const hasMetaCs = /<meta[^>]+http-equiv=["']?content-security-policy/i.test(html);
  const formCount = (html.match(/<form[\s>]/gi) || []).length;
  const formsOverHttp = (html.match(/<form[^>]+action=["']?http:/gi) || []).length;

  push('FORM_COUNT', 'notice', formCount + ' form(s) found on the page — verify submissions use HTTPS and include CSRF protection');
  if (formsOverHttp) push('FORM_HTTP', 'error', formsOverHttp + ' form(s) submit over HTTP — all forms must submit over HTTPS for NIS2 compliance');
  if (hasMetaCs) push('META_CSP', 'notice', 'Page has a meta-tag CSP — best practice is to set CSP via an HTTP header');

  // Response headers. The page's FAQ promises "basic NIS2 security posture
  // (CSP, HSTS, HTTPS enforcement)", and unlike the meta-tag check above these
  // two can only be answered from the response — which is why the analysis had
  // to move server-side to be able to promise them at all.
  const h = (name) => (headers && headers.get ? headers.get(name) : null);
  if (!h('strict-transport-security')) push('SEC_HSTS', 'warning', 'No Strict-Transport-Security header — browsers are not told to reach this site over HTTPS only');
  if (!h('content-security-policy')) push('SEC_CSP', 'warning', 'No Content-Security-Policy response header — add one to constrain scripts and framing');

  // Metadata
  const jsonldCount = (html.match(/<script[^>]*type=["']application\/ld\+json["']/gi) || []).length;
  if (!/<meta[^>]+(?:property|name)=["']og:title["']/i.test(html)) push('OG_TITLE', 'warning', 'Missing og:title meta tag — social shares will show a generic title');
  if (!/<meta[^>]+(?:property|name)=["']og:description["']/i.test(html)) push('OG_DESC', 'warning', 'Missing og:description — social shares will have no description');
  if (!/<meta[^>]+(?:property|name)=["']og:image["']/i.test(html)) push('OG_IMAGE', 'warning', 'Missing og:image — shared links will not show a preview image');
  if (!/<meta[^>]+name=["']twitter:card["']/i.test(html)) push('TWITTER_CARD', 'notice', 'Missing twitter:card meta — Twitter/X shares may lack rich preview format');
  if (!/<link[^>]+rel=["']canonical["']/i.test(html)) push('CANONICAL', 'warning', 'No canonical link — duplicate content issues may affect SEO');
  if (!/<meta[^>]+charset=/i.test(html)) push('CHARSET', 'warning', 'No charset declaration — page may render incorrectly in some browsers');
  if (jsonldCount === 0) push('JSONLD', 'notice', 'No JSON-LD structured data found — helps search engines understand your content');
  // Siger fra hvorfor der ikke står et GDPR-fund ovenfor: en banner skal
  // dække tracking, så uden tracking er der intet at give samtykke til.
  if (!hasGtm && !hasGA) push('NO_ANALYTICS', 'notice', 'No analytics or tag manager detected — a consent banner is only required once the site uses non-essential cookies or tracking; if it does so with a custom implementation, this check cannot see it');

  return findings;
}

async function handleReport(request, env) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'POST only' }), { status: 405, headers: corsHeaders });
  }

  let body;
  try { body = await request.json(); } catch { body = {}; }
  const rawUrl = String(body.url || '').trim();
  if (!rawUrl) {
    return new Response(JSON.stringify({ ok: false, error: 'Missing url.' }), { status: 400, headers: corsHeaders });
  }

  // Validate through the one existing implementation rather than a second copy.
  const probe = new Request('https://mahope.tools/api/license/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      license_key: String(body.license_key || '').trim().toLowerCase(),
      device_id: String(body.device_id || '').slice(0, 128),
      product: 'eucomply-pro',
    }),
  });
  const probeRes = await handleLicense(probe, env, 'validate');
  const probeJson = await probeRes.json().catch(() => ({}));
  // A 503 must not read as "invalid key" — the page then keeps the cached Pro
  // status instead of telling a paying customer their key stopped working.
  if (probeRes.status === 503) {
    return new Response(JSON.stringify({ ok: false, error: 'Service temporarily unavailable.' }), { status: 503, headers: corsHeaders });
  }
  if (!probeJson.ok || !probeJson.valid) {
    return new Response(JSON.stringify({ ok: false, error: 'A valid EUComply Pro license is required for the full report.' }), { status: 402, headers: corsHeaders });
  }

  // Samme regel som på de fem andre ruter med en kaldersstyret URL. Den betalte
  // rute må ikke være den strengeste på egen hånd: den er låst bag en nøgle, så
  // en bureau der sender `example.com` i stedet for `https://example.com` får
  // i dag en 400 på sin egen betalte rapport, mens den gratis scanner på samme
  // adresse svarer. Værnet nedenfor er urørt — kun hvad vi *må* gå til er det
  // samme overalt.
  const target = parseTargetUrl(rawUrl);
  if (!target) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid URL — pass a full http:// or https:// address, or just the domain.' }), { status: 400, headers: corsHeaders });
  }
  if (!targetIsPublic(target)) {
    return new Response(JSON.stringify({ ok: false, error: 'That host cannot be scanned.' }), { status: 400, headers: corsHeaders });
  }

  // Tælleren sidder *efter* licenstjekket og lige før hentningen. En nøgle der
  // ikke findes koster os intet, så den må ikke æde en betalende kundes kvote;
  // en gyldig nøgle kan ellers hente uafgrænset, fordi nøglen tæller enheder
  // og ikke kalde. 120 i timen er langt over hvad et menneske bruger.
  const limited = await rateLimitIp(request, env, 'report', REPORT_RATE_LIMIT);
  if (limited) {
    return new Response(JSON.stringify({ ok: false, error: 'Too many reports this hour. Try again later.' }), { status: 429, headers: corsHeaders });
  }

  const page = await cscFetch(target.toString(), REPORT_FETCH_TIMEOUT_MS);
  if (!page.ok || page.status >= 400) {
    return new Response(JSON.stringify({ ok: false, error: 'Cannot reach ' + target.host + ': ' + (page.error || page.status) }),
      { status: 502, headers: corsHeaders });
  }

  return new Response(JSON.stringify({ ok: true, url: page.url || target.toString(), findings: reportProFindings(page.html, page.headers) }),
    { status: 200, headers: corsHeaders });
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * License key lookup — POST { order_id, email } -> { license_key }.
 *
 * Lets buyers retrieve a legacy license with their order id and email.
 * Both values are required; a wrong pair answers exactly like an unknown
 * order (no enumeration oracle). Rate-limited by simple KV counter per IP
 * hash per hour to blunt brute-forcing.
 */
async function handleLicenseLookup(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
  }
  if (request.method !== 'POST') {
    return jsonResp({ ok: false, error: 'POST only' }, 405);
  }
  if (!env.VISITS) {
    return jsonResp({ ok: false, error: 'Service temporarily unavailable.' }, 503);
  }

  // Simple throttle: max 10 lookups per IP per hour.
  try {
    const vh = await visitorHash(request);
    const rlKey = `rl:lookup:${vh}:${Math.floor(Date.now() / 3600000)}`;
    const hits = parseInt((await env.VISITS.get(rlKey)) || '0', 10);
    if (hits >= 10) {
      return jsonResp({ ok: false, error: 'Too many attempts. Try again later.' }, 429);
    }
    await env.VISITS.put(rlKey, String(hits + 1), { expirationTtl: 7200 });
  } catch {}

  let body;
  try { body = await request.json(); } catch {
    return jsonResp({ ok: false, error: 'Bad request.' }, 400);
  }
  const orderId = String(body.order_id || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  if (!orderId || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    // Uniform answer — don't reveal which field failed.
    return jsonResp({ ok: false, error: 'No license found for that order id and email.' }, 404);
  }

  const eDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('lemail:' + email));
  const eHash = [...new Uint8Array(eDigest)].map(b => b.toString(16).padStart(2, '0')).join('');
  const key = await env.VISITS.get(`lic-email:${eHash}:${orderId}`);
  if (!key) {
    return jsonResp({ ok: false, error: 'No license found for that order id and email.' }, 404);
  }
  const recRaw = await env.VISITS.get(`lic:${key}`);
  let rec = {};
  try { rec = JSON.parse(recRaw); } catch {}
  const home = (STRIPE_PRODUCTS[rec.product] && STRIPE_PRODUCTS[rec.product].home) || STRIPE_PRODUCTS['clean-copy-pro'].home;
  const answer = {
    ok: true,
    license_key: key,
    plan: rec.plan || 'pro-yearly',
    expires_at: rec.expires_at || null,
    ...lifetimeField(rec),
    activate_url: home,
  };
  // Samme additive felt som leveringssvaret, så nøgleopslaget ikke er det ene
  // sted en kunde kan læse hvor nøglen sættes ind. Kun når produktet har en
  // målt aktivering — se målingen over STRIPE_PRODUCTS.
  const hint = STRIPE_PRODUCTS[rec.product] && STRIPE_PRODUCTS[rec.product].activateHint;
  if (hint) answer.activate_hint = hint;
  return jsonResp(answer);
}

/**
 * Waitlist signup — POST { email }
 * Stored in the same VISITS KV namespace under wl:<email-hash>.
 * One entry per email (dedupe). No personal data beyond the email itself.
 */
async function handleWaitlist(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
  }
  if (request.method !== 'POST') {
    return jsonResp({ ok: false, error: 'POST only' }, 405);
  }
  try {
    const body = await request.json();
    const email = String(body.email || '').trim().toLowerCase();
    // basic validation — no regex overreach
    const valid = /^[^\s@]{1,64}[^\s@]*@[^\s@]+\.[^\s@]{2,}$/.test(email);
    if (!valid) {
      return jsonResp({ ok: false, error: 'Please enter a valid email address.' }, 400);
    }
    // Honest-metrics rule: never count our own smoke tests as real signups.
    const domain = email.split('@')[1];
    if (/^(example|test|invalid|localhost)\./.test(domain) || /\.local$/.test(domain)
        || /^(foo|bar|baz|user|admin|test)@/.test(email) || domain === 'mahope.dk') {
      return jsonResp({ ok: false, error: 'Test domains are not accepted.' }, 422);
    }
    // optional signup source (e.g. 'book-nis2-for-agencies', 'compliance-ai') — lets
    // stats show WHERE leads come from without storing anything personal beyond email
    let source = String(body.source || '').trim().toLowerCase().slice(0, 40);
    if (!/^[a-z0-9-]+$/.test(source)) source = 'site';

    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('wl:' + email));
    const key = 'wl:' + [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');

    const isNew = !(await env.VISITS.get(key));
    if (isNew) {
      // store "email|source" so Mads can import the list later (split on last |)
      await env.VISITS.put(key, email + '|' + source, { expirationTtl: 365 * 86400 });
      // counter for quick reads
      const cKey = 'wl-count';
      const prev = parseInt((await env.VISITS.get(cKey)) || '0', 10);
      await env.VISITS.put(cKey, String(prev + 1), { expirationTtl: 365 * 86400 });
      // per-source counter
      const sKey = 'wlsrc:' + source;
      const sprev = parseInt((await env.VISITS.get(sKey)) || '0', 10);
      await env.VISITS.put(sKey, String(sprev + 1), { expirationTtl: 365 * 86400 });
    }
    // always answer ok — do not leak whether an address was already signed up
    return jsonResp({ ok: true });
  } catch {
    return jsonResp({ ok: false, error: 'Something went wrong. Please try again.' }, 500);
  }
}

function trackingDomain(url) {
  const domain = String(url.hostname || '').toLowerCase();
  return TRACKING_DOMAIN_SET.has(domain) ? domain : null;
}

function normalizeTrackedPath(value) {
  let path = String(value || '/').trim().split(/[?#]/, 1)[0] || '/';
  if (!path.startsWith('/')) path = '/' + path;
  path = path.replace(/\/{2,}/g, '/');
  path = path.replace(/\/index\.html?$/i, '/');
  path = path.replace(/\.html?$/i, '');
  path = path.replace(/\/+$/, '');
  const encoder = new TextEncoder();
  let truncated = '';
  for (const character of path || '/') {
    if (encoder.encode(truncated + character).length > 100) break;
    truncated += character;
  }
  return truncated || '/';
}

function isAutomatedRequest(request) {
  const userAgent = request.headers.get('user-agent') || '';
  return !userAgent || AUTOMATED_USER_AGENT.test(userAgent);
}

function isCrossSiteRequest(request, url) {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && !['same-origin', 'same-site', 'none'].includes(fetchSite)) return true;
  const origin = request.headers.get('origin');
  return !!origin && origin !== url.origin;
}

async function recordTraffic(env, request, domain, metric, subject) {
  if (isAutomatedRequest(request)) return false;
  const day = dailySalt();
  const encodedSubject = encodeURIComponent(subject);
  const visitor = await visitorHash(request, domain);
  const eventKey = `p:v3:${day}:${domain}:${metric}:${encodedSubject}:${crypto.randomUUID()}`;
  await env.VISITS.put(eventKey, '1', { expirationTtl: 90 * 86400 });
  const uniqueKey = `u:v3:${day}:${domain}:${metric}:${encodedSubject}:${visitor}`;
  if (!(await env.VISITS.get(uniqueKey))) {
    await env.VISITS.put(uniqueKey, '1', { expirationTtl: 90 * 86400 });
  }
  return true;
}

async function handleTrack(request, url, env) {
  if (request.method !== 'POST') {
    return privateJsonResp({ ok: false, error: 'POST only' }, 405);
  }
  const domain = trackingDomain(url);
  if (!domain) return privateJsonResp({ ok: false, error: 'Unknown site.' }, 404);
  if (!env.VISITS) return privateJsonResp({ ok: false }, 503);
  if (isAutomatedRequest(request)) return privateJsonResp({ ok: true });
  if (request.headers.get('origin') !== url.origin || isCrossSiteRequest(request, url)) {
    return privateJsonResp({ ok: false, error: 'Same-origin requests only.' }, 403);
  }
  const referer = request.headers.get('referer');
  if (!referer) return privateJsonResp({ ok: false, error: 'Same-origin referer required.' }, 403);
  let refererUrl;
  try { refererUrl = new URL(referer); } catch { return privateJsonResp({ ok: false, error: 'Invalid referer.' }, 400); }
  if (refererUrl.origin !== url.origin) {
    return privateJsonResp({ ok: false, error: 'Same-origin referer required.' }, 403);
  }
  try {
    const body = await request.json();
    const path = normalizeTrackedPath(refererUrl.pathname);
    if (UNTRACKED_PATHS.has(path)) return privateJsonResp({ ok: true });
    const event = String(body.event || 'pageview').slice(0, 64);
    if (!/^[a-z0-9-]+$/.test(event)) {
      return privateJsonResp({ ok: false, error: 'Invalid event.' }, 400);
    }
    const rateVisitor = await visitorHash(request, domain);
    const rateKey = `tr:rl:${domain}:${Math.floor(Date.now() / 3600000)}:${rateVisitor}`;
    const rateHits = parseInt((await env.VISITS.get(rateKey)) || '0', 10);
    if (rateHits >= TRACKING_RATE_LIMIT) return privateJsonResp({ ok: false, error: 'Too many requests.' }, 429);
    await env.VISITS.put(rateKey, String(rateHits + 1), { expirationTtl: 7200 });
    const metric = event === 'pageview' ? 'page' : 'event';
    const subject = metric === 'page' ? path : `${path}@${event}`;
    await recordTraffic(env, request, domain, metric, subject);
    return privateJsonResp({ ok: true });
  } catch {
    return privateJsonResp({ ok: false }, 202);
  }
}

async function listKvKeys(kv, prefix, maxKeys = Infinity) {
  const keys = [];
  let cursor = '';
  do {
    const page = await kv.list({ prefix, cursor });
    keys.push(...(page.keys || []));
    if (keys.length > maxKeys) throw new Error('Stats operation budget exceeded');
    cursor = page.list_complete ? '' : (page.cursor || '');
  } while (cursor);
  return keys;
}

function emptyDomainStats() {
  return Object.fromEntries(TRACKING_DOMAINS.map(domain => [domain, {}]));
}

function parseTrafficKey(name, kind) {
  const prefix = `${kind}:v3:`;
  if (!name.startsWith(prefix)) return null;
  const parts = name.slice(prefix.length).split(':');
  if (parts.length !== 5) return null;
  const [day, domain, metric, encodedSubject, identity] = parts;
  if (!TRACKING_DOMAIN_SET.has(domain) || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !identity) return null;
  if (!['page', 'event', 'download'].includes(metric) || !encodedSubject) return null;
  let subject;
  try { subject = decodeURIComponent(encodedSubject); } catch { return null; }
  return { domain, day, metric, subject };
}

function trafficKeyDomain(name) {
  const parts = name.split(':');
  return parts.length >= 4 && TRACKING_DOMAIN_SET.has(parts[3]) ? parts[3] : null;
}

function addAggregateStat(target, day, subject, info) {
  if (!target[day]) target[day] = {};
  const current = target[day][subject] || { visits: 0, uniques: 0 };
  current.visits += info.visits;
  current.uniques = current.uniques === null || info.uniques === null ? null : current.uniques + info.uniques;
  target[day][subject] = current;
}

async function collectTraffic(env, days) {
  const empty = {
    status: 'unknown',
    unique_status: 'unknown',
    domain_status: Object.fromEntries(TRACKING_DOMAINS.map(domain => [domain, 'unknown'])),
    stats_by_domain: null,
    downloads_by_domain: null,
    events_by_domain: null,
    stats: {},
  };
  if (!env.VISITS) return empty;
  try {
    const windowDays = Array.from({ length: days }, (_, index) =>
      new Date(Date.now() - index * 86400000).toISOString().slice(0, 10)
    );
    const all = emptyDomainStats();
    const invalidDomains = new Set();
    let invalidAll = false;
    let pageKeys = 0;

    for (const day of windowDays) {
      const keys = await listKvKeys(env.VISITS, `p:v3:${day}:`, STATS_TRAFFIC_KEY_LIMIT + 1);
      pageKeys += keys.length;
      if (pageKeys > STATS_TRAFFIC_KEY_LIMIT) throw new Error('Stats operation budget exceeded');
      for (const key of keys) {
        const parsed = parseTrafficKey(key.name, 'p');
        if (!parsed) {
          const domain = trafficKeyDomain(key.name);
          if (domain) invalidDomains.add(domain); else invalidAll = true;
          continue;
        }
        const dayStats = all[parsed.domain][parsed.day] ||= {};
        const metricStats = dayStats[parsed.metric] ||= {};
        const bucket = metricStats[parsed.subject] ||= { visits: 0, uniques: 0 };
        bucket.visits += 1;
      }
    }

    let uniqueKeys = 0;
    for (const day of windowDays) {
      const keys = await listKvKeys(env.VISITS, `u:v3:${day}:`, STATS_TRAFFIC_KEY_LIMIT + 1);
      uniqueKeys += keys.length;
      if (uniqueKeys > STATS_TRAFFIC_KEY_LIMIT) throw new Error('Stats operation budget exceeded');
      for (const key of keys) {
        const parsed = parseTrafficKey(key.name, 'u');
        if (!parsed) {
          const domain = trafficKeyDomain(key.name);
          if (domain) invalidDomains.add(domain); else invalidAll = true;
          continue;
        }
        const bucket = all[parsed.domain]?.[parsed.day]?.[parsed.metric]?.[parsed.subject];
        if (bucket) bucket.uniques += 1;
      }
    }

    let uniqueStatus = 'ok';
    for (const domainStats of Object.values(all)) {
      for (const metrics of Object.values(domainStats)) {
        for (const entries of Object.values(metrics)) {
          for (const info of Object.values(entries)) {
            info.uniques = info.uniques > 0 && info.uniques <= info.visits ? info.uniques : null;
            if (info.uniques === null) uniqueStatus = 'unknown';
          }
        }
      }
    }
    if (invalidAll) return empty;

    const statsByDomain = emptyDomainStats();
    const downloadsByDomain = emptyDomainStats();
    const eventsByDomain = emptyDomainStats();
    const domainStatus = {};
    const aggregate = {};
    for (const domain of TRACKING_DOMAINS) {
      if (invalidDomains.has(domain)) {
        domainStatus[domain] = 'unknown';
        statsByDomain[domain] = null;
        downloadsByDomain[domain] = null;
        continue;
      }
      const domainMetrics = all[domain];
      const hasCurrentPageviews = Object.values(domainMetrics).some(metrics => Object.keys(metrics.page || {}).length > 0);
      for (const [day, metrics] of Object.entries(domainMetrics).sort(([a], [b]) => b.localeCompare(a))) {
        for (const [subject, info] of Object.entries(metrics.event || {})) {
          eventsByDomain[domain][day] = eventsByDomain[domain][day] || {};
          eventsByDomain[domain][day][subject] = { ...info };
        }
      }
      domainStatus[domain] = hasCurrentPageviews ? 'ok' : 'unknown';
      if (!hasCurrentPageviews) {
        statsByDomain[domain] = null;
        downloadsByDomain[domain] = null;
        continue;
      }
      for (const [day, metrics] of Object.entries(domainMetrics).sort(([a], [b]) => b.localeCompare(a))) {
        for (const [subject, info] of Object.entries(metrics.page || {})) {
          statsByDomain[domain][day] = statsByDomain[domain][day] || {};
          statsByDomain[domain][day][subject] = { ...info };
          addAggregateStat(aggregate, day, subject, info);
        }
        for (const [file, info] of Object.entries(metrics.download || {})) {
          downloadsByDomain[domain][day] = downloadsByDomain[domain][day] || {};
          downloadsByDomain[domain][day][file] = { ...info };
          addAggregateStat(aggregate, day, `downloads@${file}`, info);
        }
      }
    }
    const knownDomains = Object.values(domainStatus).filter(value => value === 'ok').length;
    if (!knownDomains) uniqueStatus = 'unknown';
    const status = knownDomains === TRACKING_DOMAINS.length ? 'ok' : (knownDomains ? 'partial' : 'unknown');
    return {
      status,
      unique_status: uniqueStatus,
      domain_status: domainStatus,
      stats_by_domain: statsByDomain,
      downloads_by_domain: downloadsByDomain,
      events_by_domain: eventsByDomain,
      stats: aggregate,
    };
  } catch {
    return empty;
  }
}

async function collectSalesLedger(env) {
  if (!env.VISITS) return { status: 'unknown', sales: null, licenses_issued: null };
  try {
    const keys = await listKvKeys(env.VISITS, 'ful:');
    const pending = await listKvKeys(env.VISITS, 'fulpending:', STATS_TRAFFIC_KEY_LIMIT + 1);
    if (!keys.length) return { status: 'unknown', sales: null, licenses_issued: null };
    const ledgerSessions = new Set(keys.map(key => key.name.slice(4)));
    for (const pendingKey of pending) {
      const session = pendingKey.name.slice('fulpending:'.length);
      if (!CHECKOUT_SESSION_RE.test(session)) throw new Error('Invalid pending fulfillment session');
      let startedAt = 0;
      try { startedAt = Date.parse(JSON.parse((await env.VISITS.get(pendingKey.name)) || '{}').started_at || ''); } catch { throw new Error('Invalid pending fulfillment record'); }
      const active = !startedAt || Date.now() - startedAt < FULFILLMENT_PENDING_TTL_SECONDS * 1000;
      if (active || !ledgerSessions.has(session)) throw new Error('Incomplete fulfillment ledger');
    }
    const byProduct = {};
    const productNames = {};
    const seen = new Set();
    let licensesIssued = 0;
    for (const key of keys) {
      const session = key.name.slice(4);
      if (!CHECKOUT_SESSION_RE.test(session)) throw new Error('Invalid fulfillment session');
      const raw = await env.VISITS.get(key.name);
      let record;
      try { record = JSON.parse(raw || ''); } catch { throw new Error('Invalid fulfillment ledger'); }
      const product = record && STRIPE_PRODUCTS[record.product];
      if (!record || record.ok !== true || !/^[a-z0-9-]+$/.test(record.product || '')
          || typeof record.product_name !== 'string' || !record.product_name
          || !['license', 'download', 'donation'].includes(record.kind)
          || (product && product.kind !== record.kind)) {
        throw new Error('Incomplete fulfillment ledger');
      }
      if (session.startsWith('cs_test_')) throw new Error('Test fulfillment in sales ledger');
      const sale = `${session}\u0000${record.product}`;
      if (seen.has(sale)) continue;
      seen.add(sale);
      byProduct[record.product] = (byProduct[record.product] || 0) + 1;
      productNames[record.product] = record.product_name;
      if (record.kind === 'license') licensesIssued += 1;
    }
    return {
      status: 'ok',
      licenses_issued: licensesIssued,
      sales: { scope: 'all_time_gross_fulfillments', by_product: byProduct, product_names: productNames },
    };
  } catch {
    return { status: 'unknown', sales: null, licenses_issued: null };
  }
}

/**
 * GET /api/stats — det private tal, kun `STATS_TOKEN` åbner.
 *
 * **De kumulative tællere hedder `_lifetime`, og det er en del af svarets
 * kontrakt.** `wl-count`, `ai-ask-count` og `csc-count` skrives alle med
 * `expirationTtl: 365 * 86400` og genoplades ved hvert skriv, så de tæller
 * scanninger, ventelistepladser og assistentespørgsmål *siden tælleren sidst
 * blev nulstillet* — de kan kun stå stille eller stige. Alt andet i svaret er
 * bundet af `days` (`collectTraffic(env, days)`), og `ai_limited_today` er et
 * døgnsalt. Sammenlign derfor aldrig en `_lifetime`-tæller med `stats`.
 *
 * Målt 6/10: de tre hed `waitlist`, `ai_asks` og `scans`, og `/api/health` —
 * som er **offentlig** og læser to dages besøg i samme objekt — kunne
 * rapportere «50 scanninger på to dage». Samme regel som `/api/results`
 * (`served_scans_lifetime`). `tools/check_lifetime_counters.py` dømmer det, og
 * en ny `readKvCounter` uden en afgørelse gør porten rød.
 */
async function handleStats(request, url, env) {
  if (request.method !== 'GET') return privateJsonResp({ ok: false, error: 'GET only' }, 405);
  const expectedToken = await statsAuthToken(env);
  if (!expectedToken) return privateJsonResp({ ok: false, error: 'Stats access is not configured.' }, 503);
  const authorization = request.headers.get('authorization') || '';
  const providedToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!/^[a-f0-9]{64}$/.test(providedToken) || !timingSafeEqual(providedToken, expectedToken)) {
    return privateJsonResp({ ok: false, error: 'unauthorized' }, 401);
  }
  const days = Math.max(1, Math.min(parseInt(url.searchParams.get('days') || '30', 10) || 30, 90));
  const traffic = await collectTraffic(env, days);
  const salesLedger = await collectSalesLedger(env);

  const [waitlistLifetime, aiAsksLifetime, aiLimitedToday, scansLifetime] = await Promise.all([
    readKvCounter(env, 'wl-count'),
    readKvCounter(env, 'ai-ask-count'),
    readKvCounter(env, `airl-hit:${dailySalt()}`),
    readKvCounter(env, 'csc-count'),
  ]);
  const wl_sources = {};
  try {
    for (const key of await listKvKeys(env.VISITS, 'wlsrc:', STATS_SOURCE_KEY_LIMIT)) {
      const value = parseInt((await env.VISITS.get(key.name)) || '0', 10);
      if (value > 0) wl_sources[key.name.slice(6)] = value;
    }
  } catch {}

  return privateJsonResp({
    ok: true,
    days,
    traffic_status: traffic.status,
    unique_status: traffic.unique_status,
    domain_status: traffic.domain_status,
    stats: traffic.stats,
    stats_by_domain: traffic.stats_by_domain,
    downloads_by_domain: traffic.downloads_by_domain,
    events_by_domain: traffic.events_by_domain,
    sales_status: salesLedger.status,
    sales: salesLedger.sales,
    waitlist_lifetime: waitlistLifetime,
    wl_sources,
    licenses_issued: salesLedger.licenses_issued,
    ai_asks_lifetime: aiAsksLifetime,
    ai_limited_today: aiLimitedToday,
    // Kumulativ, ikke et tal for `days`. Se `handleStats` docblock og
    // `tools/check_lifetime_counters.py`.
    scans_lifetime: scansLifetime,
  });
}

/**
 * Lister ét præfiks i `VISITS` med et hårdt loft, og siger *ulæseligt* i stedet
 * for at kaste, når loftet nås.
 *
 * `listKvKeys()` kaster `Stats operation budget exceeded` i samme situation, og
 * den undtagelse kan ikke skelnes fra en KV der er nede. Det er hele pointen med
 * `status`: et kast skal give `unknown`, en for lang dag skal give `partial`, så
 * de to aldrig fortæller samme historie. Derfor liste denne her selv, med
 * Cloudflares egen sidegrænse på 1000 nøgler pr. kald.
 */
async function listResultKeys(kv, prefix) {
  const keys = [];
  let cursor = '';
  do {
    const page = await kv.list({ prefix, cursor, limit: 1000 });
    for (const key of page.keys || []) keys.push(key);
    if (keys.length > RESULTS_KEY_LIMIT) return null;
    cursor = page.list_complete ? '' : (page.cursor || '');
  } while (cursor);
  return keys;
}

/**
 * GET /api/results — hvor mange kørsler der faktisk endte i et resultat.
 *
 * Hvorfor den findes: hele tragten fra 5/10 er skrevet (`scan` → `scan-findings`
 * / `scan-clean` → `pro-card-click`), men den kunne ikke læses. `/api/stats`
 * svarer 401 uden `STATS_TOKEN`, og den nøgle mangler på workeren (❓ i planen),
 * så hver prioritering af trafik var en antagelse. Denne rute er en **udlæsning
 * af de samme nøgler** uden hemmelighed: kun resultatbegivenhederne, kun
 * tællinger, og intet der identificerer en besøgende.
 *
 * Hvorfor den ikke bare er en mindre `/api/stats`: en offentlig rute må kun
 * svare det den skal bruges til. Her er det pr. værktøj «hvor mange kørsler
 * endte i et resultat, og hvor mange besøgendes dage de faldt på». Salg,
 * købsforsøg, sidevisninger og ventelister ligger *kun* i `/api/stats`.
 *
 * Den tæller de nøgler `/api/track` allerede skriver — ingen ny tæller, ingen ny
 * skrivning, så tallene kan ikke komme i strid med hinanden. `p:v3:`-nøglens
 * værdi er altid `1`, så ét nøglenavn er ét resultat, og `u:v3:`-nøglen er pr.
 * besøgende pr. døgn (derfor `visitor_days`, ikke `people`: samme person tre
 * dage er tre, ikke én — samme ord som Cloudflares «unique visitor-days»).
 *
 * Fejler KV, siges det. `status` er `ok`, `partial` (en dag nåede
 * `RESULTS_KEY_LIMIT`, så den dag er ukomplet og tælles ikke) eller `unknown`
 * (opslaget kastede). Et tal uden sin `status` er ikke et tal.
 */
async function handleResults(request, url, env) {
  if (request.method !== 'GET') return jsonResp({ ok: false, error: 'GET only' }, 405);
  const limited = await rateLimitIp(request, env, 'results', RESULTS_RATE_LIMIT);
  if (limited) {
    return jsonResp({ ok: false, error: 'Too many result reads this hour. Try again later.' }, 429);
  }
  if (!env.VISITS) return jsonResp({ ok: false, error: 'Results are not configured' }, 503);
  // Et `days` der ikke er et helt tal over nul er ikke et ønske om ét døgn, så
  // det falder tilbage til standardvinduet. `-4` gav ellers 1, som læses som
  // «denne kørsel så næsten intet».
  const daysForespurgt = parseInt(url.searchParams.get('days') || '', 10);
  const days = Math.min(Number.isInteger(daysForespurgt) && daysForespurgt > 0 ? daysForespurgt : 7, 28);
  const window = Array.from({ length: days }, (_, index) =>
    new Date(Date.now() - index * 86400000).toISOString().slice(0, 10));
  const tools = new Map();
  const byDay = {};
  let status = 'ok';
  let dropped = 0;

  for (const day of window) {
    byDay[day] = 0;
    let visitKeys = null;
    let uniqueKeys = null;
    try {
      visitKeys = await listResultKeys(env.VISITS, `p:v3:${day}:`);
      uniqueKeys = await listResultKeys(env.VISITS, `u:v3:${day}:`);
    } catch {
      status = 'unknown';
      break;
    }
    // En dag der rammer grænsen tælles **ikke** til en lavere sum. Et for kort
    // tal er værre end ingen, fordi det ligner en måling.
    if (visitKeys === null || uniqueKeys === null) {
      status = status === 'ok' ? 'partial' : status;
      byDay[day] = null;
      continue;
    }
    for (const [keys, metric] of [[visitKeys, 'runs'], [uniqueKeys, 'visitor_days']]) {
      for (const key of keys) {
        const parsed = parseTrafficKey(key.name, metric === 'runs' ? 'p' : 'u');
        if (!parsed || parsed.metric !== 'event') continue;
        const at = parsed.subject.lastIndexOf('@');
        if (at <= 0) continue;
        const event = parsed.subject.slice(at + 1);
        if (!RESULT_EVENTS.includes(event)) continue;
        const path = parsed.subject.slice(0, at);
        if (!TRACKED_PATH_RE.test(path)) { dropped += 1; continue; }
        const bucket = tools.get(path) || { runs: 0, visitor_days: 0 };
        bucket[metric] += 1;
        tools.set(path, bucket);
        if (metric === 'runs') byDay[day] += 1;
      }
    }
  }

  const results = {};
  const totals = { runs: 0, visitor_days: 0 };
  for (const path of [...tools.keys()].sort()) {
    const bucket = tools.get(path);
    results[path] = bucket;
    totals.runs += bucket.runs;
    totals.visitor_days += bucket.visitor_days;
  }
  // `csc-count` er en **kumulativ** server-side tæller for compliance-scans, ikke
  // en dags-tæller. Den skrives med `expirationTtl: 365 * 86400`, så den tæller
  // siden den blev nulstillet, og den genoplades ved hver skrivning. Den kan
  // derfor **ikke** læses mod `totals.runs`, som kun dækker `days`.
  //
  // 5/10 målte live præcis den fælde denne kommentar førhen inviterede til:
  // `served_scans: 50` mod `runs: 0` i et 7-dagesvindue læses som «klienten
  // skriver ikke alle sine resultater», men er blot 50 scanninger *nogensinde*
  // mod nul scanninger *i vinduet* — `/scan` har ingen besøgende. Det er ikke et
  // spor af en fejl, så feltet hedder nu `served_scans_lifetime`, så det ikke kan
  // forveksles med et vinduestal. For at rette det, så må nogen fjerne præfikset
  // `lifetime` igen — og da dør dommen her på den nøjagtige nye regel.
  const servedScans = await readKvCounter(env, 'csc-count');

  return jsonResp({
    ok: true,
    days,
    window,
    status,
    results,
    by_day: byDay,
    totals,
    dropped,
    served_scans_lifetime: servedScans,
    note: 'runs = client events recorded by /api/track, one per finished run. '
      + 'visitor_days = unique visitors per day, summed, so the same person on '
      + 'three days counts three. served_scans_lifetime is a cumulative '
      + 'server-side counter of compliance scans since it was reset, NOT a count '
      + 'for this window, so do not compare it with runs: a small lifetime total '
      + 'beside zero runs means the tool has no visitors, not that tracking is '
      + 'broken. Sales are not here; they are in Stripe.',
  });
}

/**
 * GET /api/conversion — hvor mange købsintents-klik der blev trykket, og på hvilken side.
 *
 * Hvorfor den findes som sin egen rute og ikke som flere felter i `/api/results`:
 * 5/10 slog fast at resultater og købsforsøg er to forskellige spørgsmål, og at
 * en offentlig rute kun må svare det den skal bruges til. `/api/results` svarer
 * «hvad endte i et resultat»; den her svarer «hvor mange trykkede på noget der
 * fører til betaling, og fra hvilken side». De har hver sin navneliste, hver sin
 * nøglegrænse og hver sin port, så en fejl i den ene kan ikke gøre den anden
 * rød. `RESULT_EVENTS` og `CONVERSION_EVENTS` må derfor aldrig vokse sammen.
 *
 * Hvorfor den er værd at have uden `STATS_TOKEN`: `/api/stats` svarer 401, fordi
 * nøglen mangler på workeren (❓ i planen). Uden en læsning er «kommer der
 * penge ind» en gæt, og hver prioritering i planen bygger på de 21, 13 og 7
 * besøgende Plausible kan se — altså på den øverste del af tragten, alene.
 * Købsklik er ** ikke** salg, så intet her afslører indkomst; det står i Stripe.
 *
 * Hvad den *ikke* svarer, og hvorfor: ingen mailadresser (`waitlist`), ingen
 * licensnøgler eller udleverede licenser (`licenses_issued`), ingen beløb og
 * ingen besøgende-identitet. Den tæller de nøgler `/api/track` allerede skriver
 * — ingen ny tæller, ingen ny skrivning — så tallene kan ikke komme i strid med
 * `/api/results` eller med `/api/stats`.
 *
 * Fejler KV, siges det. `status` er `ok`, `partial` (en dag nåede
 * `CONVERSION_KEY_LIMIT`, så dagen er ukomplet og tælles ikke) eller `unknown`
 * (opslaget kastede). Et tal uden sin `status` er ikke et tal.
 */
async function handleConversion(request, url, env) {
  if (request.method !== 'GET') return jsonResp({ ok: false, error: 'GET only' }, 405);
  const limited = await rateLimitIp(request, env, 'conversion', CONVERSION_RATE_LIMIT);
  if (limited) {
    return jsonResp({ ok: false, error: 'Too many conversion reads this hour. Try again later.' }, 429);
  }
  if (!env.VISITS) return jsonResp({ ok: false, error: 'Conversion is not configured' }, 503);
  // Samme dæmpning som `/api/results`, af samme grund: hvert døgn koster to
  // opslag, og et `days` der ikke er et helt tal over nul er ikke et ønske om
  // ét døgn — uden dæmpningen ville `-4` give 1, som læses som «næsten intet».
  const daysForespurgt = parseInt(url.searchParams.get('days') || '', 10);
  const days = Math.min(Number.isInteger(daysForespurgt) && daysForespurgt > 0 ? daysForespurgt : 7, 28);
  const window = Array.from({ length: days }, (_, index) =>
    new Date(Date.now() - index * 86400000).toISOString().slice(0, 10));
  const sider = new Map();
  const byDay = {};
  let status = 'ok';
  let dropped = 0;
  // Tælles i samme loop som resten og ikke i et ekstra opslag: `pro-card-click` er
  // en `buy-click`-nøgle på en værktøjsside, så den ligger i den samme listering
  // og skal læses der, hvor nøglen allerede er i hånden. Et separat opslag ville
  // være dobbelt kvota for tallet, der så oven i koster en tæller der kan komme i
  // strid med `by_day`.
  let proCardClicks = 0;

  for (const day of window) {
    byDay[day] = 0;
    let visitKeys = null;
    let uniqueKeys = null;
    try {
      visitKeys = await listResultKeys(env.VISITS, `p:v3:${day}:`);
      uniqueKeys = await listResultKeys(env.VISITS, `u:v3:${day}:`);
    } catch {
      status = 'unknown';
      break;
    }
    // En dag der rammer grænsen tælles **ikke** til en lavere sum. Et for kort
    // tal er værre end ingen, fordi det ligner en måling.
    if (visitKeys === null || uniqueKeys === null) {
      status = status === 'ok' ? 'partial' : status;
      byDay[day] = null;
      continue;
    }
    for (const [keys, metric] of [[visitKeys, 'buy_clicks'], [uniqueKeys, 'visitor_days']]) {
      for (const key of keys) {
        const parsed = parseTrafficKey(key.name, metric === 'buy_clicks' ? 'p' : 'u');
        if (!parsed || parsed.metric !== 'event') continue;
        const at = parsed.subject.lastIndexOf('@');
        if (at <= 0) continue;
        const event = parsed.subject.slice(at + 1);
        if (!CONVERSION_EVENTS.includes(event)) continue;
        const path = parsed.subject.slice(0, at);
        if (!TRACKED_PATH_RE.test(path)) { dropped += 1; continue; }
        const bucket = sider.get(path) || { buy_clicks: 0, visitor_days: 0 };
        bucket[metric] += 1;
        sider.set(path, bucket);
        if (metric === 'buy_clicks') {
          byDay[day] += 1;
          if (event === 'pro-card-click') proCardClicks += 1;
        }
      }
    }
  }

  const by_page = {};
  const totals = { buy_clicks: 0, visitor_days: 0, pro_card_clicks: 0 };
  for (const path of [...sider.keys()].sort()) {
    const bucket = sider.get(path);
    by_page[path] = bucket;
    totals.buy_clicks += bucket.buy_clicks;
    totals.visitor_days += bucket.visitor_days;
  }
  // `pro-card-click` er den anden slags købsintents-klik. Den er talt i
  // `buy_clicks` og i `by_day` ovenfor — fordi den *er* et klik på en købsknap —
  // men den skal kunne læses for sig, fordi den fortæller noget andet: at
  // læseren nåede scannerens pro-kort. Derfor får den sit eget felt, talt i
  // samme loop og altså uden et ekstra KV-opslag.
  totals.pro_card_clicks = proCardClicks;

  return jsonResp({
    ok: true,
    days,
    window,
    status,
    by_page,
    by_day: byDay,
    totals,
    dropped,
    note: 'buy_clicks = client buy-click events recorded by /api/track, one per '
      + 'click on a Stripe checkout link. pro_card_clicks = clicks on the Pro '
      + 'card in a scanner result. A click is not a sale: revenue and licenses '
      + 'are in Stripe, and no address, key or amount is in this response.',
  });
}

/**
 * GET /api/health — lightweight self-monitoring endpoint.
 * Returns KV reachability, site status, and basic metrics.
 * Used by cron job to detect silent failures.
 *
 * `status` has three states, because two of the three failure modes are
 * different problems: `degraded` (KV unreachable), `partial` (KV is fine but an
 * instrumented domain writes nothing, so every number is missing that domain)
 * and `healthy` (including "no traffic yet" — silence is not an outage).
 * `traffic_domains` says *which* domains are silent, so a monitor can decide
 * without guessing. See `tools/check_health_status.py`.
 *
 * `recentEvents` og `recentBuyClicks` er den tredje metrik-gruppe. `collectTraffic`
 * deler alle `p:v3:`-nøgler i tre: `page` (sidevisninger), `download` (filer) og
 * `event` (`trackEvent()` — bl.a. `buy-click` fra den delegerede lytter i
 * `site/track.js`). Kun de to første blev summeret her, så det eneste tal der
 * svarer på "prøvede nogen at købe?" blev beregnet og aldrig sagt. Det er et
 * *forsøg* på at købe, ikke et salg — salget står i Stripe-ledgeren.
 */
async function handleHealth(url, env) {
  const DAY = 86400 * 1000;
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - DAY).toISOString().slice(0, 10);

  let kvOk = false, recentVisits = null, recentDownloads = null, lastDeploy = null;
  let recentEvents = null, recentBuyClicks = null;
  let trafficStatus = 'unknown', trafficDomains = null;
  try {
    await env.VISITS.get('__health_probe__');
    kvOk = true;
  } catch {}
  try {
    const traffic = await collectTraffic(env, 2);
    trafficStatus = traffic.status;
    trafficDomains = traffic.domain_status || null;
    if (kvOk && ['ok', 'partial'].includes(traffic.status)) {
      recentVisits = 0;
      recentDownloads = 0;
      recentEvents = 0;
      recentBuyClicks = 0;
      for (const domainStats of Object.values(traffic.stats_by_domain || {})) {
        if (!domainStats) continue;
        for (const day of [today, yesterday]) {
          for (const info of Object.values(domainStats[day] || {})) recentVisits += info.visits;
        }
      }
      for (const domainStats of Object.values(traffic.downloads_by_domain || {})) {
        if (!domainStats) continue;
        for (const day of [today, yesterday]) {
          for (const info of Object.values(domainStats[day] || {})) recentDownloads += info.visits;
        }
      }
      // Emner på `event`-gruppen har formen `${sti}@${event}` (se `handleTrack`),
      // så et købsklik genkendes på suffikset og ikke på et hårdkodet helt path.
      for (const domainStats of Object.values(traffic.events_by_domain || {})) {
        if (!domainStats) continue;
        for (const day of [today, yesterday]) {
          for (const [subject, info] of Object.entries(domainStats[day] || {})) {
            recentEvents += info.visits;
            if (subject.endsWith(`@${BUY_CLICK_EVENT}`)) recentBuyClicks += info.visits;
          }
        }
      }
    }
  } catch {}

  const [waitlistLifetime, scansLifetime] = await Promise.all([
    readKvCounter(env, 'wl-count'),
    readKvCounter(env, 'csc-count'),
  ]);

  return jsonResp({
    ok: true,
    // `partial` er sin egen tilstand og ikke en variant af `healthy`. KV kan være
    // rask, mens et instrumenteret domæne ikke skriver en eneste nøgle — så er
    // tallene reelle og mangler et domæne, og det skal kunne ses i `status`.
    // `unknown` er *ikke* `degraded`: ingen trafik i vinduet er ikke en fejl, så
    // en ny installation eller to stille dage må ikke gøre cron rød.
    status: !kvOk ? 'degraded' : (trafficStatus === 'partial' ? 'partial' : 'healthy'),
    kv: kvOk,
    timestamp: new Date().toISOString(),
    // De fire `recent*` er **to dages** vinduer (`collectTraffic(env, 2)`), og
    // `waitlist_lifetime` + `scans_lifetime` er kumulative — en livslang tæller
    // kan kun stå stille eller stige, så et fald i `recentVisits` er ikke et
    // signal om scanneren. Målt 6/10: felterne hed `waitlist` og `scans`, så en
    // cron læste «50 scanninger» som «50 scanninger i to dage». Se
    // `handleStats` docblock og `tools/check_lifetime_counters.py`.
    stats: { recentVisits, recentDownloads, recentEvents, recentBuyClicks, waitlist_lifetime: waitlistLifetime, scans_lifetime: scansLifetime },
    traffic_status: trafficStatus,
    traffic_domains: trafficDomains,
    lastDeploy: lastDeploy,
    version: 4,
  });
}

/**
 * Clean Copy API — POST /api/clean-copy
 *
 * Accepts HTML and returns clean Markdown or plain text.
 * Free tier: no auth, up to 50 KB input, rate-limited client-side.
 * Pro tier (future): higher limits, custom cleanup rules.
 */

// Produkter med `"buyable": false` i `tools/stripe_catalog.json`: product_key ->
// besked. Tom i kilden; `build_sites.py` fylder linjen ud (tools/paused_sales.py),
// så salget åbnes og lukkes ét sted. Rør den ikke i hånden.
const PAUSED_SALES = {};

/**
 * Handle /api/header-check — fetches a URL server-side and returns all response headers.
 * Used by the Security Headers Checker tool. No CORS issues since it's server-side.
 */
async function handleHeaderCheck(request, url, env) {
  const targetUrlParam = url.searchParams.get('url');

  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  const limited = await rateLimitIp(request, env, 'header-check', HEADER_CHECK_RATE_LIMIT);
  if (limited) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Too many header checks this hour. Try again later.' }),
      { status: 429, headers }
    );
  }

  if (!targetUrlParam) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Missing ?url= parameter' }),
      { status: 400, headers }
    );
  }

  // Samme regel som på de tre andre ruter med en kaldersstyret URL. Målt 6/10 på
  // live: `?url=example.com` var en 400 her, mens /api/url-inspect svarede 200 på
  // den samme streng — og ruten er åben med CORS `*`, så `developers.html` kan
  // ikke anbefale `curl "?url=example.com"` uden at den virker. Svaret skal også
  // fortælle hvilken adresse der blev læst, så det er den parsede.
  const targetUrl = parseTargetUrl(targetUrlParam);
  if (!targetUrl) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Invalid URL — pass a full http:// or https:// address, or just the domain.' }),
      { status: 400, headers }
    );
  }

  // Same reasoning as /scan-proxy: this route is open and fetches a
  // caller-chosen URL, so without the guard it is an SSRF primitive for anyone
  // who finds it. It follows redirects, so the hop guard below walks the chain
  // by hand rather than letting the runtime follow it blind.
  if (!targetIsPublic(targetUrl)) {
    return new Response(
      JSON.stringify({ ok: false, error: 'That host cannot be checked. Only public websites can be checked — local and private network addresses are not reachable from here.' }),
      { status: 400, headers }
    );
  }

  try {
    const { response, finalUrl, redirected } = await followChecked(targetUrl.toString(), {
      method: 'GET',
      headers: {
        'User-Agent': 'HermesPassiv-SecurityHeaders/1.0 (+https://mahope.tools)',
        'Accept': 'text/html,application/xhtml+xml,application/xml,*/*',
      },
    });

    // Collect all response headers
    const responseHeaders = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    return new Response(JSON.stringify({
      ok: true,
      url: finalUrl,
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      redirected,
      finalUrl,
    }), { status: 200, headers });
  } catch (err) {
    // A private hop is the visitor's address, not our outage — 400 like every
    // other guard rejection, so the page can say what actually happened.
    if (err.privateTarget || err.tooManyHops) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 400, headers });
    }
    return new Response(JSON.stringify({
      ok: false,
      error: err.message || 'Failed to fetch URL',
    }), { status: 502, headers });
  }
}

async function handleCleanCopyAPI(request, env) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  // Ren CPU på et kaldersstyrt HTML-dokument, ingen ude-fetch. Tælles
  // alligevel, fordi arbejdet fylder den samme kvote som en hentning gør.
  const limited = await rateLimitIp(request, env, 'clean-copy', CLEAN_COPY_API_RATE_LIMIT);
  if (limited) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Too many conversions this hour. Try again later.' }),
      { status: 429, headers }
    );
  }

  if (request.method !== 'POST') {
    return new Response(
      JSON.stringify({ ok: false, error: 'POST only' }),
      { status: 405, headers }
    );
  }

  let body;
  try { body = await request.json(); }
  catch {
    return new Response(
      JSON.stringify({ ok: false, error: 'Invalid JSON body' }),
      { status: 400, headers }
    );
  }

  const html = String(body.html || '').trim();
  if (!html) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Missing html — send the HTML you want to convert.' }),
      { status: 400, headers }
    );
  }

  if (html.length > 50000) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Input too large (max 50 KB).' }),
      { status: 413, headers }
    );
  }

  const mode = body.mode === 'plain' ? 'plain' : 'markdown';

  try {
    let markdown;
    if (mode === 'plain') {
      markdown = _ccCleanText(_ccStripTagsSafe(html));
    } else {
      markdown = _ccHtmlToMarkdown(html);
    }

    return new Response(JSON.stringify({
      ok: true,
      markdown,
      mode,
      input_chars: html.length,
      output_chars: markdown.length,
      version: '1.5.2',
    }), { status: 200, headers });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Conversion failed: ' + (err.message || 'unknown error') }),
      { status: 500, headers }
    );
  }
}

/* ── Clean Copy Converter Core (embedded) ─────────────────────────────
 * Extracted from tools/clean_copy_core.js v1.5.2. Same engine as the
 * Chrome extension, CLI, web tool, and all other Clean Copy surfaces.
 * All functions prefixed _cc_ to avoid collisions with page-profile code.
 */

const _CC_CLEAN_RULES = [
  { pattern: /[\u201C\u201D]/g, replacement: '"' },
  { pattern: /[\u2018\u2019]/g, replacement: "'" },
  { pattern: /\u2014/g, replacement: ' -- ' },
  { pattern: /\u2013/g, replacement: ' - ' },
  { pattern: /[\u200B\u200C\u200D\uFEFF]/g, replacement: '' },
  { pattern: /[\u2060-\u2064\uFEFF]/g, replacement: '' },
  { pattern: /\u00A0/g, replacement: ' ' },
  { pattern: /([^\n \t])[ \t]{2,}/g, replacement: '$1 ' },
  { pattern: /\n{3,}/g, replacement: '\n\n' },
];

function _ccStripTagsSafe(html) {
  let out = '', i = 0, n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { out += html.slice(i); break; }
    out += html.slice(i, lt);
    let j = lt + 1, quote = null;
    while (j < n) {
      const ch = html[j];
      if (quote) { if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
      j++;
    }
    if (j >= n) { out += html.slice(lt); break; }
    i = j + 1;
  }
  return out;
}

function _ccCleanText(text) {
  let cleaned = text;
  for (const rule of _CC_CLEAN_RULES) cleaned = cleaned.replace(rule.pattern, rule.replacement);
  return cleaned.trim();
}

function _ccHtmlToMarkdown(html) {
  let md = html;

  // Strip script/style/noscript/template/head content
  md = md.replace(/<(script|style|noscript|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  // CDATA: keep content
  md = md.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');

  // Strip SVG/MathML subtrees entirely
  md = md.replace(/<(svg|math)\b[^>]*>[\s\S]*?<\/\1>/gi, (m, tag) => {
    if (tag.toLowerCase() === 'math') {
      const alt = /alt="([^"]*)"/i.exec(m);
      if (alt && alt[1]) return '\n' + alt[1].trim() + '\n';
    }
    return '';
  });

  // Form controls
  md = md.replace(/<select\b[^>]*>([\s\S]*?)<\/select>/gi, (_, body) => {
    const opts = [];
    const re = /<(?:option|optgroup)\b[^>]*>/gi;
    let m;
    while ((m = re.exec(body)) !== null) {
      const labelM = /label="([^"]*)"/i.exec(m[0]);
      if (labelM) { opts.push(labelM[1].trim()); continue; }
      const rest = body.slice(re.lastIndex);
      const text = /^([^<]*)/.exec(rest)[1];
      if (text.trim()) opts.push(text.trim());
    }
    return opts.length ? '\n' + opts.join('\n') + '\n' : '';
  });
  md = md.replace(/<(input|textarea)\b[^>]*>/gi, (m, tag) => {
    if (tag.toLowerCase() === 'textarea') return m;
    const val = /value="([^"]*)"/i.exec(m);
    return val && val[1] ? '\n' + val[1] + '\n' : '';
  });

  // iframe/object
  md = md.replace(/<(iframe|object)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, tag, body) => {
    if (tag.toLowerCase() === 'object') return '\n' + body.replace(/<param\b[^>]*>/gi, '') + '\n';
    return '\n' + body + '\n';
  });

  // details/summary
  md = md.replace(/<details[^>]*>([\s\S]*?)<\/details>/gi, (_, body) => {
    let out = '';
    const sum = body.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
    if (sum) out += '**' + _ccHtmlToMarkdown(sum[1]).trim() + '**\n\n';
    out += _ccHtmlToMarkdown(body.replace(/<summary[^>]*>[\s\S]*?<\/summary>/i, ''));
    return '\n' + out + '\n\n';
  });

  // Definition lists
  md = md.replace(/<dl[^>]*>([\s\S]*?)<\/dl>/gi, (_, body) => {
    const parts = [];
    const re = /<(dt|dd)[^>]*>([\s\S]*?)<\/\1>/gi;
    let m;
    while ((m = re.exec(body)) !== null) {
      const text = m[2].replace(/<[^>]*>/g, '').trim();
      if (!text) continue;
      parts.push(m[1].toLowerCase() === 'dt' ? '**' + text + '**' : ':   ' + text);
    }
    return parts.length ? '\n' + parts.join('\n') + '\n\n' : '';
  });

  // Figcaptions
  md = md.replace(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/gi, (_, cap) => '\n\n' + cap + '\n\n');

  // Blockquotes
  let bqPrev;
  do {
    bqPrev = md;
    md = md.replace(/<blockquote[^>]*>((?:(?!<\/?blockquote)[\s\S])*)<\/blockquote>/gi, (_, body) => {
      const inner = _ccHtmlToMarkdown(body);
      const quoted = inner.split('\n').map(l => (l ? '> ' + l : '>')).join('\n');
      return '\n' + quoted + '\n';
    });
  } while (md !== bqPrev);

  // Headings
  md = md.replace(/<h1[^>]*>(.*?)<\/h1>/gi, '# $1\n\n');
  md = md.replace(/<h2[^>]*>(.*?)<\/h2>/gi, '## $1\n\n');
  md = md.replace(/<h3[^>]*>(.*?)<\/h3>/gi, '### $1\n\n');
  md = md.replace(/<h4[^>]*>(.*?)<\/h4>/gi, '#### $1\n\n');
  md = md.replace(/<h5[^>]*>(.*?)<\/h5>/gi, '##### $1\n\n');
  md = md.replace(/<h6[^>]*>(.*?)<\/h6>/gi, '###### $1\n\n');

  // Bold / italic
  md = md.replace(/<(?:b|strong)[^>]*>(.*?)<\/(?:b|strong)>/gi, '**$1**');
  md = md.replace(/<(?:i|em)[^>]*>(.*?)<\/(?:i|em)>/gi, '*$1*');

  // Links
  md = md.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, inner) => {
    const text = inner.replace(/<img[^>]*>/gi, '').replace(/<[^>]*>/g, '').trim();
    if (!text || /^#/.test(href)) return inner;
    return '[' + text + '](' + href + ')';
  });

  // Images
  md = md.replace(/<img[^>]*src="([^"]*)"[^>]*alt="([^"]*)"[^>]*>/gi, '![$2]($1)');
  md = md.replace(/<img[^>]*src="([^"]*)"[^>]*>/gi, '![]($1)');

  // Code blocks
  md = md.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gis, (_, code) => {
    let lang = '';
    const langMatch = /<code[^>]*class=["'][^"']*\b(?:language-|lang-|brush:\s*)([a-zA-Z0-9+#_]+)\b[^"']*["'][^>]*>/i.exec(code)
      || /<pre[^>]*class=["'][^"']*\b(?:language-|lang-)([a-zA-Z0-9+#_]+)\b[^"']*["'][^>]*>/i.exec(code);
    if (langMatch) lang = langMatch[1].toLowerCase();
    code = code.replace(/<code[^>]*>/gi, '').replace(/<\/code>/gi, '');
    code = code.replace(/<br\s*\/?>/gi, '\n');
    return '```' + lang + '\n' + code.trim() + '\n```\n\n';
  });

  md = md.replace(/<code[^>]*>(.*?)<\/code>/gi, '`$1`');

  // Abbreviations
  const abbrSeen = new Set();
  md = md.replace(/<abbr[^>]*title="([^"]*)"[^>]*>([\s\S]*?)<\/abbr>|<abbr[^>]*>([\s\S]*?)<\/abbr>/gi, (m, title, term1, term2) => {
    const term = (term1 || '').trim() || (term2 || '').trim();
    if (!term) return '';
    const t = (title || '').trim();
    if (t && !abbrSeen.has(term.toLowerCase() + '|' + t)) {
      abbrSeen.add(term.toLowerCase() + '|' + t);
      return term + ' (' + t + ')';
    }
    return term;
  });

  // Tables
  const _ccAlignOf = (tag) => {
    const style = (tag.match(/style\s*=\s*[\x22\x27]([^\x22\x27]*)[\x22\x27]/i) || [])[1] || '';
    const attr = (tag.match(/\balign\s*=\s*[\x22\x27]([^\x22\x27]*)[\x22\x27]/i) || [])[1] || '';
    const hay = (style.replace(/;/g, ' ') + ' ' + attr).toLowerCase();
    if (/text-align\s*:\s*(center|right|left)|\b(center|right|left)\b/.test(hay)) {
      if (/\bleft\b/.test(hay)) return ':---';
      if (/\bright\b/.test(hay)) return '---:';
      if (/\bcenter\b/.test(hay)) return ':---:';
    }
    return null;
  };
  const _ccConvertTable = (_, tableHtml) => {
    const cellText = (cellHtml) => {
      let t = _ccHtmlToMarkdown(cellHtml);
      return t.replace(/\s*\n+\s*/g, ' ').replace(/\|/g, '\\|').trim();
    };
    const rows = []; const aligns = [];
    const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trm;
    while ((trm = trRe.exec(tableHtml)) !== null) {
      const cells = []; const rowAligns = [];
      const cellRe = /<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
      let cm;
      while ((cm = cellRe.exec(trm[1])) !== null) {
        cells.push(cellText(cm[3]));
        const spanMatch = /colspan\s*=\s*[\x22\x27]?(\d+)[\x22\x27]?/i.exec(cm[2]);
        const span = Math.max(1, parseInt(spanMatch ? spanMatch[1] : '1', 10) || 1);
        for (let s = 0; s < span; s++) {
          if (s === 0) rowAligns.push(_ccAlignOf(cm[2]));
          else rowAligns.push(null);
        }
      }
      rows.push(cells); aligns.push(rowAligns);
    }
    if (rows.length === 0) return '';
    const cols = Math.max(...rows.map(r => r.length));
    rows.forEach(r => { while (r.length < cols) r.push(''); });
    aligns.forEach(a => { while (a.length < cols) a.push(null); });
    const colAlign = Array(cols).fill(null);
    for (let c = 0; c < cols; c++) {
      for (const a of aligns) { if (a[c]) { colAlign[c] = a[c]; break; } }
    }
    const sepRow = Array.from({length: cols}, (_, i) => colAlign[i] || ' --- ');
    const out = ['| ' + rows[0].join(' | ') + ' |',
                 '|' + sepRow.join('|') + '|'];
    for (let i = 1; i < rows.length; i++) {
      out.push('| ' + rows[i].join(' | ') + ' |');
    }
    return '\n' + out.join('\n') + '\n\n';
  };
  let tblPrev;
  do {
    tblPrev = md;
    md = md.replace(/<table[^>]*>((?:(?!<table[\s>]|<\/table)[\s\S])*)<\/table>/gi, _ccConvertTable);
  } while (md !== tblPrev);

  // Lists
  const _ccConvertList = (_, openTag, body) => {
    const ordered = /^<ol/i.test(openTag);
    let idx = 0;
    const startAttr = /start\s*=\s*["']?(\d+)["']?/i.exec(openTag);
    if (ordered && startAttr) idx = Math.max(0, parseInt(startAttr[1], 10) - 1);
    const items = [];
    const re = /<li[^>]*>([\s\S]*?)<\/li>/gi;
    let m;
    while ((m = re.exec(body)) !== null) {
      idx += 1;
      const marker = ordered ? `${idx}. ` : '- ';
      const inner = m[1].replace(/^\s+/, '').replace(/\s+$/, '')
        .replace(/\n([ \t]*)- /g, (all, ws) => '\n  ' + ws + '- ')
        .replace(/\n([ \t]*)(\d+)\. /g, (all, ws, n) => '\n  ' + ws + n + '. ');
      items.push(marker + inner);
    }
    if (items.length === 0) return '\n' + body + '\n';
    return '\n' + items.join('\n') + '\n';
  };
  let listPrev;
  do {
    listPrev = md;
    md = md.replace(/(<(?:ul|ol)[^>]*>)((?:(?!<\/?(?:ul|ol)[^>]*>)[\s\S])*)<\/(?:ul|ol)>/gi, _ccConvertList);
  } while (md !== listPrev);

  // Paragraphs, breaks, horizontal rules
  md = md.replace(/<p[^>]*>(.*?)<\/p>/gi, '$1\n\n');
  md = md.replace(/<br\s*\/?>/gi, '\n');
  md = md.replace(/<hr\s*\/?>/gi, '---\n\n');

  // Strip remaining tags
  md = _ccStripTagsSafe(md);

  // HTML entities
  const _CC_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0',
    copy: '\u00A9', reg: '\u00AE', trade: '\u2122', hellip: '\u2026', mdash: '\u2014', ndash: '\u2013',
    lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
    eacute: '\u00E9', egrave: '\u00E8', agrave: '\u00E0', ccedil: '\u00E7', uuml: '\u00FC', ouml: '\u00F6', auml: '\u00E4',
    aring: '\u00E5', oslash: '\u00F8', aelig: '\u00E6', ntilde: '\u00F1', iuml: 'ï', szlig: '\u00DF', euro: '\u20AC', deg: '\u00B0' };
  md = md.replace(/&(#[0-9]+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, function (ent, body) {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ent;
    }
    return Object.prototype.hasOwnProperty.call(_CC_ENTITIES, body) ? _CC_ENTITIES[body] : ent;
  });
  md = md.replace(/&amp;/g, '&');

  // Whitespace cleanup
  md = md.replace(/\n{4,}/g, '\n\n');
  md = md.replace(/([^\n \t])[ ]{2,}/g, '$1 ');

  return _ccCleanText(md);
}

/* ── Compliance Site Check API — GET /api/compliance-scan?url=... ─────
 * Server-side port of mahope/compliance-site-check v2 (9 checks).
 * Used by /compliance-site-check.html and available as a free API.
 */

const CSC_CHECKS = {
  privacy: {
    label: 'Privacy Policy',
    type: 'page',
    paths: ['/privacy', '/privacy-policy', '/privacy/', '/datenschutz', '/legal/privacy'],
    hints: ['privacy', 'privatliv', 'datenschutz', 'data protection', 'personal data', 'personoplysninger', 'gdpr'],
    importance: 'Required by GDPR Art. 13-14 if you process personal data.',
  },
  terms: {
    label: 'Terms of Service',
    type: 'page',
    paths: ['/terms', '/terms-of-service', '/terms-and-conditions', '/tos', '/conditions', '/vilkar', '/agb'],
    // `vilkar` uden å og `betingelser` er ikke dobbelt sådan. Den danske
    // overskrift er «Vilkår og betingelser», og tjekket skal genkende både
    // `href="/betingelser"` og anchor-teksten — ellers får et dansk site
    // «Not found» om en vilkårside, der ligger i dets egen footer. Målt 1/10 på
    // `fode.example`, der kun har `/betingelser` og intet andet.
    hints: ['terms', 'conditions', 'betingelser', 'vilkar', 'vilkaar', 'agb', 'nutzungsbedingungen'],
    importance: 'Required for any commercial website, especially SaaS and e-commerce.',
  },
  cookie: {
    label: 'Cookie Consent Banner',
    type: 'scan',
    hints: ['cookie', 'cookieconsent', 'Cookiebot', 'cookie_notice', 'cookie-law', 'consent', 'OneTrust', 'cookielaw', 'cookiecontrol', 'osano', 'termly', 'complianz', 'cookiescript', 'CookieFirst', 'cookie_consent', 'cc-window', 'cookie-bar', 'cmp-banner', 'cmp-wrapper'],
    importance: 'Required by ePrivacy Directive / GDPR — opt-in for non-essential cookies.',
  },
  imprint: {
    label: 'Imprint / Impressum / Legal Notice',
    type: 'page',
    paths: ['/imprint', '/impressum', '/legal', '/legal-notice', '/legal/imprint', '/about/legal', '/site-notice', '/disclaimer'],
    hints: ['imprint', 'impressum', 'legal notice', 'legal disclosure', 'site notice', 'ansvarlig', 'udgiver'],
    importance: 'Required in Germany (§5 TMG, §18 MStV), Austria, Switzerland.',
  },
  accessibility: {
    label: 'Accessibility Statement',
    type: 'page',
    paths: ['/accessibility', '/accessibility-statement', '/a11y', '/accessibility/', '/tilgaengelighed', '/tilgaengelighedserklaering', '/erklaering', '/wcag', '/accessibility-declaration'],
    hints: ['accessibility', 'tilgaengelighed', 'wcag', 'a11y', 'barrierefreiheit'],
    importance: 'Required by EAA / EN 301 549 for public sector and essential-service websites.',
  },
  dpa: {
    label: 'Data Processing Agreement (DPA)',
    type: 'page',
    paths: ['/dpa', '/data-processing-agreement', '/databehandleraftale', '/dpa/', '/gdpr/dpa', '/gdpr-data-processing'],
    hints: ['data processing', 'databehandler', 'dpa agreement', 'processor agreement'],
    importance: 'Required when using third-party processors (hosting, analytics, SaaS).',
  },
  'security-headers': {
    label: 'Security Headers',
    type: 'headers',
    hints: [],
    importance: 'Protects against XSS, clickjacking, and downgrade attacks.',
  },
  'meta-tags': {
    label: 'Meta Tags',
    type: 'scan',
    hints: [],
    importance: 'Essential for SEO, social sharing, and mobile usability.',
  },
  hreflang: {
    label: 'Hreflang / Language Declaration',
    type: 'scan',
    hints: [],
    importance: 'Required for multilingual sites. Helps search engines serve the right language version.',
  },
};

function cscScoreLabel(s) {
  if (s >= 90) return 'A';
  if (s >= 70) return 'B';
  if (s >= 50) return 'C';
  return 'D';
}

async function cscFetch(urlStr, timeoutMs) {
  // Målt 30/9 af review: denne henter kaldersstyrede URL'er (compliance-scan
  // går videre til op til 12 sider på det samme websted) og fulgte redirects
  // uden at se dem. Et offentligt mål der 302er ind i 169.254.169.254 er derfor
  // det samme som at skrive adressen direkte — så værnet på *målet* alene er
  // ikke nok. Kæden gennemgås manuelt, og hvert hop prøves.
  let parsed;
  try { parsed = new URL(urlStr); } catch { return { ok: false, error: 'Invalid URL' }; }
  if (!targetIsPublic(parsed)) return { ok: false, error: 'That host cannot be scanned' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let resp = null;
    for (let hop = 0; hop <= 10; hop++) {
      resp = await fetch(parsed.toString(), {
        signal: controller.signal,
        headers: {
          'User-Agent': 'ComplianceSiteCheck/2.0 (+https://mahope.tools)',
          'Accept': 'text/html,application/xhtml+xml,*/*',
        },
        redirect: 'manual',
      });
      const location = resp.headers.get('location');
      if (resp.status >= 300 && resp.status < 400 && resp.status !== 304 && location) {
        let next;
        try { next = new URL(location, parsed); } catch { break; }
        if (!targetIsPublic(next)) return { ok: false, error: 'That redirect cannot be scanned' };
        parsed = next;
        continue;
      }
      break;
    }
    if (!resp) return { ok: false, error: 'No response' };
    clearTimeout(timer);
    const text = await resp.text();
    // Cap HTML size to keep memory bounded on Workers
    return { ok: true, html: text.slice(0, 500000), url: resp.url, status: resp.status, headers: resp.headers };
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') return { ok: false, error: 'Timeout' };
    return { ok: false, error: err.message };
  }
}

function cscDetectText(html, hints) {
  const lower = html.toLowerCase();
  return hints.some(h => lower.includes(h));
}

// Links forsiden peger på, som *kun er sitets egne*. Før dette gik scanneren
// ud fra, at en juridisk side hedder `/privacy`, `/terms` eller `/impressum` —
// men på dansk, norsk og tysk hedder de lige så ofte `/privatlivspolitik`,
// `/vilkar`, `/ansvarlig` eller `/da/legal-notice`. Så fik et site, der har
// privatlivspolitikken liggende og linker den i footeren, «Not found. Add a
// Privacy Policy page» — og det er det værste svar værktøjet kan give en kunde,
// fordi det er rigtigt og skræmmende på samme tid.
//
// Kun samme vært. Et link til et andet domæne er ikke en side i det site der
// blev indsendt, og at hente vilkårlig adresse på en kundes vegne er ikke
// noget et gratis værktøj skal gøre. `www.` tælles som samme vært, fordi
// `example.dk` og `www.example.dk` er det samme website.
const CSC_MAX_LINKS = 40;       // hvor mange links der læses ad gangen
const CSC_MAX_KANDIDATER = 3;   // hvor mange link-treffere pr. tjek der læses
const CSC_LINK_SPRING = /\.(pdf|zip|gz|tar|rar|7z|docx?|xlsx?|pptx?|csv|rtf|epub|jpg|jpeg|png|gif|svg|webp|ico|bmp|avif|css|js|mjs|json|xml|rss|atom|mp3|mp4|webm|ogg|wav|woff2?|ttf|eot|exe|dmg|apk)$/i;

function cscExtractLinks(html, baseUrl) {
  const base = new URL(baseUrl);
  const baseVært = base.host.toLowerCase().replace(/^www\./, '');
  const set = [];
  const setVærdier = new Set();
  // `<a …>` med op til 200 tegn indhold. Anchor-teksten er nødvendig, fordi
  // en footer meget ofte skriver «Privatlivspolitik» mens href'en er
  // `/da/legal-2` — kun href'en ville gå glip af den side, som er det hele
  // formålet med at følge links.
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]{0,200}?)<\/a>/gi)) {
    const attrs = m[1];
    const href = (attrs.match(/\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i) || []);
    const rå = (href[2] ?? href[3] ?? href[4] ?? '').trim();
    if (!rå || rå.startsWith('#') || /^(mailto:|tel:|sms:|javascript:|data:|blob:|file:)/i.test(rå)) continue;
    let u;
    try { u = new URL(rå, base); } catch { continue; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    if (u.host.toLowerCase().replace(/^www\./, '') !== baseVært) continue;
    if (CSC_LINK_SPRING.test(u.pathname)) continue;
    u.hash = '';
    const nøgle = u.toString();
    if (setVærdier.has(nøgle)) continue;
    // Forsiden selv er allerede læst, og gentagne links til den er spildt
    // budget — en footer har ofte tre «Privatlivspolitik» i sig.
    if (nøgle === base.toString() || nøgle.replace(/\/$/, '') === base.toString().replace(/\/$/, '')) continue;
    setVærdier.add(nøgle);
    set.push({ url: nøgle, text: m[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) });
    if (set.length >= CSC_MAX_LINKS) break;
  }
  return set;
}

// De link-treffere der ligner svaret på ét tjek. Rækkefølgen er dokumentets
// egen: et link i `<nav>` kommer før et i footeren, og et link der bærer
// checkets eget ord i teksten («Privatlivspolitik») er stærkere end et der
// kun har det i href'en (`/page-12`).
function cscFindLinkCandidates(links, check) {
  const stærke = [], svage = [];
  for (const l of links) {
    const href = l.url.toLowerCase();
    const text = l.text.toLowerCase();
    const iTekst = check.hints.find(h => text.includes(h));
    const iHref = check.hints.find(h => href.includes(h));
    if (iTekst) stærke.push(l);
    else if (iHref) svage.push(l);
  }
  return stærke.concat(svage).slice(0, CSC_MAX_KANDIDATER);
}

function cscCheckSecurityHeaders(headers) {
  const results = [];
  const get = (name) => headers.get(name) || '';
  const push = (check, ok, passDetail, warnDetail) =>
    results.push({ check, status: ok ? 'pass' : 'warn', detail: ok ? passDetail : warnDetail });

  const csp = get('content-security-policy');
  push('CSP', !!csp,
    'Content-Security-Policy header set.',
    'Content-Security-Policy header missing. CSP mitigates XSS and data injection.');

  const hsts = get('strict-transport-security');
  if (hsts) {
    const m = hsts.match(/max-age=(\d+)/i);
    const maxAge = m ? parseInt(m[1], 10) : 0;
    results.push({ check: 'HSTS', status: maxAge >= 31536000 ? 'pass' : 'warn',
      detail: maxAge >= 31536000 ? 'Strict-Transport-Security present with max-age >= 1 year.'
        : 'Strict-Transport-Security present but max-age < 1 year (recommend >= 31536000).' });
  } else {
    results.push({ check: 'HSTS', status: 'warn',
      detail: 'Strict-Transport-Security header missing. HSTS enforces HTTPS connections.' });
  }

  const xfo = get('x-frame-options');
  push('X-Frame-Options', !!xfo,
    'X-Frame-Options: ' + xfo + ' — prevents clickjacking.',
    'X-Frame-Options header missing. Your site can be embedded in iframes (clickjacking risk).');

  const xcto = get('x-content-type-options');
  push('X-Content-Type-Options', xcto.toLowerCase() === 'nosniff',
    'X-Content-Type-Options: nosniff — prevents MIME sniffing.',
    'X-Content-Type-Options: nosniff missing — browsers may execute scripts with wrong MIME types.');

  const rp = get('referrer-policy');
  results.push({ check: 'Referrer-Policy', status: rp ? 'pass' : 'info',
    detail: rp ? 'Referrer-Policy: ' + rp : 'Referrer-Policy header missing. Recommended for privacy control.' });

  const warnings = results.filter(r => r.status === 'warn');
  const passedCount = results.filter(r => r.status === 'pass').length;
  return {
    status: warnings.length === 0 ? 'pass' : 'warn',
    details: passedCount + '/' + results.length + ' header checks pass.' +
      (warnings.length ? ' Missing/weak: ' + warnings.map(w => w.check).join(', ') + '.' : ''),
    subResults: results,
  };
}

function cscCheckMetaTags(html) {
  const results = [];
  const lower = html.toLowerCase();

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch && titleMatch[1].trim().length > 0) {
    const t = titleMatch[1].trim();
    results.push({ check: 'Title', status: t.length >= 30 && t.length <= 120 ? 'pass' : 'warn',
      detail: 'Title present (' + t.length + ' chars)' +
        (t.length < 30 ? ' — too short for SEO (< 30 chars)' : t.length > 120 ? ' — too long (> 120 chars)' : '') });
  } else {
    results.push({ check: 'Title', status: 'fail', detail: 'Missing <title> tag. Critical for SEO and accessibility.' });
  }

  const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  if (descMatch && descMatch[1].trim().length > 0) {
    const d = descMatch[1].trim();
    results.push({ check: 'Meta Description', status: d.length >= 50 && d.length <= 320 ? 'pass' : 'warn',
      detail: 'Description found (' + d.length + ' chars)' +
        (d.length < 50 ? ' — too short for SERP' : d.length > 320 ? ' — may be truncated in SERP' : '') });
  } else {
    results.push({ check: 'Meta Description', status: 'fail', detail: 'Missing meta description tag.' });
  }

  const vp = html.match(/<meta[^>]+name=["']viewport["'][^>]*>/i);
  results.push({ check: 'Viewport', status: vp ? 'pass' : 'fail',
    detail: vp ? 'Viewport meta tag present — mobile responsive.' : 'Missing viewport meta tag. Mobile rendering may break.' });

  const canon = html.match(/<link[^>]+rel=["']canonical["'][^>]*>/i);
  results.push({ check: 'Canonical', status: canon ? 'pass' : 'info',
    detail: canon ? 'Canonical link tag present.' : 'No canonical link tag (recommended).' });

  const robots = html.match(/<meta[^>]+name=["']robots["'][^>]*>/i);
  results.push({ check: 'Robots', status: robots ? 'pass' : 'info',
    detail: robots ? 'Robots meta tag present.' : 'No robots meta tag (default index/follow is fine).' });

  const ogTitle = lower.includes('property="og:title') || lower.includes("property='og:title");
  results.push({ check: 'OG Title', status: ogTitle ? 'pass' : 'info',
    detail: ogTitle ? 'Open Graph title found.' : 'No og:title — social shares may look generic.' });

  const ogDesc = lower.includes('property="og:description') || lower.includes("property='og:description");
  results.push({ check: 'OG Description', status: ogDesc ? 'pass' : 'info',
    detail: ogDesc ? 'Open Graph description found.' : 'No og:description tag.' });

  const passedCount = results.filter(r => r.status === 'pass').length;
  const warns = results.filter(r => r.status === 'warn');
  const fails = results.filter(r => r.status === 'fail');
  return {
    status: fails.length === 0 ? (warns.length === 0 ? 'pass' : 'warn') : 'fail',
    details: passedCount + '/' + results.length + ' checks pass.' +
      (fails.length ? ' Missing: ' + fails.map(f => f.check).join(', ') + '.' : '') +
      (warns.length ? ' Warnings: ' + warns.map(w => w.check).join(', ') + '.' : ''),
    subResults: results,
  };
}

function cscCheckHreflang(html) {
  const results = [];
  const langMatch = html.match(/<html[^>]+lang=["']([a-z]{2,3}(-[a-z]{2,4})?)["']/i);
  results.push({ check: 'HTML lang attribute', status: langMatch ? 'pass' : 'fail',
    detail: langMatch ? 'lang="' + langMatch[1] + '" present.' :
      'Missing lang attribute on <html>. Required for accessibility (WCAG 3.1.1) and SEO.' });

  const hreflangLinks = html.match(/<link[^>]+rel=["']alternate["'][^>]+hreflang=["']([^"']+)["'][^>]*>/gi);
  results.push({ check: 'Hreflang tags', status: hreflangLinks ? 'pass' : 'info',
    detail: hreflangLinks
      ? hreflangLinks.length + ' hreflang tag(s) found: ' +
        hreflangLinks.map(l => { const m = l.match(/hreflang=["']([^"']+)["']/i); return m ? m[1] : '?'; }).join(', ') + '.'
      : 'No hreflang alternate links (only needed for multilingual sites).' });

  const fails = results.filter(r => r.status === 'fail');
  const passedCount = results.filter(r => r.status === 'pass').length;
  return {
    status: fails.length === 0 ? 'pass' : 'fail',
    details: passedCount + '/' + results.length + ' checks pass.' +
      (fails.length ? ' Missing: ' + fails.map(f => f.check).join(', ') + '.' : ''),
    subResults: results,
  };
}

// Én URL pr. kald holdt ruten fast i praksis: et bureau med fem kunders sites
// skulle trykke «Check» fem gange, og produktsiden lovede at Pro «crawls the
// site» — altså var det betalte den del, kunden ikke kunne se forskel på.
// Derfor tager `?url=` nu flere linjer, og svaret er én rapport pr. URL.
//
// To grænser er ikke valgt af udflugt. `CSC_MAX_URLS` er 5, fordi et bureau
// med flere kunder endnu er et bureau, og fordi hvert URL koster en hjemmeside
// plus de ni tjek. Og **fetch-budgettet er delt pr. kald, ikke pr. URL** —
// ellers kunne ét kald bruge 5 × 12 = 60 ude-kald, og det er flere
// subrequests end en Worker har på det billige niveau. Ét kald koster derfor
// højst CSC_MAX_PAGES, uanset hvor mange URL'er der står i — og det er delt
// **retfærdigt** mellem dem, se `cscBudgetAndele`.
const CSC_MAX_URLS = 5;
const CSC_MAX_PAGES = 12; // samlet budget for hele kaldet

// En delt tæller med **to** lofter: ét for hele kaldet (CSC_MAX_PAGES, så ét
// kald aldrig bliver dyrere end før multi-URL) og ét pr. URL (`urlLeft`), så
// rapport nummer fire ikke får en fuld rapport, mens rapport nummer fem får en
// der kun består af fund på sider, der aldrig blev læst.
//
// `spend(hoved)` med `hoved: true` er forsiden. Den låses ikke af et brugt
// loft, fordi uden den er der ingen rapport at skrive — men den tæller stadig
// mod begge, så fem URL'er aldrig kan sende mere end 12 kald. Det er den
// forskel på «delte budget» og «ikke noget budget»: målt 30/9 skrev den gamle
// kode fund på sider den aldrig hentede, fordi `spend()`s svar var ignoreret.
function cscBudget(limit) {
  return {
    left: limit,
    urlLeft: limit,
    spend(hoved) {
      if (!hoved && (this.left <= 0 || this.urlLeft <= 0)) return false;
      this.left--; this.urlLeft--;
      return true;
    },
  };
}

// Hver URL's andel af kaldets budget, summen er præcis CSC_MAX_PAGES og ingen
// andel er under 2 (forsiden + ét kandidat), fordi en rapport uden kandidater
// er det samme som ingen rapport. Resten fordeles til de første, så intet
// går til spilde: 3 URL'er giver 4+4+4, 5 URL'er giver 3+3+2+2+2.
//
// Det her er rettelsen på den målte fejl: med ét kald og fem URL'er lå hele
// budgettet i den første rapport, og de fire andre fik «Not found. Add a …
// page and link it from your footer» om sider, de aldrig havde set.
function cscBudgetAndele(antal) {
  const base = Math.floor(CSC_MAX_PAGES / antal);
  const rest = CSC_MAX_PAGES - base * antal;
  // `min` sikrer summen mod CSC_MAX_PAGES, også hvis CSC_MAX_URLS en gang
  // hæves — beløbet skal ikke kunne vokse med den.
  return Array.from({ length: antal }, (_, i) => Math.min(CSC_MAX_PAGES, Math.max(2, base + (i < rest ? 1 : 0))));
}

function cscNormalizeUrl(raw) {
  return raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
}

async function cscScanOne(targetUrl, budget, timeoutMs, deltMed = 1) {
  // Hjemmesiden er det første fetch i kaldets budget. Den tælles med, ellers
  // kostede ét kald CSC_MAX_PAGES + 1 ude-kald — og det er præcis det tal
  // kommentaren over CSC_MAX_PAGES lover.
  budget.spend(true);
  const home = await cscFetch(targetUrl.toString(), timeoutMs);
  if (!home.ok) return { ok: false, error: 'Cannot reach ' + targetUrl.host + ': ' + home.error };
  // Et kald på `https://site.dk/kontakt` læser den side, ikke forsiden — men
  // rapporten skrev kun værten og klienten skrev «the score is the homepage».
  // Så fik en kunde der bevidst ville tjekke kontaktsiden en rapport, der lævede
  // at have undersøgt noget andet. Vi tæller siderne og siger hvilken der blev
  // læst; `scanned_url` er den URL fetch'en endte på, så et redirect vises også.
  let sider = 1;
  // Siderne der faktisk blev læst, i den rækkefølge de blev læst. Før dette
  // var tallet nok: kunden fik at vide «12 sider», men ikke hvilke — og en
  // rapport der sendes videre til en kunde skal kunne efterprøves.
  const laeste = [home.url || targetUrl.toString()];
  // Samme side kan nås fra to forskellige tjek (`/legal` er både imprint-sti og
  // et link), og så bliver den læst to gange. Det er rigtigt at den blev læst,
  // men «Pages read (7)» må ikke optælle fem sider to gange — listen er det
  // kunden efterprøver, så den skal være et sæt. Dedup'en sker *uden om*
  // budgettet: en side læst to gange koster to kald, som før.
  const laesteSaet = new Set([cscNormalizeUrl(laeste[0])]);
  // Den side der faktisk blev læst, bruges som base for links: en footer der
  // peger på `/privatlivspolitik` skal læses som `https://www.site.dk/…`, ikke
  // som `https://site.dk/…`, hvis forsiden blev omdirigeret dertil.
  const sideUrl = new URL(home.url || targetUrl.toString());
  const links = home.html ? cscExtractLinks(home.html, sideUrl) : [];

  const passed = [];
  const failed = [];
  const notChecked = [];
  // De juridiske sider er **ikke** tjekket i denne løkke. De samles her og
  // læses forneden, én kandidat pr. tjek pr. runde — se kommentaren der.
  const sideChecks = [];

  for (const key of Object.keys(CSC_CHECKS)) {
    const check = CSC_CHECKS[key];
    const result = { key, label: check.label, status: 'unknown', details: '' };

    if (key === 'cookie') {
      const found = cscDetectText(home.html, check.hints);
      result.status = found ? 'pass' : 'fail';
      result.details = found ? 'Cookie consent banner detected on homepage.'
        : 'No cookie consent banner detected. Some banners load via JS — verify manually.';
      (found ? passed : failed).push(result);
      continue;
    }
    if (key === 'meta-tags') {
      const r = cscCheckMetaTags(home.html);
      result.status = r.status === 'pass' ? 'pass' : 'fail';
      result.details = r.details; result.subResults = r.subResults;
      (result.status === 'pass' ? passed : failed).push(result);
      continue;
    }
    if (key === 'hreflang') {
      const r = cscCheckHreflang(home.html);
      result.status = r.status === 'pass' ? 'pass' : 'fail';
      result.details = r.details; result.subResults = r.subResults;
      (result.status === 'pass' ? passed : failed).push(result);
      continue;
    }
    if (key === 'security-headers') {
      const r = cscCheckSecurityHeaders(home.headers);
      result.status = r.status;
      result.details = r.details; result.subResults = r.subResults;
      (result.status === 'pass' ? passed : failed).push(result);
      continue;
    }

    // type: page
    //
    // Rækkefølgen er hele rettelsen: **de sider forsiden selv peger på først**,
    // og de gættede stier bagefter. Før dette blev der kun gættet, så et site
    // med privatlivspolitikken på `/da/juridisk/privatlivspolitik` fik «Not
    // found» — ikke fordi siden manglede, men fordi ingen gæt ramte den. Et
    // link er bevis på, at siden findes; en gæt er ikke.
    //
    // De gættede stier er ikke væk: en footer kan linke «Cookie policy» uden at
    // linke nogen af de juridiske sider, og så er gættet det eneste bud.
    //
    // Den samme side tæller én gang. Tre links til samme cookie-side i footeren
    // ville ellers brænde tre kald af budgettet og skrive tre linjer i `laeste`.
    const laesteKandidater = new Set();
    const kandidater = [];
    for (const kandidat of cscFindLinkCandidates(links, check).map(l => l.url)
      .concat(check.paths.map(p => new URL(p, sideUrl).toString()))) {
      const nøgle = cscNormalizeUrl(kandidat);
      if (laesteKandidater.has(nøgle)) continue;
      laesteKandidater.add(nøgle);
      kandidater.push(kandidat);
    }
    sideChecks.push({ check, result, kandidater, næste: 0, fundet: false, fundetUrl: '', fraLink: false, udenBudget: false });
  }

  // **Tur for tur, ikke slange for slange.** Før dette blev kandidatlisten for
  // ét tjek læst helt igennem før det næste tjek fik lov at prøve: et site uden
  // juridiske sider (kun 404 på gætterne) brugte hele budgettet på privatliv og
  // vilkår, og de tre andre juridiske tjek skrev «Not found. Add a … page and
  // link it from your footer» uden at have set en eneste side. Målt 30/9 på tre
  // sites i ét kald: rapport tre var bygget på forsiden alene og havde fire
  // røde fund om sider, wordpress.org både har og linker til.
  //
  // Nu får hvert tjek én kandidat pr. runde, og et tjek der ikke har fundet
  // noget endnu, men har kandidater tilbage, får dem i næste runde. Budgettet
  // bliver brugt som en tur, og hvert tjek får mindst to kandidater.
  let tomt = false;
  let igang = true;
  while (igang && !tomt) {
    igang = false;
    for (const s of sideChecks) {
      if (s.fundet || s.næste >= s.kandidater.length) continue;
      igang = true;
      if (!budget.spend()) { tomt = true; break; }
      const kandidat = s.kandidater[s.næste++];
      const pr = await cscFetch(kandidat, timeoutMs);
      sider++;
      if (!pr.ok || pr.status >= 400) continue;
      const laesNøgle = cscNormalizeUrl(pr.url || kandidat);
      if (!laesteSaet.has(laesNøgle)) { laesteSaet.add(laesNøgle); laeste.push(pr.url || kandidat); }
      if (cscDetectText(pr.html, s.check.hints) || pr.status < 300) {
        s.fundet = true; s.fundetUrl = pr.url || kandidat;
      }
    }
  }

  for (const s of sideChecks) {
    // **Et fund er et fund, og «ikke læst» er ikke et fund.** Der er to slags
    // ulæste, og de skal ikke blandes:
    //
    // 1. Tjekket fik **ingen** kandidat læst, fordi kaldets budget var brugt op.
    //    Så er det slet ikke dømt, og det skal stå som sit eget. Før dette skrev
    //    den gamle kode «Not found. Add a … page and link it from your footer» om
    //    sådan et tjek — altså om en side den aldrig havde set. Målt 30/9 på den
    //    levende rute: rapport tre af tre sites var bygget på forsiden alene og
    //    havde fire sådanne fund, bl.a. om privatlivspolitikken hos
    //    wordpress.org, som både har den og linker den.
    // 2. Tjekket læste kandidater, men nåede ikke hele listen. Det er et fund —
    //    «vi læste 2 af 7 sandsynlige sider, ingen af dem var vilkårene» — og det
    //    skal siges i samme sætning, ellers er dommen stærkere end beviserne.
    if (tomt && !s.fundet && s.næste === 0) s.udenBudget = true;
    // Bevis uden et kald: forsiden *linker* siden. Den gamle kode troede det kun,
    // når footeren skrev præcis `href="/privacy"` — altså ikke
    // `href="https://wordpress.org/about/privacy/"`, som er den sti tusinder af
    // sites bruger. Nu er det den samme link-treffelse, som læsekandidaterne
    // ovenfor allerede bruger, så beviset er det samme bevis.
    if (!s.fundet) {
      const linket = cscFindLinkCandidates(links, s.check)[0];
      if (linket) { s.fundet = true; s.fundetUrl = linket.url; s.fraLink = true; }
    }

    const result = s.result;
    result.status = s.fundet ? 'pass' : (s.udenBudget ? 'unknown' : 'fail');
    if (s.fundet) {
      result.details = s.fraLink ? 'Linked from the homepage: ' + s.fundetUrl : 'Found at ' + s.fundetUrl;
    } else if (s.udenBudget) {
      // Formuleringen skal være sand i begge kald: et kald med ét URL er ikke
      // «scan den alene»-løsningen, så den må ikke love det.
      result.details = 'Not checked. This call reads '
        + (deltMed > 1
          ? CSC_MAX_PAGES + ' pages in total, shared across the sites you sent'
          : 'at most ' + CSC_MAX_PAGES + ' pages')
        + ', and this check got no page read within that. No finding was made'
        + (deltMed > 1 ? ' — send one site per call for a deeper check.' : '.');
    } else {
      result.details = 'Not found. Add a ' + s.check.label + ' page and link it from your footer.'
        + (s.næste < s.kandidater.length
          ? ' We checked ' + s.næste + ' of the ' + s.kandidater.length + ' pages we expected here'
            + (deltMed > 1
              ? ' — this call shares ' + CSC_MAX_PAGES + ' pages between ' + deltMed + ' sites.'
              : '. Check the rest by hand.')
          : '');
    }
    (s.fundet ? passed : s.udenBudget ? notChecked : failed).push(result);
  }

  const total = Object.keys(CSC_CHECKS).length;
  const score = Math.round((passed.length / total) * 100);
  return {
    ok: true,
    url: 'https://' + targetUrl.host,
    // Den side der faktisk blev læst. `home.url` er den endelige URL efter
    // redirects, så en kunde der klistrede `http://` ind og blev sendt til
    // `https://www.` ser den rigtige adresse. `pages_checked` er hvor mange
    // sider kaldet hentede — forsiden plus de juridiske sider den ledte efter.
    scanned_url: home.url || targetUrl.toString(),
    pages_checked: sider,
    // Hvilke sider der faktisk blev læst. `pages_checked` siger hvor mange
    // kald der gik, og det tal medtager 404'er, fordi et kald der svarer 404
    // også er et kald. Denne liste er den kunden skal kunne efterprøve, så den
    // indeholder kun sider der svarede med indhold. `laeste` kan ikke blive
    // længere end budgettet gør det muligt, og hvert kald kan følge redirects,
    // så listen er kortere end `sider`.
    pages_read: laeste,
    // Hvor mange juridiske sider der **ikke** blev dømt, fordi kaldets budget
    // løb ud før tjekket nåede igennem sine kandidater. De står ikke i
    // `failed`, fordi «Not found» er en dom og «ikke dømt» ingen dom er.
    // Klienten skal kunne skelne, ellers sender den en kunde en liste over
    // manglende sider, som scanneren aldrig har set.
    not_checked: notChecked.length,
    score,
    grade: cscScoreLabel(score),
    passed: passed.length,
    failed: failed.length,
    total,
    results: { passed, failed, notChecked },
    checks: CSC_CHECKS,
    version: '2.0',
  };
}

async function handleComplianceScan(request, url, env) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });

  const limited = await rateLimitIp(request, env, 'compliance-scan', COMPLIANCE_SCAN_RATE_LIMIT);
  if (limited) {
    return new Response(JSON.stringify({ ok: false, error: 'Too many site checks this hour. Try again later.' }), { status: 429, headers: corsHeaders });
  }

  const targetParam = url.searchParams.get('url');
  if (!targetParam) {
    return new Response(JSON.stringify({ ok: false, error: 'Missing ?url= parameter' }), { status: 400, headers: corsHeaders });
  }

  // Én URL pr. linje. Gentagne linjer tælles én gang — samme site to gange er
  // samme svar, og den skal ikke spise budget to gange.
  const rå = targetParam.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
  const settes = [];
  for (const r of rå) {
    const nøgle = cscNormalizeUrl(r);
    if (nøgle && !settes.some(x => cscNormalizeUrl(x) === nøgle)) settes.push(r);
  }
  if (settes.length > CSC_MAX_URLS) {
    return new Response(JSON.stringify({ ok: false,
      error: 'Scan up to ' + CSC_MAX_URLS + ' sites at a time — you sent ' + settes.length + '. Run them in batches.' }),
      { status: 400, headers: corsHeaders });
  }

  // En ugyldig linje er et 400 med hele linjen, også når de andre er gyldige:
  // en bureau der har indsat en tegnsfej ville ellers få to rapporter og en
  // stille skuffelse for den tredje.
  const targetUrls = [];
  for (const raw of settes) {
    const parsed = parseTargetUrl(raw);
    if (!parsed) {
      return new Response(JSON.stringify({ ok: false, error: 'Invalid URL: ' + raw }),
        { status: 400, headers: corsHeaders });
    }
    targetUrls.push(parsed);
  }

  // Basic rate limit: one origin per IP per 10 seconds via KV if available, else allow.
  const TIMEOUT_MS = 10000;
  const budget = cscBudget(CSC_MAX_PAGES);
  // Hver rapport får sin egen andel, og det er den del af budgettet der er
  // brugt op, der afgør om et tjek er **dømt** eller **ikke dømt**. Målt 30/9
  // på tre sites i ét kald: de to første fik fulde rapporter, og den tredje —
  // wordpress.org, som både har og linker sin privatlivspolitik — fik fire
  // røde fund om sider, der aldrig var læst.
  const andele = cscBudgetAndele(targetUrls.length);

  try {
    const rapporter = [];
    for (let i = 0; i < targetUrls.length; i++) {
      budget.urlLeft = andele[i];
      rapporter.push(await cscScanOne(targetUrls[i], budget, TIMEOUT_MS, targetUrls.length));
    }

    // Ét URL svarer i den gamle form. GitHub Action'en, alt hvad der har kaldt
    // ruten siden den blev skrevet, og enhver klient der læser `results` skal
    // blive ved med at virke — så skiftet sker først når der faktisk er flere.
    if (rapporter.length === 1) {
      const en = rapporter[0];
      if (!en.ok) {
        return new Response(JSON.stringify({ ok: false, error: en.error }),
          { status: 502, headers: corsHeaders });
      }
      await cscCountScan(env);
      return new Response(JSON.stringify(en), { status: 200, headers: corsHeaders });
    }

    const okRap = rapporter.filter(r => r.ok);
    // Hvis ingen af dem kom igennem, er det et fejlsvar — ikke to rækker
    // fejltekster, som om kunden havde fået sine sites scannet.
    if (okRap.length === 0) {
      return new Response(JSON.stringify({ ok: false, error: rapporter[0].error }),
        { status: 502, headers: corsHeaders });
    }
    await cscCountScan(env);

    return new Response(JSON.stringify({
      ok: true,
      multi: true,
      requested: targetUrls.length,
      scanned: okRap.length,
      failed: rapporter.length - okRap.length,
      reports: rapporter,
      version: '2.0',
    }), { status: 200, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: 'Scan failed: ' + (err.message || 'unknown') }),
      { status: 500, headers: corsHeaders });
  }
}

// Anonymous scan counter (no URL stored) for /api/stats visibility.
async function cscCountScan(env) {
  if (!env || !env.VISITS) return;
  try {
    const prev = parseInt((await env.VISITS.get('csc-count')) || '0', 10);
    await env.VISITS.put('csc-count', String(prev + 1), { expirationTtl: 365 * 86400 });
  } catch { /* best-effort */ }
}

/* ── Pro Checkout — GET /api/checkout ────────────────────────────
 * Returns the Stripe Payment Link and price for one Pro product.
 * KV keys: cc-pro-checkout (Clean Copy Pro), pp-pro-checkout (Page Profile
 * Pro), du-pro-checkout (DeskUptime Pro) — set via tools/set-checkout-url.sh.
 *
 * `?product=` takes the product_key from `docs/stripe-kontrakt.md` —
 * clean-copy-pro / deskuptime-pro / page-profile-pro — plus the older
 * shorthands cc / du / pp.
 *
 * An unknown or missing product is a 400 that names the valid keys. It was
 * `which = … : 'cc'` before (1/10): every unrecognised value silently fell
 * through to Clean Copy Pro, so `?product=deskuptime-pro` — the product_key
 * Stripe itself uses — returned Clean Copy's payment link, its price and its
 * product name. A buyer following that link pays for a different product than
 * the one the caller asked for, and the response says nothing is wrong. On the
 * one route that hands out a buy link, "I don't know that product" has to be an
 * answer.
 */
async function handleCheckout(request, url, env) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };
  // `Access-Control-Allow-Methods` loved at sige OPTIONS, men ruten besvarede
  // et preflight med det samme produkt-svar som et GET. 204 nu, så en indlejring
  // der spørger først får det svar den bad om.
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });

  // product_key først, så den kan læses som den hedder i kontrakten og i
  // `tools/stripe_catalog.json`; de korte former er beholdt, fordi de er det
  // ruten har svaret på hele sit liv.
  const asked = url.searchParams.get('product');
  const ALIASES = {
    'clean-copy-pro': 'cc', cc: 'cc',
    'deskuptime-pro': 'du', du: 'du',
    'page-profile-pro': 'pp', pp: 'pp',
  };
  const which = asked === null ? null : ALIASES[asked.trim().toLowerCase()];
  if (!which) {
    const VALID = 'Use one of: clean-copy-pro, deskuptime-pro, page-profile-pro.';
    // Kalderens egen tekst gengives ikke: det er en åben rute med CORS `*`, og
    // en fejl behøver ikke at vise et afkortet af strengen der kom uden om.
    return new Response(JSON.stringify({
      ok: false,
      error: `Unknown or missing product. ${VALID}`,
    }), { status: 400, headers: corsHeaders });
  }

  const kvKey = { pp: 'pp-pro-checkout', du: 'du-pro-checkout', cc: 'cc-pro-checkout' }[which];
  // `price` er til at vise, `price_usd` + `billing` er til at regne på. En
  // kalder må ikke skulle gætte om "$19/year" er et abonnement eller en
  // engangspris, og de to tal er hentet fra `tools/stripe_catalog.json`, der
  // spejler `docs/stripe-kontrakt.md` — så en pris der glide af, bliver rød i
  // `tests/checkout-route.test.mjs` i stedet for på en købsside.
  const meta = which === 'pp'
    ? {
        product: 'page-profile-pro',
        price: '$19/year',
        price_usd: 19,
        billing: 'yearly',
        note: 'Pro adds comparison mode, batch mode and client-ready HTML reports to the page-profile CLI.',
      }
    : which === 'du'
    ? {
        product: 'deskuptime-pro',
        price: '$19 one-time',
        price_usd: 19,
        billing: 'once',
        note: 'One-time license: desktop tray app, unlimited sites, webhook alerts and a client-ready report. Up to 3 machines, all v1.x updates.',
      }
    : {
        product: 'clean-copy-pro',
        price: '$19/year',
        price_usd: 19,
        billing: 'yearly',
        note: 'One license covers all 7 surfaces: Chrome, Firefox, Edge, CLI, VS Code, Obsidian, GitHub Action.',
      };

  // Stripe Payment Links (Mahope.dk-kontoen). KV-nøglen kan stadig overstyre.
  const STRIPE_LINKS = {
    pp: 'https://buy.stripe.com/9B6eVcgHp7YK69ggN9bMQ04',
    du: 'https://buy.stripe.com/7sY9AS9eX3Iu418fJ5bMQ01',
    cc: 'https://buy.stripe.com/6oU4gy76PgvgdBIdAXbMQ00',
  };
  // Sat på pause: 200 med produktet og prisen, men intet link at betale på.
  // Heller ikke KV-overstyringen, ellers kunne en gammel nøgle sælge forbi pausen.
  const pausedNote = PAUSED_SALES[meta.product];
  if (pausedNote) {
    return new Response(JSON.stringify({
      ok: true, live: false, buyable: false, checkout_url: null, ...meta, note: pausedNote.replace(/<[^>]*>/g, ''),
    }), { status: 200, headers: corsHeaders });
  }
  let checkoutUrl = STRIPE_LINKS[which];
  try {
    checkoutUrl = (await env.VISITS.get(kvKey)) || checkoutUrl;
  } catch { /* KV not available */ }
  const live = !!checkoutUrl;

  return new Response(JSON.stringify({
    ok: true,
    live,
    buyable: live,
    checkout_url: checkoutUrl,
    ...meta,
  }), { status: 200, headers: corsHeaders });
}

/* ================= bugbottle live demo ================= */


const BB_MAX_MESSAGE = 4000;
const BB_REPORT_TYPES = ['bug', 'idea', 'other'];
const BB_MAX_SCREENSHOT_DATA_URL = 2_900_000;
const BB_DAY_LIMIT = 200;
const BB_PER_TYPE_LIMIT = 50;

function bbJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    },
  });
}

function bbDay() {
  return new Date().toISOString().slice(0, 10);
}

async function handleBugbottleDemo(request, url, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
  }
  // GET: the demo page reads back recent reports (no personal data — only what
  // reporters deliberately sent through the public demo form).
  if (request.method === 'GET') {
    try {
      const day = bbDay();
      const list = [];
      let cursor = null;
      do {
        const page = await env.VISITS.list({ prefix: `bb:${day}:r:`, cursor });
        for (const k of page.keys) {
          const v = await env.VISITS.get(k.name);
          if (v) list.push(JSON.parse(v));
        }
        cursor = page.list_complete ? null : page.cursor;
      } while (cursor && list.length < 25);
      list.sort((a, b) => (b.at || 0) - (a.at || 0));
      return bbJson({ ok: true, reports: list.slice(0, 25) });
    } catch {
      return bbJson({ ok: true, reports: [] });
    }
  }
  if (request.method !== 'POST') {
    return bbJson({ ok: false, error: 'POST only' }, 405);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return bbJson({ ok: false, error: 'Body must be JSON.' }, 400);
  }

  // --- validation mirroring bugbottle/server rules ---
  const message = typeof body.message === 'string' ? body.message.trim().slice(0, BB_MAX_MESSAGE) : '';
  if (!message) return bbJson({ ok: false, error: 'Write a message first.' }, 400);

  const type = BB_REPORT_TYPES.includes(body.type) ? body.type : 'other';

  const ctxIn = body.context && typeof body.context === 'object' ? body.context : {};
  const context = {
    page: String(ctxIn.page ?? '').slice(0, 300),
    viewport: String(ctxIn.viewport ?? ''),
    language: String(ctxIn.language ?? '').slice(0, 20),
  };

  // screenshot: only accept a data URL within limits; never fail the report on it
  let screenshotStored = false;
  let screenshotBytes = 0;
  if (typeof body.screenshotDataUrl === 'string' && body.screenshotDataUrl.length > 0) {
    if (body.screenshotDataUrl.length > BB_MAX_SCREENSHOT_DATA_URL) {
      return bbJson({ ok: false, error: 'Screenshot too large.' }, 413);
    }
    if (!body.screenshotDataUrl.startsWith('data:image/png;base64,')) {
      return bbJson({ ok: false, error: 'Only PNG data URLs are accepted.' }, 415);
    }
    screenshotStored = true;
    screenshotBytes = Math.floor((body.screenshotDataUrl.length - 22) * 0.75);
  }

  // console entries: cap count and size, keep them as plain objects
  let consoleEntries = Array.isArray(body.console) ? body.console : [];
  consoleEntries = consoleEntries.slice(0, 100).map((e) => ({
    level: e && (e.level === 'error' || e.level === 'warn') ? e.level : 'log',
    text: String((e && e.text) || '').slice(0, 500),
  }));

  // --- rate limiting (KV counters, self-expiring) ---
  const day = bbDay();
  const dayKey = `bb:${day}:count`;
  const dayCount = parseInt((await env.VISITS.get(dayKey)) || '0', 10);
  if (dayCount >= BB_DAY_LIMIT) {
    return bbJson({ ok: false, error: 'Demo is at its daily limit of reports. Try again tomorrow.' }, 429);
  }

  // --- store ---
  const id = crypto.randomUUID().slice(0, 8);
  const record = {
    id,
    type,
    message,
    context,
    consoleCount: consoleEntries.length,
    consoleSample: consoleEntries.slice(-3),
    screenshot: screenshotStored ? { bytes: screenshotBytes } : null,
    at: Date.now(),
  };
  await env.VISITS.put(`bb:${day}:r:${id}:${Date.now()}`, JSON.stringify(record), { expirationTtl: 30 * 86400 });
  await env.VISITS.put(dayKey, String(dayCount + 1), { expirationTtl: 2 * 86400 });

  return bbJson({ ok: true, id }, 201);
}

/**
 * URL Inspector — fetch URL, trace redirect chain, return headers
 * GET /api/url-inspect?url=https://example.com
 */
async function handleUrlInspect(request, url, env) {
  const corsHeaders = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-allow-headers': 'Content-Type',
    'content-type': 'application/json',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });

  const limited = await rateLimitIp(request, env, 'url-inspect', URL_INSPECT_RATE_LIMIT);
  if (limited) {
    return new Response(JSON.stringify({ error: 'Too many URL inspections this hour. Try again later.' }), { status: 429, headers: corsHeaders });
  }

  const rawTargetParam = url.searchParams.get('url');
  if (!rawTargetParam) {
    return new Response(JSON.stringify({ error: 'Missing ?url= parameter' }), { status: 400, headers: corsHeaders });
  }
  // Målte 6/10 på live: `?url=example.com` svarede 400 «Invalid URL», fordi
  // `new URL()` kræver et skema. Formularen på deskuptime.com, mahope.tools og
  // mahope.tools/da siger «we add https:// if you leave it out» — men den
  // normalisering lå kun i one-off-check.js, så løftet holdt kun med JS, og
  // formen er `method="get" action="/api/url-inspect"`, så den skal virke
  // uden. Ruten er også åben for enhver klient (CORS `*`), så den skal svare på
  // det samme input som den side der sender det. Reglen ligger nu i
  // parseTargetUrl(), som de tre andre ruter med en kaldersstyret URL også
  // bruger, så to ruter på samme flade ikke kan svare forskelligt igen.
  const target = parseTargetUrl(rawTargetParam);
  if (!target) {
    return new Response(JSON.stringify({ error: 'Invalid URL' }), { status: 400, headers: corsHeaders });
  }
  // The route is open (no license) and fetches a caller-chosen URL, so it needs
  // the same guard as /scan-proxy and /api/report. It is guarded on *every*
  // redirect hop too, not just the first: a public URL that 302s to
  // http://169.254.169.254/ is the same SSRF with one extra step.
  if (!targetIsPublic(target)) {
    return new Response(JSON.stringify({ error: 'That host cannot be inspected. Only public websites can be inspected — local and private network addresses are not reachable from here.' }), { status: 400, headers: corsHeaders });
  }

  const redirects = [];
  // Kæden starter på den *parsede* adresse, ikke på rå-strengen: `URL` har nu
  // normaliseret `example.com` til `https://example.com/`, og hvis vi hentede
  // rå-strengen igen ville svaret og det vi rapporterer pege på to forskellige
  // ting for det samme kald. Hop-værnet nedenfor dømmer `current` for hvert hop.
  let currentUrl = target.href;
  let finalResponse = null;
  const MAX_HOPS = 15;

   let hop = 0;
   while (hop <= MAX_HOPS) {
     let retryAttempt = 0;
     let fetched = false;
     let response, statusCode, location, hopHeaders, next;
     while (!fetched && retryAttempt <= 1) {
       response = await fetch(currentUrl, {
         method: 'GET',
         redirect: 'manual',
         headers: { 'User-Agent': 'URLInspector/1.0 (Cloudflare Worker; https://mahope.tools)' }
       });
       statusCode = response.status;
       if (statusCode === 502 && retryAttempt < 1) {
         retryAttempt++;
         continue; // retry same request
       }
       fetched = true;
       location = response.headers.get('location');
       hopHeaders = {};
       response.headers.forEach((value, key) => {
         if (Object.keys(hopHeaders).length < 80) {
           hopHeaders[key] = value;
         }
       });
     }
     // Now process response
     if (statusCode >= 300 && statusCode < 400 && statusCode !== 304 && location) {
       redirects.push({
         hop: hop + 1,
         url: currentUrl,
         status: statusCode,
         statusText: response.statusText,
         location: location,
         headers: hopHeaders,
       });
       try {
         next = new URL(location, currentUrl);
       } catch (_) {
         return new Response(JSON.stringify({ error: 'Invalid redirect location', redirects, finalUrl: currentUrl }), {
           status: 200, headers: corsHeaders,
         });
       }
       // Every hop, not only the first: a public URL that redirects into
       // 169.254.169.254 is the same SSRF one step later. The chain collected so
       // far is returned so the visitor can see where it stopped.
       if (!targetIsPublic(next)) {
         return new Response(JSON.stringify({ error: 'That redirect cannot be inspected — it points at a local or private network address.', redirects, finalUrl: currentUrl }), {
           status: 400, headers: corsHeaders,
         });
       }
       currentUrl = next.href;
       hop++;
     } else {
       finalResponse = {
         url: currentUrl,
         status: statusCode,
         statusText: response.statusText,
         headers: hopHeaders,
       };
       break;
     }
   }

  if (!finalResponse) {
    finalResponse = {
      url: currentUrl,
      status: 0,
      statusText: 'Too many redirects (> ' + MAX_HOPS + ' hops)',
      headers: {},
    };
  }

  // Extract key security headers for a quick overview
  const secHeaders = [
    'strict-transport-security', 'content-security-policy',
    'x-content-type-options', 'x-frame-options', 'x-xss-protection',
    'referrer-policy', 'permissions-policy', 'access-control-allow-origin',
  ];
  const presentSecurity = {};
  for (const h of secHeaders) {
    if (finalResponse.headers[h]) presentSecurity[h] = finalResponse.headers[h];
  }

  const result = {
    // Den adresse vi faktisk undersøgte — `target.href`, altså den parsede og
    // normaliserede. Rå-strengen ville stå her for et kald på `example.com`, så
    // et svar og det det svarer om ikke ville være det samme.
    inspectUrl: target.href,
    finalUrl: finalResponse.url,
    totalRedirects: redirects.length,
    redirectChain: redirects,
    finalStatus: finalResponse.status,
    finalStatusText: finalResponse.statusText,
    securityHeaders: presentSecurity,
    // The list we looked for, so a client can name what is *missing* instead of
    // only what is there. Without it the eight names live in every caller, and
    // the next change to `secHeaders` silently leaves them all behind.
    securityHeadersChecked: secHeaders,
    allHeaders: finalResponse.headers,
    ssl: await fetchSslInfo(finalResponse.url),
    message: redirects.length > 0
      ? `→ ${redirects[redirects.length - 1].url} (${redirects.length} redirect${redirects.length > 1 ? 's' : ''})`
      : 'No redirects',
  };

  return new Response(JSON.stringify(result, null, 2), { status: 200, headers: corsHeaders });
}

/**
 * Fetch live TLS certificate info for the final URL's host via dnslabs.com
 * (free JSON API, no key, performs a real handshake). Best-effort: any failure
 * returns { available: false } so the main inspect result is never broken.
 */
async function fetchSslInfo(finalUrl) {
  try {
    const host = new URL(finalUrl).hostname;
    if (!finalUrl.startsWith('https://')) {
      return { available: false, reason: 'Final URL is not HTTPS' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`https://www.dnslabs.com/api/ssl?q=${encodeURIComponent(host)}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'URLInspector/1.0 (Cloudflare Worker)' },
    });
    clearTimeout(timer);
    if (!res.ok) return { available: false, reason: 'SSL lookup unavailable (HTTP ' + res.status + ')' };
    const data = await res.json();
    const cert = data.cert || {};
    return {
      available: true,
      host,
      validTo: cert.not_after || null,
      daysRemaining: typeof cert.days_remaining === 'number' ? cert.days_remaining : null,
      issuer: cert.issuer_cn || (data.chain && data.chain[0] && data.chain[0].issuer_cn) || null,
      tlsVersion: data.tls_version || null,
      chainTrusted: !!data.chain_trusted,
      checks: (data.checks || []).map(c => ({ id: c.id, label: c.label, status: c.status, detail: c.detail })),
      source: 'dnslabs.com live TLS handshake',
    };
  } catch (_) {
    return { available: false, reason: 'SSL lookup failed or timed out' };
  }
}

/* ================= BugBottle inbox (all Mahope sites) =================
 *
 * POST /api/bugreport  — receives a BugBottle report from any of the product
 *                        sites, stores it in KV (bb:inbox:<ts>:<id>, 30 days)
 *                        and mails it to Mads through Resend.
 * GET  /api/bugreport?key=<BB_ADMIN_KEY> — the last 50 reports as JSON,
 *                        screenshot data left out.
 *
 * Only the mahope.tools Pages project carries RESEND_API_KEY / BB_ADMIN_KEY;
 * the other dists answer 503 so their pages post to https://mahope.tools.
 */
const BB_INBOX_ORIGINS = new Set([
  'eucomplypro.com', 'deskuptime.com', 'bugbottle.dev', 'cleancopy.tools', 'transmute.run', 'mahope.tools',
].flatMap((h) => [`https://${h}`, `https://www.${h}`]));
const BB_INBOX_IP_LIMIT = 30;
const BB_INBOX_DAY_LIMIT = 300;
const BB_INBOX_MAX_BODY = 4 * 1024 * 1024;
const BB_INBOX_STORE_SCREENSHOT_MAX = 1_000_000;      // chars of data URL kept in KV
const BB_INBOX_MAIL_SCREENSHOT_MAX = 2 * 1024 * 1024; // decoded bytes attached to the mail
const BB_INBOX_FROM = 'BugBottle <bugs@mahoje.dk>';
const BB_INBOX_TO = 'mads@mahoje.dk';

function bbInboxOriginAllowed(origin) {
  if (!origin) return false;
  if (BB_INBOX_ORIGINS.has(origin)) return true;
  return /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.pages\.dev$/i.test(origin);
}

function bbInboxHeaders(origin) {
  const h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (bbInboxOriginAllowed(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'POST, GET, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

function bbInboxJson(obj, status, origin) {
  return new Response(JSON.stringify(obj), { status, headers: bbInboxHeaders(origin) });
}

function bbEsc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function bbStr(v, max) {
  return typeof v === 'string' ? v.replace(/\0/g, '').slice(0, max) : '';
}

function bbHostOf(request, page) {
  for (const cand of [request.headers.get('origin'), request.headers.get('referer'), page]) {
    try {
      if (cand && /^https?:\/\//i.test(cand)) return new URL(cand).host;
    } catch { /* not a URL */ }
  }
  return 'unknown-site';
}

function bbNormaliseElements(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const out = [];
  for (const item of list.slice(0, 10)) {
    if (!item || typeof item !== 'object') continue;
    const r = item.rect && typeof item.rect === 'object' ? item.rect : {};
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0);
    const attributes = {};
    if (item.attributes && typeof item.attributes === 'object') {
      for (const [k, v] of Object.entries(item.attributes).slice(0, 20)) {
        if (typeof v === 'string' && !/^data-bugbottle/i.test(k)) attributes[bbStr(k, 60)] = bbStr(v, 200);
      }
    }
    out.push({
      selector: bbStr(item.selector, 300), tag: bbStr(item.tag, 40), text: bbStr(item.text, 200),
      rect: { x: num(r.x), y: num(r.y), width: num(r.width), height: num(r.height) }, attributes,
    });
  }
  return out;
}

function bbNormaliseBreadcrumbs(raw) {
  if (!Array.isArray(raw)) return [];
  const kinds = new Set(['click', 'navigation', 'submit', 'visibility']);
  const out = [];
  for (const item of raw.slice(-30)) {
    if (!item || typeof item !== 'object' || !kinds.has(item.kind)) continue;
    const c = { ts: bbStr(item.ts, 40), kind: item.kind };
    for (const k of ['target', 'text', 'from', 'to']) if (typeof item[k] === 'string') c[k] = bbStr(item[k], k === 'text' ? 40 : 300);
    out.push(c);
  }
  return out;
}

function bbNormaliseConsole(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-50).filter((e) => e && typeof e === 'object').map((e) => ({
    ts: bbStr(e.ts, 40),
    level: e.level === 'error' || e.level === 'warn' ? e.level : 'log',
    message: bbStr(e.message ?? e.text, 500),
  })).filter((e) => e.message);
}

function bbRenderMail(rec, host) {
  const TYPE = { bug: 'Bug', idea: 'Idea', other: 'Feedback' };
  const facts = [
    ['Site', host], ['Type', TYPE[rec.type] || rec.type], ['Page', rec.context.page || '—'],
    ['Viewport', rec.context.viewport || '—'], ['Language', rec.context.language || '—'],
    ['Browser', rec.context.userAgent || '—'], ['Reporter', rec.email || 'not given'],
    ['Received', new Date(rec.at).toISOString()], ['Id', rec.id],
  ];
  const text = [];
  const html = [];
  text.push(`${TYPE[rec.type] || 'Report'} from ${host}`, '', rec.message, '');
  html.push(`<h2 style="margin:0 0 .5em;font:600 18px system-ui,sans-serif">${bbEsc(TYPE[rec.type] || 'Report')} from ${bbEsc(host)}</h2>`);
  html.push(`<pre style="white-space:pre-wrap;font:15px/1.5 system-ui,sans-serif;margin:0 0 1em">${bbEsc(rec.message)}</pre>`);
  html.push('<table style="border-collapse:collapse;font:13px system-ui,sans-serif">');
  for (const [k, v] of facts) {
    text.push(`${k}: ${v}`);
    html.push(`<tr><td style="padding:2px 12px 2px 0;color:#666;vertical-align:top">${bbEsc(k)}</td><td style="padding:2px 0">${bbEsc(v)}</td></tr>`);
  }
  html.push('</table>');
  if (rec.elements.length) {
    text.push('', 'Element pointed at:');
    html.push('<h3 style="font:600 14px system-ui,sans-serif;margin:1em 0 .3em">Element pointed at</h3><ul style="font:13px system-ui,sans-serif">');
    for (const el of rec.elements) {
      const attrs = Object.entries(el.attributes).map(([k, v]) => `${k}="${v}"`).join(' ');
      const line = `${el.selector}${el.text ? ` — "${el.text}"` : ''}${attrs ? ` (${attrs})` : ''} at ${el.rect.x},${el.rect.y} ${el.rect.width}×${el.rect.height}`;
      text.push(`- ${line}`);
      html.push(`<li><code>${bbEsc(line)}</code></li>`);
    }
    html.push('</ul>');
  }
  if (rec.breadcrumbs.length) {
    text.push('', 'What happened before:');
    html.push('<h3 style="font:600 14px system-ui,sans-serif;margin:1em 0 .3em">What happened before</h3><ul style="font:13px system-ui,sans-serif">');
    for (const c of rec.breadcrumbs) {
      const bits = [c.ts, c.kind, c.target, c.text ? `"${c.text}"` : '', c.from ? `${c.from} →` : '', c.to].filter(Boolean).join(' ');
      text.push(`- ${bits}`);
      html.push(`<li>${bbEsc(bits)}</li>`);
    }
    html.push('</ul>');
  }
  if (rec.console.length) {
    text.push('', `Console (${rec.console.length}):`);
    const lines = rec.console.map((e) => `${e.ts ? e.ts + ' ' : ''}[${e.level}] ${e.message}`);
    text.push(...lines);
    html.push(`<h3 style="font:600 14px system-ui,sans-serif;margin:1em 0 .3em">Console (${rec.console.length})</h3>`);
    html.push(`<pre style="font:12px/1.4 ui-monospace,monospace;background:#f4f4f2;padding:8px;overflow:auto">${bbEsc(lines.join('\n'))}</pre>`);
  }
  if (rec.screenshot) {
    text.push('', rec.screenshot.attached ? 'Screenshot attached.' : `Screenshot omitted (${rec.screenshot.bytes} bytes).`);
    html.push(`<p style="font:13px system-ui,sans-serif;color:#666">${rec.screenshot.attached ? 'Screenshot attached.' : `Screenshot omitted (${rec.screenshot.bytes} bytes).`}</p>`);
  }
  text.push('', 'Sent by BugBottle · https://bugbottle.dev');
  html.push('<p style="font:12px system-ui,sans-serif;color:#888;margin-top:1.5em">Sent by <a href="https://bugbottle.dev">BugBottle</a></p>');
  return { text: text.join('\n'), html: html.join('\n') };
}

async function handleBugreport(request, url, env) {
  const origin = request.headers.get('origin') || '';
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: bbInboxOriginAllowed(origin) ? 204 : 403, headers: bbInboxHeaders(origin) });
  }
  if (origin && !bbInboxOriginAllowed(origin)) {
    return bbInboxJson({ ok: false, error: 'Origin not allowed.' }, 403, origin);
  }
  if (!env || !env.RESEND_API_KEY) {
    return bbInboxJson({ ok: false, error: 'inbox not configured' }, 503, origin);
  }

  if (request.method === 'GET') {
    const key = url.searchParams.get('key') || '';
    if (!env.BB_ADMIN_KEY || !key || !timingSafeEqual(key, env.BB_ADMIN_KEY)) {
      return bbInboxJson({ ok: false, error: 'Unauthorized.' }, 401, origin);
    }
    const names = [];
    let cursor = null;
    do {
      const page = await env.VISITS.list({ prefix: 'bb:inbox:', cursor });
      for (const k of page.keys) names.push(k.name);
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    names.sort().reverse();
    const reports = [];
    for (const name of names.slice(0, 50)) {
      const v = await env.VISITS.get(name);
      if (!v) continue;
      try {
        const rec = JSON.parse(v);
        if (rec.screenshot) rec.screenshot = { bytes: rec.screenshot.bytes, stored: !!rec.screenshot.dataUrl };
        reports.push(rec);
      } catch { /* skip */ }
    }
    return bbInboxJson({ ok: true, count: reports.length, reports }, 200, origin);
  }

  if (request.method !== 'POST') return bbInboxJson({ ok: false, error: 'POST only.' }, 405, origin);

  const declared = parseInt(request.headers.get('content-length') || '0', 10);
  if (declared > BB_INBOX_MAX_BODY) return bbInboxJson({ ok: false, error: 'Report is too large.' }, 413, origin);
  let raw;
  try {
    raw = await request.text();
  } catch {
    return bbInboxJson({ ok: false, error: 'Could not read body.' }, 400, origin);
  }
  if (raw.length > BB_INBOX_MAX_BODY) return bbInboxJson({ ok: false, error: 'Report is too large.' }, 413, origin);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return bbInboxJson({ ok: false, error: 'Body must be JSON.' }, 400, origin);
  }
  if (!body || typeof body !== 'object') return bbInboxJson({ ok: false, error: 'Body must be JSON.' }, 400, origin);

  // --- validation: same rules as handleBugbottleDemo / bugbottle/server ---
  const message = bbStr(body.message, BB_MAX_MESSAGE).trim();
  if (!message) return bbInboxJson({ ok: false, error: 'Write a message first.' }, 400, origin);
  const type = BB_REPORT_TYPES.includes(body.type) ? body.type : 'other';
  const emailRaw = bbStr(body.email, 200).trim();
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw) ? emailRaw : '';
  const ctxIn = body.context && typeof body.context === 'object' ? body.context : {};
  const context = {
    page: bbStr(ctxIn.page ?? ctxIn.url, 500),
    viewport: bbStr(ctxIn.viewport, 32),
    language: bbStr(ctxIn.language, 20),
    userAgent: bbStr(ctxIn.userAgent, 500),
  };
  let screenshotDataUrl = '';
  let screenshotBytes = 0;
  if (typeof body.screenshotDataUrl === 'string' && body.screenshotDataUrl.length > 0) {
    if (body.screenshotDataUrl.length > BB_MAX_SCREENSHOT_DATA_URL) {
      return bbInboxJson({ ok: false, error: 'Screenshot too large.' }, 413, origin);
    }
    if (!body.screenshotDataUrl.startsWith('data:image/png;base64,')) {
      return bbInboxJson({ ok: false, error: 'Only PNG data URLs are accepted.' }, 415, origin);
    }
    screenshotDataUrl = body.screenshotDataUrl;
    screenshotBytes = Math.floor((screenshotDataUrl.length - 22) * 0.75);
  }
  const consoleEntries = bbNormaliseConsole(body.console);
  const elements = bbNormaliseElements(body.elements ?? body.element);
  const breadcrumbs = bbNormaliseBreadcrumbs(body.breadcrumbs);

  // --- rate limit: 30 per IP per day, 300 per day in total ---
  const day = bbDay();
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const ipDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
  const ipHash = [...new Uint8Array(ipDigest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
  const ipKey = `bb:rl:${day}:${ipHash}`;
  const allKey = `bb:rl:${day}:all`;
  const [ipCount, allCount] = await Promise.all([env.VISITS.get(ipKey), env.VISITS.get(allKey)]);
  if (parseInt(ipCount || '0', 10) >= BB_INBOX_IP_LIMIT || parseInt(allCount || '0', 10) >= BB_INBOX_DAY_LIMIT) {
    return bbInboxJson({ ok: false, error: 'Too many reports today. Try again tomorrow.' }, 429, origin);
  }

  // --- store ---
  const at = Date.now();
  const id = crypto.randomUUID().slice(0, 8);
  const host = bbHostOf(request, context.page);
  const rec = { id, at, host, type, message, email, context, console: consoleEntries, elements, breadcrumbs, screenshot: null };
  if (screenshotDataUrl) {
    rec.screenshot = { bytes: screenshotBytes, attached: screenshotBytes <= BB_INBOX_MAIL_SCREENSHOT_MAX };
    if (screenshotDataUrl.length <= BB_INBOX_STORE_SCREENSHOT_MAX) rec.screenshot.dataUrl = screenshotDataUrl;
  }
  await env.VISITS.put(`bb:inbox:${String(at).padStart(14, '0')}:${id}`, JSON.stringify(rec), { expirationTtl: 30 * 86400 });
  await Promise.all([
    env.VISITS.put(ipKey, String(parseInt(ipCount || '0', 10) + 1), { expirationTtl: 2 * 86400 }),
    env.VISITS.put(allKey, String(parseInt(allCount || '0', 10) + 1), { expirationTtl: 2 * 86400 }),
  ]);

  // --- mail via Resend ---
  const TYPE = { bug: 'Bug', idea: 'Idea', other: 'Feedback' };
  const firstLine = message.split(/\r?\n/)[0].trim();
  const subject = `[BugBottle] ${host} · ${TYPE[type]}: ${firstLine.length > 60 ? firstLine.slice(0, 59).trimEnd() + '…' : firstLine}`;
  const { text, html } = bbRenderMail(rec, host);
  const mail = { from: BB_INBOX_FROM, to: [BB_INBOX_TO], subject, html, text, tags: [{ name: 'source', value: 'bugbottle' }] };
  if (email) mail.reply_to = email;
  if (rec.screenshot && rec.screenshot.attached) {
    mail.attachments = [{ filename: `bugbottle-${id}.png`, content: screenshotDataUrl.slice(22), content_type: 'image/png' }];
  }
  let mailed = false;
  let mailId = null;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(mail),
    });
    if (r.ok) {
      const j = await r.json().catch(() => ({}));
      mailed = true;
      mailId = j.id || null;
    } else {
      console.error('bugreport: resend answered', r.status, (await r.text()).slice(0, 300));
    }
  } catch (e) {
    console.error('bugreport: resend failed', e && e.message);
  }
  if (mailId) {
    rec.mailId = mailId;
    await env.VISITS.put(`bb:inbox:${String(at).padStart(14, '0')}:${id}`, JSON.stringify(rec), { expirationTtl: 30 * 86400 });
  }
  return bbInboxJson({ ok: true, id, mailed }, 201, origin);
}

/* ================= Stripe: salg, licenser og downloads ================= */

/**
 * Payment Links (Mahope.dk-kontoen) sender køberen til /thanks?session_id=…
 * Levering sker idempotent ud fra checkout-sessionen — både fra tak-siden
 * (GET /api/stripe/fulfillment) og fra webhooken (checkout.session.completed),
 * så køberen får sin licens/download, selv hvis den ene vej fejler.
 *
 * Secrets på mahope-tools-projektet: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
 * RESEND_API_KEY. Betalte filer ligger i KV som paidfile:<navn> (ikke i dist).
 */
// `subscription: true` betyder, at produktet sælges som et årligt abonnement.
// Kunden skal kunne opsige og hente fakturaer selv, så sådanne køb får kundeportalen.
const BILLING_PORTAL_URL = 'https://billing.stripe.com/p/login/6oU4gy76PgvgdBIdAXbMQ00';
// Målt 27/9, alle fem licensprodukter, med curl mod den URL `home` peger på:
// hvilken side har et sted at sætte nøglen ind?
//   clean-copy-pro    cleancopy.tools/activate/ — **siden ER aktiveringen**:
//                     en HowTo med trinene "Open the Clean Copy extension
//                     options" / "Paste your license key" / "Confirm
//                     activation". Knappen lander i instruktionen, så en
//                     `activateHint` her ville være støj.
//   deskuptime-pro    deskuptime.com/ — knappen lander på **installations-
//                     siden**, og den siger hvad appen gør med nøglen
//                     (site/deskuptime/index.html:99).
//   transmute-desktop transmute.run/ — dokumentationsside. 0 nøglefelter, og
//                     ingen af os har et sted, hvor nøglen sættes ind.
//   page-profile-pro  mahope.tools/page-profile — nøglen sættes ind med en
//                     kommando, som står i page-profile/README.md.
//   eucomply-pro      eucomplypro.com/pro/ — feltet "Pro License Key" i
//                     plugin'en (auditedwp/plugin/eucomply.php:246 og :1994).
// Konklusion: 3 af 5 har et målt sted, 1 har slet ikke brug for det, og 1 har
// **ingen dokumenteret aktivering**. `activateHint` er derfor et felt der kun
// findes på de tre, aldrig en standardsætning — det er derfor porten
// `check_stripe_ctas` ikke kan skelne, og derfor dømmes det i testen på begge
// veje. Den manglende er en produktregulær mangel, ikke en tekstopgave:
// skrivning dem kræver en side, der ikke findes endnu.
const STRIPE_PRODUCTS = {
  'clean-copy-pro': { name: 'Clean Copy Pro', kind: 'license', maxDevices: 5, subscription: true, lifetime: true, home: 'https://cleancopy.tools/activate/', homeDa: 'https://cleancopy.tools/da/activate/' },
  'deskuptime-pro': { name: 'DeskUptime Pro', kind: 'license', maxDevices: 3, home: 'https://deskuptime.com/', homeDa: 'https://deskuptime.com/da/', activateHint: 'The desktop app asks for the licence key the first time you start it. Free without a key: the command-line tool.', activateHintDa: 'Desktop-appen beder om licensnøglen, første gang du starter den. Gratis uden nøgle: kommandolinjeværktøjet.' },
  'transmute-desktop': { name: 'Transmute Desktop', kind: 'license', maxDevices: 3, home: 'https://transmute.run/', homeDa: 'https://transmute.run/da/' },
  // `home` er det leveringssvaret kalder `activate_url`, og det havnede på
  // /pricing/ — en butiksvindue. Køberen fik "Activate it here" og en knap
  // "How to activate" på /thanks, og begge endte dér, målt 27/9: /pricing/ er
  // 200 men har 0 input og nævner ikke nøglen. /pro/ er den side der siger hvad
  // nøglen overhovedet låser op ("The Pro license is validated in the free
  // WordPress plugin"), så den er det ærlige mål. `activateHint` siger hvor
  // nøglen sættes ind, målt i auditedwp/plugin/eucomply.php:246 og :1994 —
  // menuen "EUComply > Settings" og feltet "Pro License Key".
  'eucomply-pro': { name: 'EUComply Pro', kind: 'license', maxDevices: 1, perSite: true, subscription: true, lifetime: true, home: 'https://eucomplypro.com/pro/', homeDa: 'https://eucomplypro.com/da/pro/', activateHint: 'In WordPress: EUComply > Settings, in the "Pro License Key" field. On the web: https://mahope.tools/compliance-report', activateHintDa: 'I WordPress: EUComply > Settings, i feltet "Pro License Key". På nettet: https://mahope.tools/da/compliance-report' },
  'page-profile-pro': { name: 'Page Profile Pro', kind: 'license', maxDevices: 3, subscription: true, lifetime: true, home: 'https://mahope.tools/page-profile', homeDa: 'https://mahope.tools/da/page-profile', activateHint: 'In a terminal, in the folder with the script: python3 page_profile.py --activate YOUR-KEY', activateHintDa: 'I en terminal, i mappen med scriptet: python3 page_profile.py --activate DIN-NØGLE' },
  // `link` er betalingslinket fra Stripe-kontrakten. Det står her og ikke i
  // `site/*.html`, fordi `tools/check_stripe_ctas.py` (regel 5) forbyder et
  // download-produkts link at stå på en side, mens filerne ikke ligger i KV —
  // og fordi `/api/paid-files` så kan vælge at udlevere det *kun* når de gør.
  'eucomply-dpa': { name: 'GDPR DPA template', kind: 'download', link: 'https://buy.stripe.com/bJe7sK8aT4My7dk7czbMQ05', files: ['dpa-template.pdf', 'dpa-template.md'] },
  'eucomply-nis2-clauses': { name: 'NIS2 / DORA Vendor Clause Set', kind: 'download', link: 'https://buy.stripe.com/4gM4gydvd92OapwgN9bMQ06', files: ['nis2-vendor-clauses.pdf', 'nis2-vendor-clauses.md'] },
  'eucomply-nda-clauses': { name: 'Mutual NDA Clause Set', kind: 'download', link: 'https://buy.stripe.com/aFafZg1Mv92OdBI8gDbMQ07', files: ['nda-clause-set.pdf', 'nda-clause-set.md'] },
  'eucomply-eaa-statement': { name: 'EAA Accessibility Statement', kind: 'download', link: 'https://buy.stripe.com/3cI7sK2Qz3IugNUgN9bMQ08', files: ['eaa-statement-template.pdf', 'eaa-statement-template.md'] },
  'eucomply-report-kit': { name: 'Client Compliance Report Kit', kind: 'download', link: 'https://buy.stripe.com/00wdR8bn5a6S0OWeF1bMQ09', files: ['monthly-report-template.pdf', 'monthly-report-template.md', 'quarterly-narrative-template.pdf', 'quarterly-narrative-template.md', 'change-log-spec.pdf', 'change-log-spec.md'] },
  'eucomply-template-bundle': { name: 'EUComply Complete Template Bundle', kind: 'download', link: 'https://buy.stripe.com/eVqaEW0Iren855c68vbMQ0a', files: ['dpa-template.pdf', 'dpa-template.md', 'nis2-vendor-clauses.pdf', 'nis2-vendor-clauses.md', 'nda-clause-set.pdf', 'nda-clause-set.md', 'eaa-statement-template.pdf', 'eaa-statement-template.md', 'monthly-report-template.pdf', 'monthly-report-template.md', 'quarterly-narrative-template.pdf', 'quarterly-narrative-template.md', 'change-log-spec.pdf', 'change-log-spec.md'] },
  'eu-compliance-ebook-bundle': { name: 'EU Compliance E-book Bundle', kind: 'download', link: 'https://buy.stripe.com/fZu9AScr9a6SbtA68vbMQ0b', files: ['compliance-bundle.pdf', 'compliance-bundle-v1.0.zip'] },
  'support-mahope-oss': { name: 'Support for Mahoje open source', kind: 'donation' },
};
const DOWNLOAD_TTL_DAYS = 60;
// Lifetime ("founding-pris", første 100 køb pr. produkt) sælges som en
// engangspris på det samme Stripe-produkt som årsabonnementet, og kun på
// produkter med `lifetime: true` ovenfor. Prisen skelnes alene på sin
// lookup_key: `<product_key>-lifetime-v<n>`. Købet giver en licens til samme
// produkt (samme `product`, så klienterne ikke skal kende en ny nøgle), men
// uden `expires_at` og med `lifetime: true`. Den har intet abonnement, så ingen
// abonnements-webhook kan forkorte den (se `invoice.paid`). Kun en fuld
// refundering eller en chargeback tilbagekalder den, som ved andre engangskøb.
const LIFETIME_SUFFIX = /-lifetime$/;

/** Additivt felt til licenssvarene: kun til stede på lifetime-licenser. */
function lifetimeField(rec) {
  return rec && rec.lifetime === true ? { lifetime: true } : {};
}
const SUBSCRIPTION_GRACE_DAYS = 7;
const SALES_FROM = 'Mahoje tools <orders@mahoje.dk>';
// Kundehenvendelser skal lande i produktets egen indbakke (support@<produktets domæne>)
// og dermed læses som produktfeedback. `home` er katalogens autoritative domæne;
// produkter uden `home` (downloads, donationer) bruger mahope.tools.
const SUPPORT_FALLBACK = 'support@mahope.tools';

function supportAddress(productKey) {
  const home = STRIPE_PRODUCTS[productKey] && STRIPE_PRODUCTS[productKey].home;
  if (typeof home !== 'string') return SUPPORT_FALLBACK;
  try {
    const host = new URL(home).hostname.toLowerCase();
    return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(host) ? `support@${host}` : SUPPORT_FALLBACK;
  } catch {
    return SUPPORT_FALLBACK;
  }
}

function hex(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}
function randomHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return hex(b);
}

async function stripeGet(env, path, signal) {
  const r = await fetch('https://api.stripe.com/v1/' + path, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    ...(signal ? { signal } : {}),
  });
  if (!r.ok) { const e = new Error(`stripe ${r.status}`); e.status = r.status; throw e; }
  return r.json();
}

function stripeId(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return String(value.id || value.payment_intent || '');
  return '';
}

function invoicePaymentIntents(invoice) {
  const intents = [];
  const add = (value) => {
    const id = stripeId(value);
    if (id.startsWith('pi_')) intents.push(id);
    if (value && typeof value === 'object') {
      add(value.payment_intent);
      add(value.payment);
    }
  };
  add(invoice && invoice.payment_intent);
  const payments = invoice && invoice.payments && (Array.isArray(invoice.payments) ? invoice.payments : invoice.payments.data);
  if (Array.isArray(payments)) payments.forEach(add);
  return [...new Set(intents)];
}

async function invoicePaymentIntentsFromStripe(env, invoice) {
  const ids = invoicePaymentIntents(invoice);
  const invoiceId = stripeId(invoice && invoice.id);
  if (ids.length || !invoiceId) return ids;
  try {
    const expanded = await stripeGet(env, `invoices/${encodeURIComponent(invoiceId)}?expand[]=payments`);
    return invoicePaymentIntents(expanded);
  } catch {
    return ids;
  }
}

/** Stripe-Signature: t=<ts>,v1=<hex hmac of "t.body">. 5 minutters tolerance. */
async function verifyStripeSignature(header, rawBody, secret) {
  const parts = Object.fromEntries(String(header || '').split(',').map(p => p.split('=')).filter(p => p.length === 2)
    .map(([k, v]) => [k.trim(), v.trim()]));
  const sigs = String(header || '').split(',').filter(p => p.trim().startsWith('v1=')).map(p => p.trim().slice(3));
  const t = parseInt(parts.t, 10);
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - t) > 300) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${rawBody}`));
  const expected = hex(new Uint8Array(mac));
  return sigs.some(s => timingSafeEqual(s.toLowerCase(), expected));
}

/**
 * Deterministisk id pr. session: HMAC(webhook-secret, "<formål>:<session>").
 * Tak-side og webhook kan køre samtidigt (og KV er eventually consistent), så
 * begge veje SKAL nå frem til samme licensnøgle/download-token.
 */
async function sessionDerivedId(env, purpose, sessionId) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.STRIPE_WEBHOOK_SECRET || env.STRIPE_SECRET_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${purpose}:${sessionId}`));
  return hex(new Uint8Array(mac)).slice(0, 32);
}

async function ipHash(request) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(dailySalt() + '|ip|' + ip));
  return hex(new Uint8Array(d));
}

/**
 * Tæller kald pr. IP pr. time og svarer 429 over grænsen.
 *
 * Fejler åbent: hvis KV ikke findes eller kaster, er svaret null og kaldet
 * går igennem. En tæller der går ned må aldrig tage en betalende kundes
 * værktøj med, og en 429 skal derfor aldrig være den eneste grund til at et
 * scanner-kald fejler.
 *
 * Nøglen er pr. IP og ikke pr. IP+UA, så grænsen ikke kan omgås ved at skifte
 * User-Agent. `scope` holder ruterne adskilte, så et bureau der scanner mange
 * kunders sider ikke brænder sin egen rapportkvote af.
 */
async function rateLimitIp(request, env, scope, max) {
  try {
    if (!env.VISITS) return null;
    const key = `rl:${scope}:${await ipHash(request)}:${Math.floor(Date.now() / 3600000)}`;
    const hits = parseInt((await env.VISITS.get(key)) || '0', 10);
    if (hits >= max) return { scope, max };
    await env.VISITS.put(key, String(hits + 1), { expirationTtl: 7200 });
    return null;
  } catch {
    return null;
  }
}

/** Besked til Mads om en betaling, han skal se på. Svarer, om mailen er taget imod, og kaster aldrig. */
async function alertMads(env, subject, text, idempotencyKey) {
  if (!env.RESEND_API_KEY) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(4000),
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
      body: JSON.stringify({ from: SALES_FROM, to: ['mads@mahope.dk'], subject: `[Stripe] ${subject}`, text,
        tags: [{ name: 'source', value: 'stripe-alert' }] }),
    });
    // 409: samme nøgle er brugt før. Er den anden mail kun på vej, kan den nå at fejle, så det tæller ikke som sendt.
    if (r.ok || (idempotencyKey && r.status === 409 && !/concurrent/.test(await r.text()))) return true;
    console.error('besked til Mads fejlede', subject, r.status);
  } catch (e) {
    console.error('besked til Mads fejlede', subject, e && e.message);
  }
  return false;
}

/**
 * Leverer én betalt checkout-session. Idempotent på tre måder:
 *  - licensnøgle og download-token er afledt af session-id'et (samme resultat
 *    uanset om tak-side og webhook kører samtidigt),
 *  - en eksisterende licens-record overskrives aldrig (aktiverede enheder bevares),
 *  - mailen sendes med Resend-idempotency-nøgle og gentages, hvis den fejlede.
 */
async function setFulfillmentPending(env, key, value) {
  await env.VISITS.put(key, JSON.stringify(value), { expirationTtl: FULFILLMENT_PENDING_TTL_SECONDS });
}

async function clearFulfillmentPending(env, key) {
  try { await env.VISITS.delete(key); } catch {}
}

/**
 * Split et downloadprodukts filer i dem der ligger i KV lige nu, og dem der
 * mangler. `handlePaidDownload` svarer 503 på en fil der mangler, så et link
 * til en sådan fil er et løfte kunden ikke kan indfri. Målt 26/9: ingen af de
 * svyv downloadprodukter har `kv_verified` (opgave 24), så det er ikke hypotetisk.
 * Kun metadata læses — `head` henter ikke filens indhold.
 */
async function paidFilesStatus(env, files) {
  const ready = [], missing = [];
  for (const f of files) {
    // `head` er metadata-only og den normale vej. En binding uden den må ikke
    // låse en betalt kunde ude, så der faldes tilbage på et stream — aldrig på
    // `get` uden type, der ville hente hele filen ind i hukommelsen.
    const there = env.VISITS.head ? await env.VISITS.head(`paidfile:${f}`) : await env.VISITS.get(`paidfile:${f}`, 'stream');
    if (there) ready.push(f); else missing.push(f);
  }
  return { ready, missing };
}

/**
 * GET /api/paid-files — hvilke betalte downloadprodukter der kan leveres lige nu.
 *
 * Svaret er den *eneste* måde en side må få et betalingslink for et
 * downloadprodukt. Runden gennem `paidFilesStatus` er ikke kosmetik: et
 * downloadprodukt uden `kv_verified` må ikke have sit link nogen sted i `site/`
 * (`tools/check_stripe_ctas.py`, regel 5), fordi køberen ellers betaler for en
 * download der svarer 503 i `/api/download`. Så linket udleveres her, og kun
 * når alle filer ligger i KV — ellers udelades det helt, så siden ikke kan sælge
 * noget vi ikke kan levere, og tænder automatisk den dag filerne uploades.
 *
 * KV-fejl er **ikke** "ikke klar": et 503 ville få siden til at skjule alle
 * købsknapper, altså slås fra salget ved en fejl. Derfor er `kv_ok: false` sin
 * egen tilstand, og siden viser da ingen status, kun et forsigtigt "vi kunne ikke
 * nå at tjekke" — aldrig en påstand om at filerne mangler.
 *
 * Nøglerne læses med ét `list` og ikke 30 `head`. Samme svar, én KV-rundeslør
 * i stedet for tredive i træk ved hvert sidevisning — `paidFilesStatus` bruges
 * kun til det ene produkt en køber lige har betalt, her skal alle produkter på
 * én side.
 */
async function handlePaidFiles(url, env) {
  const only = (url.searchParams.get('product') || '').trim();
  const products = [];
  let present = null;
  try {
    const listed = await env.VISITS.list({ prefix: 'paidfile:', limit: 1000 });
    present = new Set((listed.keys || []).map((k) => k.name));
  } catch {
    // `present` bliver null, og svaret siger fra om at vide det i stedet for at
    // påstå at filerne mangler.
  }
  for (const [key, product] of Object.entries(STRIPE_PRODUCTS)) {
    if (product.kind !== 'download') continue;
    if (only && key !== only) continue;
    const ready = present ? product.files.filter((f) => present.has(`paidfile:${f}`)).length : 0;
    const entry = {
      product: key,
      name: product.name,
      files: product.files.length,
      ready,
      missing: present ? product.files.length - ready : null,
      // Leverbart kræver *alle* filer: en delvis levering er et køb der
      // mangler noget, og `withPaidFiles` giver kunden netop dem ved navn.
      available: present ? ready === product.files.length : false,
    };
    if (entry.available && product.link) entry.payment_link = product.link;
    products.push(entry);
  }
  return jsonResp({ ok: true, kv_ok: present !== null, products });
}

/** Svarformen til /thanks og kvitteringsmailen: kun filer der virker, plus de manglende ved navn. */
async function withPaidFiles(env, result, token) {
  const product = STRIPE_PRODUCTS[result.product];
  if (!product || product.kind !== 'download') return result;
  const { ready, missing } = await paidFilesStatus(env, product.files);
  const out = { ...result, downloads: ready.map(f => ({ file: f, url: `https://mahope.tools/api/download/${token}/${encodeURIComponent(f)}` })) };
  if (missing.length) out.downloads_missing = missing; else delete out.downloads_missing;
  return out;
}

const ORDER_UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];

/**
 * Hvor købet kom fra: siden og kampagnen, aldrig hvem køberen er.
 * `client_reference_id` følger Stripe-sessionen. utm_* gør ikke; dem sætter
 * Stripe kun på /thanks-adressen, så de kommer med kaldet derfra. Samme tegn og
 * længder som Stripe selv tillader; en værdi uden for dem kasseres.
 */
function orderSource(session, params) {
  const out = {};
  const ref = session && session.client_reference_id;
  if (/^[A-Za-z0-9_-]{1,200}$/.test(ref || '')) out.client_reference_id = ref;
  for (const name of ORDER_UTM) {
    const value = (params && params.get(name)) || '';
    if (/^[A-Za-z0-9_-]{1,150}$/.test(value)) out[name] = value;
  }
  return out;
}

/** Svaret til køberen: ordreposten uden `source`, som kun er til os. */
function publicOrder(record) {
  const { source, ...rest } = record;
  return rest;
}

/**
 * Et køb fra andre produkter på samme Stripe-konto. Webhooken får events for
 * hele kontoen, men vores egne produkter sælges kun via Payment Links. En
 * session uden Payment Link, der sender køberen til et andet domæne, leveres
 * derfor af det andet produkt. Er noget uklart, er svaret nej, så der alarmeres.
 */
function isForeignSession(session) {
  if (session.payment_link) return false;
  let host;
  try { host = new URL(session.success_url).hostname; } catch { return false; }
  return !!host && host !== 'mahope.tools' && !host.endsWith('.mahope.tools');
}

/**
 * Hele tjekket må tage så længe. Cloudflare stopper arbejde i baggrunden efter
 * 30 sekunder, og mailen skal også nå af sted: tre forsøg à højst 4 sekunder
 * med et sekund imellem.
 */
const DOUBLE_CHECK_MS = 12000;
const DOUBLE_ALERT_TRIES = 3;

/**
 * Køberens andre abonnementer på samme produkt, der stadig fornyes. Payment
 * Links er faste adresser uden login, så den samme køber kan betale det samme
 * link to gange eller købe lifetime oven i et årsabonnement, der bliver ved med
 * at blive trukket. Licenserne findes på mailens hash (`lic-email:`), og Stripe
 * afgør, om abonnementet løber.
 *
 * En licens uden udløb (lifetime eller et engangsprodukt) er også et fund: så er
 * det nye køb måske overflødigt. En refunderet licens er ikke aktiv og tæller ikke.
 *
 * Skriver løbende i `out`, så beskeden kan sendes med det, der er fundet, når
 * tiden er gået: `unknown` er abonnementer uden svar endnu, og `complete` er
 * kun sand, når alle køb er set igennem.
 */
async function findOtherRenewing(env, { emailHash, sessionId, productKey, subscription }, out, signal) {
  let skipped = false;
  const check = async (name) => {
    if (name.endsWith(`:${sessionId}`)) return;
    let subId;
    try {
      const key = await env.VISITS.get(name);
      const rec = key ? JSON.parse((await env.VISITS.get(`lic:${key}`)) || 'null') : null;
      if (!rec || rec.product !== productKey) return;
      if (rec.status === 'active' && !rec.stripe_subscription && !rec.expires_at) out.forever.add(rec.stripe_session);
      subId = rec.stripe_subscription;
    } catch { skipped = true; return; }
    if (!subId || subId === subscription) return;
    out.unknown.add(subId);
    try {
      const sub = await stripeGet(env, `subscriptions/${encodeURIComponent(subId)}`, signal);
      if (['active', 'trialing', 'past_due'].includes(sub.status) && !sub.cancel_at_period_end && !sub.cancel_at) out.found.add(subId);
    } catch (e) {
      if (!e || e.status !== 404) return; // bliver stående som ukendt
    }
    out.unknown.delete(subId);
  };
  let cursor;
  do {
    const page = await env.VISITS.list({ prefix: `lic-email:${emailHash}:`, limit: 100, ...(cursor ? { cursor } : {}) });
    // Fem ad gangen: hurtigere end ét, og under Cloudflares grænse for samtidige kald.
    for (let i = 0; i < page.keys.length; i += 5) {
      if (signal.aborted) return;
      await Promise.all(page.keys.slice(i, i + 5).map(k => check(k.name)));
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor && !signal.aborted);
  out.complete = !skipped && !cursor;
}

/**
 * Giver Mads besked om et muligt dobbeltkøb. Kaster aldrig: det må ikke koste
 * køberen leveringen. Sand, når der intet var at melde, eller mailen er sendt.
 */
async function alertDoubleSubscription(env, order) {
  const { sessionId, productKey, subscription } = order;
  const out = { found: new Set(), forever: new Set(), unknown: new Set(), complete: false };
  const abort = new AbortController();
  let timer;
  try {
    const timeUp = new Promise(resolve => { timer = setTimeout(() => { resolve(); abort.abort(); }, DOUBLE_CHECK_MS); });
    const search = findOtherRenewing(env, order, out, abort.signal)
      .catch(e => console.error('dobbeltkøb-tjek fejlede', e && e.message));
    await Promise.race([search, timeUp]);
    if (!out.found.size && !out.forever.size && !out.unknown.size && out.complete) return true;
    const text = `Checkout-session ${sessionId} (${productKey}) er betalt og leveret. `
      + (out.found.size ? `Samme køber har abonnementer, der stadig fornyes: ${[...out.found].join(', ')}. ` : '')
      + (out.forever.size ? `Samme køber har allerede en licens uden udløb: ${[...out.forever].join(', ')}. ` : '')
      + (out.unknown.size ? `Kunne ikke slås op hos Stripe: ${[...out.unknown].join(', ')}. ` : '')
      + (out.complete ? '' : 'Tjekket blev ikke færdigt, så køberen kan have flere licenser. ')
      + 'Nyt køb: ' + (subscription || 'engangskøb') + '. '
      + (STRIPE_PRODUCTS[productKey].perSite ? 'Produktet sælges pr. website, så to kan være rigtigt. ' : '')
      + (STRIPE_PRODUCTS[productKey].subscription ? '' : `Én licens dækker ${STRIPE_PRODUCTS[productKey].maxDevices} maskiner, så to kan være rigtigt til flere maskiner. `)
      + 'Intet er opsagt eller refunderet.';
    for (let i = 1; i <= DOUBLE_ALERT_TRIES; i++) {
      // Tak-side, webhook og et genforsøg kan nå hertil for samme køb: samme session = samme mail.
      if (await alertMads(env, 'Muligt dobbeltkøb', text, `dobbelt-${sessionId}`)) return true;
      if (i < DOUBLE_ALERT_TRIES) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    // Mailen kom ikke af sted: gem ordren, så næste levering af samme køb prøver igen.
    await env.VISITS.put(`dobbelt-mangler:${sessionId}`, JSON.stringify(order), { expirationTtl: 30 * 86400 });
  } catch (e) {
    console.error('dobbeltkøb-tjek fejlede', e && e.message);
  } finally {
    clearTimeout(timer);
  }
  return false;
}

/** Prøver igen, hvis beskeden om et tidligere leveret køb ikke kom af sted. Kaster aldrig. */
async function retryDoubleAlert(env, sessionId) {
  try {
    const missingKey = `dobbelt-mangler:${sessionId}`;
    const order = await env.VISITS.get(missingKey);
    if (order && await alertDoubleSubscription(env, JSON.parse(order))) await env.VISITS.delete(missingKey);
  } catch (e) {
    console.error('dobbeltkøb-tjek fejlede', e && e.message);
  }
}

async function fulfillStripeSession(env, sessionId, params, ctx) {
  const ledgerKey = `ful:${sessionId}`;
  const pendingKey = `fulpending:${sessionId}`;
  const cachedRaw = await env.VISITS.get(ledgerKey);
  if (cachedRaw) {
    const cached = JSON.parse(cachedRaw);
    if (cached.ok && cached.emailed === false && cached.kind !== 'donation') {
      // Mailen fejlede sidst: hent mailadressen igen og prøv at sende.
      try {
        const s = await stripeGet(env, `checkout/sessions/${encodeURIComponent(sessionId)}`);
        const email = String((s.customer_details && s.customer_details.email) || '').trim().toLowerCase();
        if (email && await sendSaleEmail(env, email, cached, sessionId, s.locale)) {
          cached.emailed = true;
          await env.VISITS.put(ledgerKey, JSON.stringify(cached));
        }
      } catch {}
    }
    if (cached.ok) {
      // Webhooken kom først og kendte ikke utm_*: læg dem til én gang. Målingen
      // må aldrig koste køberen sin levering.
      const late = orderSource(null, params);
      if (Object.keys(late).length && !ORDER_UTM.some(n => cached.source && cached.source[n])) {
        cached.source = { ...cached.source, ...late };
        try { await env.VISITS.put(ledgerKey, JSON.stringify(cached)); } catch {}
      }
      await clearFulfillmentPending(env, pendingKey);
      if (cached.kind === 'license' && ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(retryDoubleAlert(env, sessionId));
      // KV er den eneste sandhed om hvad der kan hentes, og ledgeren er
      // permanent. Uden genberegningen ville en kunde, der betalte mens
      // filerne manglede, se "ikke tilgængelig" selv efter at de er lagt ind.
      return publicOrder(cached.kind === 'download' ? await withPaidFiles(env, cached, await sessionDerivedId(env, 'dl', sessionId)) : cached);
    }
  }

  const s = await stripeGet(env, `checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=line_items.data.price`);
  if (s.status !== 'complete' || !['paid', 'no_payment_required'].includes(s.payment_status)) {
    return { ok: false, pending: true, error: 'Payment not completed yet.' };
  }
  const pendingRecord = { session_id: sessionId, state: 'processing', started_at: new Date().toISOString() };
  await setFulfillmentPending(env, pendingKey, pendingRecord);
  const item = (s.line_items && s.line_items.data && s.line_items.data[0]) || {};
  const lookupBase = String((item.price && item.price.lookup_key) || '').replace(/-v\d+$/, '');
  // `-lifetime` gælder kun produkter med en lifetime-udgave, og kun et
  // engangskøb. En lifetime-pris på et abonnement er en fejlkonfiguration: den
  // skal stoppe og alarmere, ikke levere en licens uden udløb.
  const lifetime = LIFETIME_SUFFIX.test(lookupBase);
  const productKey = lookupBase.replace(LIFETIME_SUFFIX, '');
  const product = (!lifetime || (STRIPE_PRODUCTS[productKey] && STRIPE_PRODUCTS[productKey].lifetime === true && !s.subscription))
    ? STRIPE_PRODUCTS[productKey] : undefined;
  if (!product) {
    if (isForeignSession(s)) {
      await clearFulfillmentPending(env, pendingKey);
      return { ok: false, foreign: true, error: 'Order not found.' };
    }
    // Betalt, men vi ved ikke hvad der skal leveres — må aldrig ske i stilhed.
    // Er beskeden ikke sendt, svarer webhooken 500, så Stripe prøver igen, og
    // markøren bliver stående, så købet kan ses. Nøglen er fast pr. køb, og
    // `ukendt:` udløber ikke, så et gammelt tak-link ikke giver en mail mere.
    const toldKey = `ukendt:${sessionId}`;
    let told = false;
    try { told = !!(await env.VISITS.get(toldKey)); } catch {}
    const sent = told || await alertMads(env, 'Betaling uden kendt produkt',
      `Checkout-session ${sessionId} er betalt, men prisen har lookup_key "${(item.price && item.price.lookup_key) || '(ingen)'}", som workeren ikke kender. Køberen har IKKE fået noget leveret.`,
      `ukendt-${sessionId}`);
    if (!sent) return { ok: false, unreported: true, error: `Your payment is registered, but we could not deliver this order automatically. Please contact ${SUPPORT_FALLBACK}.` };
    if (!told) {
      try { await env.VISITS.put(toldKey, new Date().toISOString()); } catch {}
    }
    await clearFulfillmentPending(env, pendingKey);
    return { ok: false, error: 'Unknown product. Mads has been notified and will deliver manually.' };
  }
  const qty = Math.max(1, parseInt(item.quantity || 1, 10));
  const email = String((s.customer_details && s.customer_details.email) || '').trim().toLowerCase();
  const now = new Date();
  const result = { ok: true, product: productKey, product_name: product.name, kind: product.kind };
  await setFulfillmentPending(env, pendingKey, { ...pendingRecord, product: productKey, product_name: product.name, kind: product.kind });
  const pi = stripeId(s.payment_intent) || null;
  const invoice = stripeId(s.invoice) || null;
  let emailHash = null;

  if (product.kind === 'donation') {
    // Intet at levere — Stripe viser selv takkebeskeden.
  } else if (product.kind === 'license') {
    let expiresAt = null;
    if (s.subscription && !lifetime) {
      const sub = await stripeGet(env, `subscriptions/${encodeURIComponent(s.subscription)}`);
      const end = sub.current_period_end || (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end);
      if (end) expiresAt = new Date((end + SUBSCRIPTION_GRACE_DAYS * 86400) * 1000).toISOString();
    }
    const key = await sessionDerivedId(env, 'lic', sessionId);
    if (!(await env.VISITS.get(`lic:${key}`))) {
      await env.VISITS.put(`lic:${key}`, JSON.stringify({
        status: 'active', plan: productKey, product: productKey,
        max_devices: product.maxDevices * qty, created_at: now.toISOString(), expires_at: expiresAt,
        ...(lifetime ? { lifetime: true } : {}),
        devices: [], stripe_session: sessionId, stripe_subscription: s.subscription || null, stripe_invoice: invoice, stripe_payment_intent: pi,
      }));
    }
    if (s.subscription) await env.VISITS.put(`lic-sub:${s.subscription}`, key);
    if (invoice) await env.VISITS.put(`lic-invoice:${invoice}`, key);
    if (pi) await env.VISITS.put(`lic-pi:${pi}`, key);
    if (email) {
      const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('lemail:' + email));
      emailHash = hex(new Uint8Array(d));
      await env.VISITS.put(`lic-email:${emailHash}:${sessionId}`, key);
    }
    Object.assign(result, { license_key: key, expires_at: expiresAt, max_devices: product.maxDevices * qty, activate_url: product.home });
    if (lifetime) {
      result.lifetime = true;
      result.product_name = `${product.name} Lifetime`;
    }
    // /thanks' knap "How to activate" er et link, ikke en instruktion. Samme
    // `activateHint` som kvitteringsmailen bruger, så køberen læser det samme
    // begge steder. Feltet sættes kun når produktet faktisk har en målt
    // aktivering, så et download eller et produkt uden sted ikke kan få en
    // instruktion der er opfundet på købssiden.
    if (product.activateHint) result.activate_hint = product.activateHint;
    if (product.subscription && !lifetime) {
      // Årsabonnenter skal selv kunne opsige, hente fakturaer og rette momsnummer.
      result.subscription = true;
      result.billing_portal = BILLING_PORTAL_URL;
    }
  } else {
    const token = await sessionDerivedId(env, 'dl', sessionId);
    const expires = new Date(now.getTime() + DOWNLOAD_TTL_DAYS * 86400000).toISOString();
    if (!(await env.VISITS.get(`dl:${token}`))) {
      await env.VISITS.put(`dl:${token}`, JSON.stringify({ product: productKey, files: product.files, expires_at: expires, session: sessionId, payment_intent: pi }),
        { expirationTtl: DOWNLOAD_TTL_DAYS * 86400 });
    }
    if (pi) await env.VISITS.put(`dl-pi:${pi}`, token, { expirationTtl: DOWNLOAD_TTL_DAYS * 86400 });
    result.downloads_expire_at = expires;
    // Før mailen skrives: en fil der ikke ligger i KV må ikke få en adresse.
    Object.assign(result, await withPaidFiles(env, result, token));
  }
  result.emailed = product.kind === 'donation' ? true : (email ? await sendSaleEmail(env, email, result, sessionId, s.locale) : false);
  const source = orderSource(s, params);
  await env.VISITS.put(ledgerKey, JSON.stringify(Object.keys(source).length ? { ...result, source } : result));
  // Hertil når hvert køb, også når et tidligere forsøg stoppede efter licensen:
  // ledgeren ovenfor afgør det, ikke om licensen er ny. Der ventes aldrig på
  // tjekket, så det kan hverken stoppe eller forsinke leveringen.
  if (emailHash) {
    const alert = alertDoubleSubscription(env, { emailHash, sessionId, productKey, subscription: stripeId(s.subscription) || null });
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(alert);
  }
  await clearFulfillmentPending(env, pendingKey);
  return result;
}

// En donation er ikke et køb. Målt 27/9: `kind: 'donation'` faldt igennem til
// `else`-grenen under, så kvitteringen skrev "Thanks for buying Support for
// Mahope open source" om penge der blev *givet*, og mailens emne "Your Support
// for Mahope open source" læses som en fakturalinje. Donatorens eneste
// bekræftelse sagde altså, at han havde købt noget. Hilsenen er derfor
// afledt af `kind` — ikke skrevet som en standard-sætning.
// `fmt` er til HTML-varianten, hvor navnet stadig skal være fedt — det gjorde
// den gamle skrivning ved at skrive navnet i `<strong>` direkte.
function thanksLine(r, fmt, lang) {
  const name = fmt ? fmt(r.product_name) : r.product_name;
  if (lang === 'da') return r.kind === 'donation' ? `Tak for din støtte til ${name}` : `Tak for dit køb af ${name}!`;
  return r.kind === 'donation'
    ? `Thank you for supporting ${name}`
    : `Thanks for buying ${name}!`;
}

/* ---- Leveringsmailens layout, fælles for alle produkter ----
 * Farver og skrifttyper er hentet fra hvert produkts eget site (`light`/`dark`
 * er sitets tokens i de to temaer). Logoet er sitets `icon-192.png`, vist i 40 px,
 * så det er skarpt på 2x og 3x. Klassisk Outlook og Gmail læser kun de inline
 * styles; `<style>`-blokken lægger dark mode oveni, hvor klienten kan det.
 * Se alle varianter: `node tools/render_mail_preview.mjs` -> `docs/mail-preview/`.
 */
const SANS = "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MAIL_BRANDS = {
  cleancopy: {
    name: 'Clean Copy', url: 'https://cleancopy.tools', display: "Newsreader,'Iowan Old Style','Palatino Linotype',Georgia,serif", body: SANS,
    light: { bg: '#f9f8f4', card: '#fffefb', box: '#f1efe8', line: '#dcd9cf', ink: '#1b1d1f', muted: '#5a5f64', accent: '#0f7b6c', on: '#ffffff' },
    dark: { bg: '#15171a', card: '#1c1f22', box: '#24282c', line: '#34393e', ink: '#e6e7e5', muted: '#a2a8ad', accent: '#4fc4b0', on: '#101214' },
  },
  deskuptime: {
    name: 'DeskUptime', url: 'https://deskuptime.com', display: "'IBM Plex Sans',-apple-system,'Segoe UI',Roboto,Arial,sans-serif", body: "'IBM Plex Sans',-apple-system,'Segoe UI',Roboto,Arial,sans-serif",
    light: { bg: '#f4f6fa', card: '#ffffff', box: '#e9edf5', line: '#d3d9e5', ink: '#1b1d1f', muted: '#5a5f64', accent: '#2456d6', on: '#ffffff' },
    dark: { bg: '#10141c', card: '#171c26', box: '#1f2633', line: '#2e3747', ink: '#e6e7e5', muted: '#a2a8ad', accent: '#7ea3ff', on: '#101214' },
  },
  transmute: {
    name: 'Transmute', url: 'https://transmute.run', display: SANS, body: SANS,
    light: { bg: '#f5f6f4', card: '#ffffff', box: '#eef0ee', line: '#dbe0e2', ink: '#171a1e', muted: '#4a525a', accent: '#0f7b6c', on: '#ffffff' },
    dark: { bg: '#111416', card: '#191d20', box: '#1f2428', line: '#2a2f33', ink: '#e8eaea', muted: '#a3abb1', accent: '#3fcdb2', on: '#0f1a17' },
  },
  eucomply: {
    name: 'EUComply', url: 'https://eucomplypro.com', display: SANS, body: SANS,
    light: { bg: '#f6f7f4', card: '#ffffff', box: '#e1eee7', line: '#d3d8d2', ink: '#15201b', muted: '#5a655f', accent: '#0b6e4f', on: '#ffffff' },
    dark: { bg: '#121614', card: '#181d1a', box: '#1b2e26', line: '#2c332f', ink: '#e6eae6', muted: '#a3aca6', accent: '#5fc59c', on: '#0f1a15' },
  },
  // Page Profile, skabeloner og e-bøger sælges på mahope.tools.
  mahope: {
    name: 'Mahoje tools', url: 'https://mahope.tools', display: SANS, body: SANS,
    light: { bg: '#f7f7f5', card: '#ffffff', box: '#efeff0', line: '#d9d9d4', ink: '#1b1d1f', muted: '#5a5f64', accent: '#4a3fc4', on: '#ffffff' },
    dark: { bg: '#131517', card: '#1b1e21', box: '#23272b', line: '#32373c', ink: '#e6e7e5', muted: '#a2a8ad', accent: '#9b93f0', on: '#101214' },
  },
};
const MAIL_BRAND_OF = {
  'clean-copy-pro': 'cleancopy', 'deskuptime-pro': 'deskuptime', 'transmute-desktop': 'transmute', 'eucomply-pro': 'eucomply',
};
const TERMS_URL = { en: 'https://mahope.tools/terms/', da: 'https://mahope.tools/da/terms/' };

const MAIL_TEXT = {
  en: {
    subject: n => `Your ${n}`,
    preKey: n => `Your ${n} license key, and how to activate it.`, preFiles: n => `Your ${n} files are ready to download.`,
    keyLabel: 'Your license key', activate: 'Activate Pro', activateText: 'Activate it here', where: 'Where to paste the key',
    uses: (n, site) => `Works on up to ${n} ${site ? 'website' : 'device'}${n === 1 ? '' : 's'}`, lifetime: '. Lifetime license: one payment, no renewal and no expiry',
    renews: ' and renews with your subscription', portal: 'Manage your subscription, invoices and VAT ID', portalLink: 'Open the customer portal',
    files: `Your downloads (valid for ${DOWNLOAD_TTL_DAYS} days)`, getFiles: 'Get your files',
    missing: 'Not available for download right now', missingTail: 'Your payment went through. Reply to this email and we will sort it out.',
    keep: 'Keep this email.', help: 'Questions? Just reply.', refund: 'Not what you expected? You can get a full refund within 14 days.', refundLink: 'Refund policy',
    seller: 'Sold by Mahope (Mahoje), CVR 39413892, Denmark', support: 'Support', terms: 'Terms', why: n => `You get this email because you bought ${n}.`,
  },
  da: {
    subject: n => `Dit køb: ${n}`,
    preKey: n => `Din licensnøgle til ${n}, og hvordan du aktiverer den.`, preFiles: n => `Dine filer fra ${n} er klar til at hente.`,
    keyLabel: 'Din licensnøgle', activate: 'Aktivér Pro', activateText: 'Aktivér den her', where: 'Her sætter du nøglen ind',
    uses: (n, site) => `Virker på op til ${n} ${site ? 'website' : 'enhed'}${n === 1 ? '' : site ? 's' : 'er'}`, lifetime: '. Livstidslicens: én betaling, ingen fornyelse og intet udløb',
    renews: ' og fornyes sammen med dit abonnement', portal: 'Administrer abonnement, fakturaer og momsnummer', portalLink: 'Åbn kundeportalen',
    files: `Dine filer (kan hentes i ${DOWNLOAD_TTL_DAYS} dage)`, getFiles: 'Hent dine filer',
    missing: 'Kan ikke hentes lige nu', missingTail: 'Din betaling er gået igennem. Svar på denne mail, så løser vi det.',
    keep: 'Gem denne mail.', help: 'Spørgsmål? Svar på mailen.', refund: 'Ikke som forventet? Du kan få alle pengene tilbage inden for 14 dage.', refundLink: 'Læs om refundering',
    seller: 'Sælges af Mahope (Mahoje), CVR 39413892, Danmark', support: 'Support', terms: 'Vilkår', why: n => `Du får denne mail, fordi du har købt ${n}.`,
  },
};

const mailEsc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Hele HTML-dokumentet omkring `rows` (færdige, escapede tabelrækker). */
function mailLayout({ brand, lang, subject, preheader, heading, rows, footer }) {
  const { light: l, dark: d } = brand;
  const dark = p => `${p}.m-bg{background-color:${d.bg}!important}${p}.m-card{background-color:${d.card}!important;border-color:${d.line}!important}`
    + `${p}.m-box{background-color:${d.box}!important;border-color:${d.line}!important}${p}.m-line{border-color:${d.line}!important}`
    + `${p}.m-ink{color:${d.ink}!important}${p}.m-muted{color:${d.muted}!important}${p}.m-link{color:${d.accent}!important}`
    + `${p}.m-btn{background-color:${d.accent}!important}${p}.m-btn a{color:${d.on}!important}`;
  return `<!DOCTYPE html>
<html lang="${lang}" dir="ltr" xmlns="http://www.w3.org/1999/xhtml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no,date=no,address=no,email=no,url=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${mailEsc(subject)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><style>*{font-family:Arial,sans-serif!important}</style><![endif]-->
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
@media (max-width:620px){.m-px{padding-left:20px!important;padding-right:20px!important}.m-h1{font-size:24px!important;line-height:30px!important}.m-key{font-size:14px!important;line-height:22px!important}}
@media (prefers-color-scheme:dark){${dark('')}}
${dark('[data-ogsc] ')}
</style>
</head>
<body class="m-bg" bgcolor="${l.bg}" style="margin:0;padding:0;background-color:${l.bg}">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all" aria-hidden="true">${mailEsc(preheader)}</div>
<div role="article" aria-roledescription="email" aria-label="${mailEsc(subject)}" lang="${lang}" dir="ltr">
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" bgcolor="${l.bg}" class="m-bg" style="background-color:${l.bg}"><tr><td align="center" style="padding:32px 12px">
<!--[if mso]><table role="presentation" width="600" border="0" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
<div style="max-width:600px;margin:0 auto;text-align:left;font-family:${brand.body}">
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0"><tr><td style="padding:0 4px 20px">
<table role="presentation" border="0" cellpadding="0" cellspacing="0"><tr>
<td width="40" style="padding-right:12px"><a href="${brand.url}"><img src="${brand.url}/icon-192.png" width="40" height="40" alt="" style="display:block;border:0;border-radius:8px;width:40px;height:40px"></a></td>
<td class="m-ink" style="font-family:${brand.display};font-size:20px;line-height:24px;font-weight:600;color:${l.ink}">${mailEsc(brand.name)}</td>
</tr></table></td></tr></table>
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" bgcolor="${l.card}" class="m-card" style="background-color:${l.card};border:1px solid ${l.line};border-radius:10px;border-collapse:separate">
<tr><td class="m-px" style="padding:36px 36px 8px"><h1 class="m-ink m-h1" style="margin:0;font-family:${brand.display};font-size:28px;line-height:34px;font-weight:600;color:${l.ink}">${heading}</h1></td></tr>
${rows.join('\n')}
<tr><td style="height:28px;line-height:28px;font-size:1px">&nbsp;</td></tr>
</table>
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0"><tr><td class="m-muted" style="padding:20px 4px 0;font-size:13px;line-height:20px;color:${l.muted}">${footer}</td></tr></table>
</div>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</div>
</body>
</html>`;
}

/** Emne, tekst og HTML for ét køb. Ren funktion: ingen KV, intet netværk. En donation udløser ingen mail. */
function saleMail(r, sessionId, locale) {
  const lang = /^da\b/i.test(String(locale || '')) ? 'da' : 'en';
  const t = MAIL_TEXT[lang];
  const termsUrl = TERMS_URL[lang];
  const refundUrl = `${termsUrl}#refunds`;
  const esc = mailEsc;
  const brand = MAIL_BRANDS[MAIL_BRAND_OF[r.product] || 'mahope'];
  const { light: l } = brand;
  const support = supportAddress(r.product);
  const subject = t.subject(r.product_name);
  const row = (inner, pad = '12px 36px 0') => `<tr><td class="m-px" style="padding:${pad}">${inner}</td></tr>`;
  const p = (inner, muted) => `<p class="${muted ? 'm-muted' : 'm-ink'}" style="margin:0;font-size:16px;line-height:25px;color:${muted ? l.muted : l.ink}">${inner}</p>`;
  const link = (href, label) => `<a href="${esc(href)}" class="m-link" style="color:${l.accent};text-decoration:underline">${esc(label)}</a>`;
  const label = s => `<p class="m-muted" style="margin:0 0 8px;font-size:14px;line-height:20px;font-weight:600;color:${l.muted}">${esc(s)}</p>`;
  const button = (href, text) => `<table role="presentation" border="0" cellpadding="0" cellspacing="0"><tr><td class="m-btn" align="center" bgcolor="${l.accent}" style="border-radius:6px;background-color:${l.accent}">`
    + `<a href="${esc(href)}" style="display:block;padding:14px 26px;font-size:16px;line-height:20px;font-weight:600;color:${l.on};text-decoration:none">${esc(text)}</a></td></tr></table>`;
  const rows = [];
  const text = [thanksLine(r, null, lang)];
  if (r.kind === 'license') {
    const known = STRIPE_PRODUCTS[r.product] || {};
    // Et link med navnet "Activate" er ikke en instruktion, så produkter med et
    // målt sted til nøglen siger hvor det er.
    const activateUrl = (lang === 'da' && known.homeDa) || r.activate_url;
    const hint = (lang === 'da' && known.activateHintDa) || known.activateHint || '';
    // Én sætning, to varianter: tekst og HTML afledes af samme linje, så de ikke
    // kan sige noget forskelligt om samme køb.
    const uses = t.uses(r.max_devices, known.perSite) + (r.lifetime ? t.lifetime : r.expires_at ? t.renews : '') + '.';
    rows.push(row(label(t.keyLabel)
      + `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0"><tr><td class="m-box m-ink m-key" bgcolor="${l.box}" style="padding:16px 18px;background-color:${l.box};border:1px solid ${l.line};border-radius:6px;font-family:'SF Mono',Menlo,Consolas,'Courier New',monospace;font-size:17px;line-height:24px;color:${l.ink};word-break:break-all">${esc(r.license_key)}</td></tr></table>`, '20px 36px 0'));
    rows.push(row(button(activateUrl, t.activate), '20px 36px 0'));
    if (hint) rows.push(row(p(`<strong>${esc(t.where)}:</strong> ${esc(hint)}`), '20px 36px 0'));
    rows.push(row(p(esc(uses), true), hint ? '12px 36px 0' : '20px 36px 0'));
    text.push(`${t.keyLabel}:\n${r.license_key}`, `${t.activateText}: ${activateUrl}`);
    if (hint) text.push(`${t.where}: ${hint}`);
    text.push(uses);
    if (r.subscription) {
      const portal = r.billing_portal || BILLING_PORTAL_URL;
      rows.push(row(p(`${esc(t.portal)}: ${link(portal, t.portalLink)}`, true)));
      text.push(`${t.portal}:\n${portal}`);
    }
  } else {
    const files = r.downloads || [];
    // En fil der mangler i KV nævnes ved navn uden adresse, så kvitteringen er sand.
    const missing = (r.downloads_missing || []).join(', ');
    if (files.length) {
      const all = `https://mahope.tools/thanks?session_id=${encodeURIComponent(sessionId)}`;
      rows.push(row(button(all, t.getFiles), '20px 36px 0'));
      rows.push(row(label(t.files) + `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">`
        + files.map(f => `<tr><td class="m-line" style="padding:10px 0;border-top:1px solid ${l.line};font-size:15px;line-height:22px;word-break:break-word">${link(f.url, f.file)}</td></tr>`).join('') + '</table>', '24px 36px 0'));
      text.push(`${t.getFiles}: ${all}`, `${t.files}:\n${files.map(f => `${f.file}: ${f.url}`).join('\n')}`);
    }
    if (missing) {
      rows.push(row(p(`<strong>${esc(t.missing)}:</strong> ${esc(missing)}. ${esc(t.missingTail)}`), '20px 36px 0'));
      text.push(`${t.missing}: ${missing}. ${t.missingTail}`);
    }
  }
  rows.push(row(`<div class="m-line" style="border-top:1px solid ${l.line};padding-top:18px">${p(`${esc(t.keep)} ${esc(t.help)}<br>${esc(t.refund)} ${link(refundUrl, t.refundLink)}`, true)}</div>`, '24px 36px 0'));
  text.push(`${t.keep} ${t.help}`, `${t.refund} ${refundUrl}`);
  const why = t.why(r.product_name);
  const footer = `${esc(t.seller)}<br>${t.support}: ${link(`mailto:${support}`, support)} &nbsp; ${link(termsUrl, t.terms)}<br>${esc(why)}`;
  text.push(`--\n${t.seller}\n${t.support}: ${support}\n${t.terms}: ${termsUrl}\n${why}`);
  const preheader = r.kind === 'license' ? t.preKey(r.product_name) : t.preFiles(r.product_name);
  return {
    subject, text: text.join('\n\n'),
    html: mailLayout({ brand, lang, subject, preheader, heading: thanksLine(r, n => `<strong>${esc(n)}</strong>`, lang), rows, footer }),
  };
}

async function sendSaleEmail(env, to, r, sessionId, locale) {
  if (!env.RESEND_API_KEY) return false;
  const { subject, text, html } = saleMail(r, sessionId, locale);
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json',
        // Samme session = samme mail, også hvis tak-side og webhook sender samtidigt.
        'Idempotency-Key': `sale-${sessionId}` },
      body: JSON.stringify({ from: SALES_FROM, to: [to], reply_to: supportAddress(r.product), subject, text, html,
        tags: [{ name: 'source', value: 'stripe-sale' }] }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/** GET /api/stripe/fulfillment?session_id=cs_… — bruges af tak-siden. */
async function handleStripeFulfillment(request, url, env, ctx) {
  const sid = url.searchParams.get('session_id') || '';
  if (!/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sid)) return privateJsonResp({ ok: false, error: 'Invalid session.' }, 400);
  if (!env.VISITS || !env.STRIPE_SECRET_KEY) return privateJsonResp({ ok: false, error: 'Service temporarily unavailable.' }, 503);
  try {
    // Pr. IP (ikke IP+UA), så man ikke kan omgå grænsen ved at skifte User-Agent.
    const rlKey = `rl:ful:${await ipHash(request)}:${Math.floor(Date.now() / 3600000)}`;
    const hits = parseInt((await env.VISITS.get(rlKey)) || '0', 10);
    if (hits >= 30) return privateJsonResp({ ok: false, error: 'Too many attempts. Try again later.' }, 429);
    await env.VISITS.put(rlKey, String(hits + 1), { expirationTtl: 7200 });
  } catch {}
  try {
    const r = await fulfillStripeSession(env, sid, url.searchParams, ctx);
    return privateJsonResp(r, r.ok ? 200 : (r.pending ? 202 : 404));
  } catch (e) {
    // Cloudflare erstatter 502-svar med sin egen fejlside, så brug 404/503.
    if (e && e.status === 404) return privateJsonResp({ ok: false, error: 'Order not found.' }, 404);
    return privateJsonResp({ ok: false, error: 'Could not look up the payment. Refresh in a minute.' }, 503);
  }
}

/** Tilbagekald licens/download ved fuld refundering eller chargeback. */
async function revokeForCharge(env, charge) {
  const paymentIntent = stripeId(charge.payment_intent);
  const invoice = stripeId(charge.invoice);
  let key = paymentIntent ? await env.VISITS.get(`lic-pi:${paymentIntent}`) : null;
  if (!key && invoice) {
    key = await env.VISITS.get(`lic-invoice:${invoice}`);
    if (!key) {
      const inv = await stripeGet(env, `invoices/${encodeURIComponent(invoice)}`);
      const subId = inv.subscription || (inv.parent && inv.parent.subscription_details && inv.parent.subscription_details.subscription);
      if (subId) key = await env.VISITS.get(`lic-sub:${subId}`);
    }
  }
  if (key) {
    const rec = JSON.parse((await env.VISITS.get(`lic:${key}`)) || 'null');
    if (rec && rec.status !== 'revoked') {
      rec.status = 'revoked';
      rec.revoked_at = new Date().toISOString();
      await env.VISITS.put(`lic:${key}`, JSON.stringify(rec));
    }
  }
  const token = paymentIntent ? await env.VISITS.get(`dl-pi:${paymentIntent}`) : null;
  if (token) await env.VISITS.delete(`dl:${token}`);
  return !!(key || token);
}

/** POST /api/stripe-webhook — levering, forlængelse, refundering. */
async function handleStripeWebhook(request, env, ctx) {
  if (request.method !== 'POST') return jsonResp({ ok: false, error: 'POST only' }, 405);
  if (!env.STRIPE_WEBHOOK_SECRET || !env.VISITS) return jsonResp({ ok: false, error: 'Webhook not configured.' }, 503);
  const raw = await request.text();
  if (!(await verifyStripeSignature(request.headers.get('stripe-signature'), raw, env.STRIPE_WEBHOOK_SECRET))) {
    return jsonResp({ ok: false, error: 'Invalid signature.' }, 400);
  }
  let evt;
  try { evt = JSON.parse(raw); } catch { return jsonResp({ ok: false, error: 'Bad JSON.' }, 400); }
  const obj = (evt.data && evt.data.object) || {};
  try {
    if (evt.type === 'checkout.session.completed' || evt.type === 'checkout.session.async_payment_succeeded') {
      if (obj.payment_status && !['paid', 'no_payment_required'].includes(obj.payment_status)) {
        return jsonResp({ ok: true, pending: true }); // async-betaling: leveres ved async_payment_succeeded
      }
      const r = await fulfillStripeSession(env, obj.id, undefined, ctx);
      // Mail fejlede: 500 får Stripe til at prøve igen senere (leveringen er idempotent).
      if (r.ok && r.emailed === false) return jsonResp({ ok: false, error: 'Email not sent yet.' }, 500);
      if (r.unreported) return jsonResp({ ok: false, error: 'Unknown product, and the alert is not sent yet.' }, 500);
      if (r.foreign) return jsonResp({ ok: true, ignored: 'foreign_session' });
      return jsonResp({ ok: true, fulfilled: !!r.ok });
    }
    if (evt.type === 'invoice.paid') {
      // Stripe API ≥ 2025-03-31 flytter abonnementet til parent.subscription_details.
      const subId = obj.subscription || (obj.parent && obj.parent.subscription_details && obj.parent.subscription_details.subscription);
      const invoiceId = stripeId(obj.id);
      let key = subId ? await env.VISITS.get(`lic-sub:${subId}`) : null;
      if (!key && invoiceId) key = await env.VISITS.get(`lic-invoice:${invoiceId}`);
      if (key) {
        if (invoiceId) await env.VISITS.put(`lic-invoice:${invoiceId}`, key);
        for (const paymentIntent of await invoicePaymentIntentsFromStripe(env, obj)) {
          await env.VISITS.put(`lic-pi:${paymentIntent}`, key);
        }
      }
      const ends = ((obj.lines && obj.lines.data) || []).map(l => l.period && l.period.end).filter(Boolean);
      if (key && ends.length) {
        const rec = JSON.parse((await env.VISITS.get(`lic:${key}`)) || '{}');
        const exp = new Date((Math.max(...ends) + SUBSCRIPTION_GRACE_DAYS * 86400) * 1000).toISOString();
        // Kun en faktura fra licensens eget abonnement må sætte en udløbsdato.
        // Engangslinks har `invoice_creation` slået til, så `invoice.paid`
        // kommer også for engangskøb (DeskUptime, Transmute, lifetime) og
        // finder licensen via `lic-invoice:`. Uden betingelsen fik en
        // engangslicens "fakturaperiodens slut + 7 dage" og udløb efter en uge.
        const ownSubscription = !!subId && rec.stripe_subscription === subId && rec.lifetime !== true;
        if (ownSubscription && rec.status !== 'revoked' && (!rec.expires_at || rec.expires_at < exp)) {
          rec.expires_at = exp;
          await env.VISITS.put(`lic:${key}`, JSON.stringify(rec));
        }
      }
      return jsonResp({ ok: true, renewed: !!key });
    }
    if (evt.type === 'charge.refunded') {
      if (!obj.refunded) return jsonResp({ ok: true, partial_refund: true }); // delvis refundering: behold adgang
      return jsonResp({ ok: true, revoked: await revokeForCharge(env, obj) });
    }
    if (evt.type === 'charge.dispute.created') {
      const charge = obj.charge ? await stripeGet(env, `charges/${encodeURIComponent(obj.charge)}`) : null;
      return jsonResp({ ok: true, revoked: charge ? await revokeForCharge(env, charge) : false });
    }
    return jsonResp({ ok: true, ignored: evt.type });
  } catch {
    // 500 får Stripe til at prøve igen senere.
    return jsonResp({ ok: false, error: 'Temporary error.' }, 500);
  }
}

/** GET /api/download/<token>/<fil> — kun filer, købet dækker, og kun indtil tokenet udløber. */
async function handlePaidDownload(url, env) {
  const m = url.pathname.match(/^\/api\/download\/([a-f0-9]{32})\/([^/]+)$/);
  if (!m || !env.VISITS) return new Response('Not found', { status: 404 });
  let file;
  try { file = decodeURIComponent(m[2]); } catch { return new Response('Not found', { status: 404 }); }
  const rec = JSON.parse((await env.VISITS.get(`dl:${m[1]}`)) || 'null');
  if (!rec || !rec.files.includes(file) || rec.expires_at < new Date().toISOString()) {
    return new Response('This download link is invalid or has expired. Reply to your receipt email for a new one.', { status: 404 });
  }
  const data = await env.VISITS.get(`paidfile:${file}`, 'arrayBuffer');
  if (!data) return new Response('File temporarily unavailable. Reply to your receipt email.', { status: 503 });
  const type = file.endsWith('.pdf') ? 'application/pdf' : file.endsWith('.zip') ? 'application/zip' : 'text/markdown; charset=utf-8';
  return new Response(data, { headers: {
    'Content-Type': type, 'Content-Disposition': `attachment; filename="${file}"`,
    'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex',
  } });
}
