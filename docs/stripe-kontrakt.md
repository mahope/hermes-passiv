# Stripe-kontrakt for alle Hermes-produkter

Kilde: missionen af 24./25. september 2026. Denne fil er den menneskelæselige
modstykke til `tools/stripe_catalog.json`; `tools/check_stripe_ctas.py` fejler,
når de to kommer ud af trit. Lemon Squeezy er lukket, og Gumroad er droppet —
begge må aldrig genoplives.

## Køb (Payment Links)

Ingen side, klient eller CI-job må have Stripe-nøgler. Sider linker direkte til
Payment Links; nøglerne ligger kun i Bitwarden og som secrets på workeren.

| Produkt | product_key | Pris | Betalingslink | Status |
|---|---|---|---|---|
| Clean Copy Pro | `clean-copy-pro` | $19/år | https://buy.stripe.com/6oU4gy76PgvgdBIdAXbMQ00 | aktiv |
| DeskUptime Pro | `deskuptime-pro` | $19 engang, 3 maskiner | https://buy.stripe.com/7sY9AS9eX3Iu418fJ5bMQ01 | aktiv |
| Transmute Desktop | `transmute-desktop` | $19 engang, 3 maskiner | https://buy.stripe.com/eVqbJ0dvdbaW55cgN9bMQ02 | aktiv |
| EUComply Pro | `eucomply-pro` | $79/år pr. website | https://buy.stripe.com/eVq00i4YH6UG69g0ObbMQ03 | aktiv |
| Page Profile Pro | `page-profile-pro` | $19/år | https://buy.stripe.com/9B6eVcgHp7YK69ggN9bMQ04 | aktiv |
| Clean Copy Pro Lifetime | `clean-copy-pro` (lifetime) | $39 engang, første 100 køb | https://buy.stripe.com/aFadR81Mv6UGgNU68vbMQ0d | aktiv |
| Page Profile Pro Lifetime | `page-profile-pro` (lifetime) | $39 engang, første 100 køb | https://buy.stripe.com/8x2cN42Qz0wifJQgN9bMQ0e | aktiv |
| EUComply Pro Lifetime | `eucomply-pro` (lifetime) | $149 engang pr. website, første 100 køb | https://buy.stripe.com/28E5kC3UDcf0btA2WjbMQ0f | aktiv |
| GDPR DPA template | `eucomply-dpa` | $59 | https://buy.stripe.com/bJe7sK8aT4My7dk7czbMQ05 | aktiv |
| NIS2 / DORA Vendor Clause Set | `eucomply-nis2-clauses` | $49 | https://buy.stripe.com/4gM4gydvd92OapwgN9bMQ06 | aktiv |
| Mutual NDA Clause Set | `eucomply-nda-clauses` | $29 | https://buy.stripe.com/aFafZg1Mv92OdBI8gDbMQ07 | aktiv |
| EAA Accessibility Statement | `eucomply-eaa-statement` | $39 | https://buy.stripe.com/3cI7sK2Qz3IugNUgN9bMQ08 | aktiv |
| Client Compliance Report Kit | `eucomply-report-kit` | $69 | https://buy.stripe.com/00wdR8bn5a6S0OWeF1bMQ09 | aktiv |
| EUComply Complete Template Bundle | `eucomply-template-bundle` | $149 | https://buy.stripe.com/eVqaEW0Iren855c68vbMQ0a | aktiv |
| EU Compliance E-book Bundle | `eu-compliance-ebook-bundle` | $29 | https://buy.stripe.com/fZu9AScr9a6SbtA68vbMQ0b | aktiv |
| Support for Mahope open source (donation, valgfrit beløb) | `support-mahope-oss` | fra 10 kr. | https://donate.stripe.com/7sYeVcbn50wieFM8gDbMQ0c | aktiv |

Stripe vælger valuta efter kundens land; priserne vises også i EUR og DKK.
Efter betaling lander køberen på `https://mahope.tools/thanks?session_id=…`,
som viser licensnøgle eller downloadlinks. Det samme sendes pr. mail fra
orders@mahoje.dk.

## Genåbnet 22/12-2026, og flaget `buyable`

Salget af Clean Copy Pro, DeskUptime Pro, Transmute Desktop, EUComply Pro,
skabelonerne og e-bogspakken var lukket fra 22/11 til 22/12-2026. Alle produkter
har igen `"status": "active"` i `tools/stripe_catalog.json`, og `/api/checkout`
svarer 200 for alle tre produkter, den kender.

DeskUptime Pro blev åbnet som den sidste, da Desktop 0.2.8 og CLI 0.2.9 var
udgivet. De aktiverer nøglen hos `mahope.tools/api/license`; ældre versioner kan
ikke bruge en ny nøgle. CLI'en hentes med curl eller Homebrew, indtil npm har 0.2.9.

Et aktivt produkt kan sættes på pause med `"buyable": false` i katalogen. Det flag
styrer alt:

- `build_sites.py` bytter hver købsknap i `dist/` ud med `paused_notice`.
  Kildesiderne i `site/` beholder knappen.
- `/api/checkout?product=<product_key>` svarer 200 med `buyable: false` og
  `checkout_url: null`.
- `tools/check_stripe_ctas.py` er rød, hvis linket alligevel står i `dist/`
  eller i `README.md`, eller hvis produktsiderne ikke siger, at salget er på pause.

**Åbn salget igen:** sæt
`"buyable": true`, sæt købslinket ind i `README.md` igen, og push. Se
`tools/paused_sales.py`.

## Lifetime (founding-pris, 27/9)

De tre årsabonnementer har også en lifetime-udgave: en engangspris på det
samme Stripe-produkt med eget Payment Link, begrænset til de første 100 køb
(`restrictions.completed_sessions.limit=100`; Stripe lukker linket selv, når
grænsen er nået). Prisen har lookup_key `<product_key>-lifetime-v1`, og det er
den, workeren genkender. Licensen gælder samme product_key som abonnementet,
men har ingen `expires_at` og feltet `lifetime: true`, som `activate`,
`validate` og nøgleopslaget også returnerer. Den har intet abonnement, så
`invoice.paid` og andre abonnementshændelser kan hverken give den en
udløbsdato eller tilbagekalde den; kun en fuld refundering eller en
chargeback gør. Kvittering og `/thanks` siger "Lifetime" og viser ingen
kundeportal. I `tools/stripe_catalog.json` står lifetime under
`products.<key>.lifetime`, og en købsside med lifetime-knappen erklærer
`"lifetime": true` i `offers`.

## Samme køber, samme produkt to gange

Payment Links er faste adresser uden login, og workeren ser først købet, når det
er betalt. Den kan derfor ikke forhindre, at samme køber betaler det samme
årsabonnement to gange eller køber lifetime uden at opsige årsabonnementet. Begge
køb leveres, og Mads får mailen "Muligt dobbeltkøb" med session og abonnementer,
aldrig køberens mail. EUComply Pro sælges pr. website, så dér kan to være rigtigt.
Intet opsiges eller refunderes automatisk.

Ved hver købsknap til et produkt med licensnøgle står "Already bought it? Find your
key" (`tools/buy_terms.py`). Linket fører til `/license-lookup`, som siger, at
årsabonnementer fornyes af sig selv, og viser vejen til nøglen: ordremailen, takkesiden
i browserhistorikken, opslaget eller support. Opslaget kræver ordrenummeret (`cs_…`),
som kun står i takkesidens adresse. Købsknappen er altid åben, og intet gemmes i browseren.

Tjekket kører i baggrunden efter leveringen og ser alle køberens licenser igennem
på højst 12 sekunder. Når det ikke det hele, eller svarer Stripe ikke, sendes
mailen alligevel og siger det. Afviser mailtjenesten den, prøves der tre gange, og
fejlen skrives i loggen. Lykkes det stadig ikke, prøves der igen, næste gang samme
køb slås op (tak-siden eller webhooken). Beskeden er bedste indsats: to køb inden for et
øjeblik kan stadig slippe forbi. Et køb oven i en licens uden udløb opdages også
(lifetime, DeskUptime Pro og Transmute Desktop); en refunderet licens tæller ikke. Skal det forhindres
før betalingen, er det en indstilling i Stripe (ét abonnement pr. kunde), som
gælder hele kontoen.

## Hvor et køb kom fra

`site/site-events.js` ligger på alle sider og klarer alle købsknapper ens. Et
klik på et Stripe-link sender Umami-hændelsen `checkout-klik` med `product` og
`source`, og linket får `client_reference_id` (`<site>_<side>_<utm_source>`) og
besøgets utm_*. Med Do Not Track eller Global Privacy Control får linket intet.

`client_reference_id` følger Checkout-sessionen. utm_* gør ikke: Stripe sætter
dem kun på `/thanks`-adressen, og tak-siden sender dem videre. Workeren gemmer
begge som `source` på `ful:<session>`, kun tegnene `A-Za-z0-9_-`, og viser dem
aldrig i svaret til køberen. Et nyt betalingslink skal også ind i
`CHECKOUT_LINKS`; testen holder listen mod kataloget.

## Kvitterings- og licensmailen

Alle leveringsmails tegnes af `saleMail()` i `site/_worker.js` med ét fælles
layout (`mailLayout()`), i produktets farver og med dets logo (`MAIL_BRANDS`).
Er Checkout-sessionens `locale` dansk, er mailen dansk; ellers engelsk. Bunden
bærer firmanavn, CVR og produktets supportadresse. Den danske mail linker til de
danske vilkår og til produktets danske side (`homeDa` i `STRIPE_PRODUCTS`).

Se hver variant i `docs/mail-preview/`. Efter en ændring:

```bash
node tools/render_mail_preview.mjs      # HTML og tekst (gaten kører --check)
python3 tools/shoot_mail_preview.py     # skærmbilleder i lys og mørk, kræver Playwright
```

Købssiderne ligger som skærmbilleder i `docs/site-preview/`. De tages af
`python3 tools/shoot_site_pages.py` efter et build.

## Downloadprodukter er ikke til salg, før filerne ligger i KV

De syv downloadprodukter leveres fra Cloudflare KV som `paidfile:<fil>`. Findes
nøglen ikke, svarer `/api/download` 503, og køberen har betalt for en fil der
ikke kommer. Payment Links er statiske, så checkout kan ikke blokeres — derfor
må sitet ikke tilbyde købet, før leveringen virker.

`tools/paid_content.json` er den eneste kilde til det (`kv_verified` pr.
produkt), og `tools/check_stripe_ctas.py` fejler hvis et downloadprodukt uden
`kv_verified: true` har sit betalingslink nogen sted i `site/`. Sæt flaget til
`true` først når filerne faktisk er uploadet — gaten kræver så, at
købssiden er med igen, så et leverbart produkt ikke bliver glemt.

## Kundeportal (opsigelse og fakturaer)

Årsabonnenter — `clean-copy-pro`, `eucomply-pro` og `page-profile-pro` — skal
kunne opsige, hente fakturaer og rette kort, adresse og momsnummer selv. Det sker
i Stripe-kundeportalen:

https://billing.stripe.com/p/login/6oU4gy76PgvgdBIdAXbMQ00

Linket vises på `/thanks`, `/support`, `/license-lookup` og under opsigelse i `site/terms/`, og
i leveringsmailen for de tre årlige produkter. Engangskøb (DeskUptime Pro,
Transmute Desktop, alle downloads og donationen) får **ikke** linket, fordi
deres betaling ikke fornyes. Kun denne ene portal-URL må bruges offentligt.

## Licens-API

Base: `https://mahope.tools/api/license/`. Alle kald er `POST` med JSON og
CORS `*`.

| Endpoint | Body | Svar ved succes |
|---|---|---|
| `activate` | `{ license_key, device_id, product }` | `200 { ok: true, activated: true, plan, expires_at, lifetime?, devices_in_use }` |
| `validate` | `{ license_key, device_id, product }` | `200 { ok: true, valid: true\|false, plan, expires_at, lifetime?, reason? }` |
| `deactivate` | `{ license_key, device_id }` | `200 { ok: true, deactivated, devices_in_use }` |
| `devices` | `{ license_key }` | `200 { ok: true, product, plan, expires_at, lifetime?, max_devices, devices_in_use, devices: [{ device_id, first_seen, last_seen }] }` |

- `license_key` er 32 hex-tegn (`/^[a-f0-9]{32}$/`). Trim og brug små bogstaver
  før afsendelse.
- `device_id` er stabilt pr. maskine eller installation, højst 128 tegn.
  WordPress bruger sitets hostname.
- `product` er product_key fra tabellen. En nøgle til et andet produkt giver
  `403`.
- `devices` er den rute `/license-lookup` bruger til at vise kunden hvilke
  maskiner nøglen sidder på, så en der rammer `409` kan frigøre en plads selv.
  Den kræver kun nøglen — ikke ordreference og mail, fordi `device_id` er en
  maskinneidentitet klienten selv danner. Svaret nævner hverken kunde, mail
  eller ord. Tæller: 30 kald pr. time pr. IP, så `429` med «Too many machine
  lookups this hour.» — samme som de andre ruter, og den tæller på sit eget
  scope, så den ikke tager `/api/license/validate` med.

Fejlkoder: `400` forkert format, `404` ukendt nøgle, `403` udløbet/tilbagekaldt/
forkert produkt, `409` enhedsgrænsen nået, `503` midlertidig fejl. Klienter skal
fejle blødt og beholde en cachet Pro-status i højst syv dage, så en nede
licensserver ikke låser betalende kunder ude.

## Hvad der ikke er tilladt

- Nye Stripe-produkter, priser eller links oprettes ikke fra repoet. Mangler et
  produkt, skrives det i `IMPLEMENTATION_PLAN.md` under `❓ Til Mads`.
- En synlig pris eller en "coming soon"-knap på et produkt uden tilladt link er
  en fejl, ikke en købsrejse. Sådanne tilbud skal have prisen fjernet og
  spørgsmålet flyttet til `❓ Til Mads`.
- Hver købsbar side har præcis én synlig CTA med et link fra tabellen, plus
  højst én lifetime-CTA for samme produkt, når tilbuddet erklærer `"lifetime": true`. Den
  fulde inventering ligger i `tools/stripe_catalog.json` under `offers`, og
  `tools/check_stripe_ctas.py` beviser den.
