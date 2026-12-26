// Tegner leveringsmailene præcis som workeren sender dem, til docs/mail-preview/*.html.
//
//     node tools/render_mail_preview.mjs            # skriv HTML og tekst
//     node tools/render_mail_preview.mjs --check    # fejl, hvis de gemte er forældede
//     python3 tools/shoot_mail_preview.py           # skærmbilleder i lys og mørk (kræver Playwright)
//
// Hver mail går gennem den rigtige `/api/stripe/fulfillment` med falsk KV, Stripe og
// Resend, så forhåndsvisningen ikke kan vise andet, end køberen får. Licensnøglen
// og downloadtokenet skiftes ud med tydelige eksempelværdier bagefter.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'docs', 'mail-preview');
const tmp = join(tmpdir(), `worker-mail-preview-${process.pid}.mjs`);
copyFileSync(join(root, 'site', '_worker.js'), tmp);
const worker = (await import(pathToFileURL(tmp).href)).default;
rmSync(tmp);

// [filnavn, lookup_key, locale, abonnement, filer i KV]
const VARIANTS = [
  ['clean-copy-pro.en', 'clean-copy-pro-v1', 'en', true],
  ['clean-copy-pro.da', 'clean-copy-pro-v1', 'da', true],
  ['clean-copy-pro-lifetime.en', 'clean-copy-pro-lifetime-v1', 'en', false],
  ['deskuptime-pro.en', 'deskuptime-pro-v1', 'en', false],
  ['deskuptime-pro.da', 'deskuptime-pro-v1', 'da', false],
  ['transmute-desktop.en', 'transmute-desktop-v1', 'en', false],
  ['eucomply-pro.en', 'eucomply-pro-v1', 'en', true],
  ['page-profile-pro.en', 'page-profile-pro-v1', 'en', true],
  ['template-dpa.en', 'eucomply-dpa-v1', 'en', false, ['dpa-template.pdf', 'dpa-template.md']],
  ['ebook-bundle.da', 'eu-compliance-ebook-bundle-v1', 'da', false, ['compliance-bundle.pdf', 'compliance-bundle-v1.0.zip']],
  ['template-missing-files.en', 'eucomply-dpa-v1', 'en', false],
];

async function render([name, lookup, locale, subscription, files = []]) {
  const kv = new Map(files.map(f => [`paidfile:${f}`, 'x']));
  const VISITS = {
    get: async k => (kv.has(k) ? kv.get(k) : null),
    head: async k => (kv.has(k) ? { metadata: null } : null),
    put: async (k, v) => { kv.set(k, v); },
    delete: async k => { kv.delete(k); },
    list: async ({ prefix = '' } = {}) => ({ keys: [...kv.keys()].filter(k => k.startsWith(prefix)).map(k => ({ name: k })), list_complete: true }),
  };
  const id = 'cs_live_previewPREVIEWPREVIEW';
  let mail = null;
  globalThis.fetch = async (url, opts = {}) => {
    url = String(url);
    if (url.includes('/v1/checkout/sessions/')) {
      return Response.json({
        status: 'complete', payment_status: 'paid', locale, subscription: subscription ? 'sub_preview' : null,
        customer_details: { email: 'buyer@example.com' }, line_items: { data: [{ quantity: 1, price: { lookup_key: lookup } }] },
      });
    }
    if (url.includes('/v1/subscriptions/')) return Response.json({ current_period_end: 2000000000 });
    if (url === 'https://api.resend.com/emails') { mail = JSON.parse(opts.body); return Response.json({}); }
    throw new Error(`uventet fetch ${url}`);
  };
  const env = { VISITS, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', RESEND_API_KEY: 're_x' };
  const res = await worker.fetch(new Request(`https://mahope.tools/api/stripe/fulfillment?session_id=${id}`), env, {});
  const body = await res.json();
  if (!mail) throw new Error(`${name}: ingen mail sendt (${res.status} ${JSON.stringify(body)})`);
  const fixed = s => {
    if (body.license_key) s = s.replaceAll(body.license_key, '0123456789abcdef0123456789abcdef');
    return s.replace(/\/api\/download\/[0-9a-f]+\//g, '/api/download/EXAMPLE/');
  };
  return [[`${name}.html`, fixed(mail.html)], [`${name}.txt`, `Subject: ${mail.subject}\n\n${fixed(mail.text)}\n`]];
}

const rendered = [];
for (const variant of VARIANTS) rendered.push(...await render(variant));

if (process.argv.includes('--check')) {
  const read = f => { try { return readFileSync(join(out, f), 'utf8'); } catch { return null; } };
  const names = new Set(rendered.map(([f]) => f));
  const stale = rendered.filter(([f, s]) => read(f) !== s).map(([f]) => f)
    .concat(readdirSync(out).filter(f => /\.(html|txt)$/.test(f) && !names.has(f)));
  if (stale.length) {
    console.error(`FEJL: forældet i docs/mail-preview/: ${stale.join(', ')}. Kør: node tools/render_mail_preview.mjs`);
    process.exit(1);
  }
  console.log(`${rendered.length} filer i docs/mail-preview/ svarer til workeren`);
} else {
  mkdirSync(out, { recursive: true });
  for (const [f, s] of rendered) writeFileSync(join(out, f), s);
  console.log(`skrev ${rendered.length} filer til docs/mail-preview/`);
}
