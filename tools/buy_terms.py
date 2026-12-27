#!/usr/bin/env python3
"""Vilkår og refundering ved hver købsknap.

`build_sites.py` lægger én linje med links til vilkår og refundering efter hver
gruppe af Stripe-købslinks i sidens HTML. Dér står linjen kun i `dist/`;
kildesiderne i `site/` er uændrede. Købskort, som et script tegner, får den ikke
automatisk: linjen skrives i scriptet, og porten herunder er rød, hvis den mangler.
Ved produkter med licensnøgle slutter linjen med et link til nøgleopslaget. En kunde,
der har glemt sit køb, finder dermed nøglen i stedet for at betale igen. Knappen er
altid åben, og intet gemmes i browseren. Byggeriet lægger også linket i scripts på siderne.
Den læser alle inline scripts og alle `.js`-filer i `dist/` undtagen workeren.
Donationer er ikke et køb og får den ikke.

    python3 tools/buy_terms.py               # hver byggede købsside har linjen
    python3 tools/buy_terms.py --self-test
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

DIST = Path(__file__).resolve().parent.parent / "dist"
CATALOG = json.loads((Path(__file__).resolve().parent / "stripe_catalog.json").read_text(encoding="utf-8"))["products"]
#: Betalingslinks til produkter med licensnøgle, også lifetime-udgaven.
LICENSE_LINKS = tuple(link for product in CATALOG.values() if product.get("kind") == "license"
                      for link in (product.get("payment_link"), (product.get("lifetime") or {}).get("payment_link")) if link)
BUY = r'<a\b[^>]*\bhref="https://buy\.stripe\.com/[^"]*"[^>]*>'
BLOCK_END_RE = re.compile(r"</(p|div|li|td|article|section)>", re.I)
#: Kommentarer og scripts er ikke indhold; en skabelon i et script får ingen linje.
SKIP_RE = re.compile(r"<!--.*?-->|<(script|style)\b.*?</\1>", re.S | re.I)
MARK = 'class="buy-terms"'
SCRIPT_RE = re.compile(r"<script\b([^>]*)>(.*?)</script>", re.S | re.I)
BUY_URL = "https://buy.stripe.com/"
#: Så langt fra knappen må linjen højst stå. Målt i tegn HTML.
NEAR = 1200
TEXT = {
    "en": ("Paid securely through Stripe.", "Terms", "14-day refund policy"),
    "da": ("Sikker betaling via Stripe.", "Vilkår", "14 dages fuld refundering"),
}


OWNED = {
    "en": ("Already bought it?", "/license-lookup", "Find your key"),
    "da": ("Har du allerede købt?", "/da/license-lookup", "Find din nøgle"),
}


def owned(lang: str, base: str) -> str:
    lead, path, text = OWNED[lang]
    return f'<br>{lead} <a href="{base}{path}">{text}</a>'


def is_license(link: str) -> bool:
    return any(url in link for url in LICENSE_LINKS)


def _has_owned(near: str, lang: str) -> bool:
    """Står nøglelinket på sidens sprog inde i den første linje efter knappen?"""
    start = near.find(MARK)
    path = OWNED[lang][1]
    return start >= 0 and re.search(r'(?:"|mahope\.tools)' + re.escape(path) + '"', near[start:].split("</span>")[0]) is not None


def _add_owned(html: str, lang: str, base: str) -> str:
    """Nøglelinket sidst i hver linje, der hører til en knap med licens."""
    for start in reversed([m.start() for m in re.finditer(re.escape(MARK), html)]):
        end = html.find("</span>", start)
        previous = html.rfind(MARK, 0, start)
        # Alle knapper siden den forrige linje hører til denne.
        if end > 0 and "/license-lookup" not in html[start:end] and is_license(html[max(previous, start - NEAR, 0):start]):
            html = html[:end] + owned(lang, base) + html[end:]
    return html


def note(lang: str, base: str) -> str:
    lead, terms, refund = TEXT[lang]
    url = base + ("/da/terms/" if lang == "da" else "/terms/")
    return f'<span {MARK}>{lead} <a href="{url}">{terms}</a> <a href="{url}#refunds">{refund}</a></span>'


def _buy_links(html: str) -> list[re.Match]:
    skipped = [m.span() for m in SKIP_RE.finditer(html)]
    return [m for m in re.finditer(BUY, html) if not any(a <= m.start() < b for a, b in skipped)]


def add(html: str, base: str = "") -> str:
    """Læg linjen sidst i den blok, hvor købslinket står. Én pr. blok."""
    lang = "da" if re.search(r'<html[^>]*\blang="da"', html[:400], re.I) else "en"
    spots = set()
    for match in _buy_links(html):
        end = BLOCK_END_RE.search(html, match.end())
        if end and MARK not in html[match.end():end.start()]:
            spots.add(end.start())
    for spot in sorted(spots, reverse=True):
        html = html[:spot] + note(lang, base) + html[spot:]
    return _add_owned(html, lang, base)


def problems(html: str) -> int:
    """Antal købslinks uden vilkår og refundering tæt på."""
    bad = 0
    lang = "da" if re.search(r'<html[^>]*\blang="da"', html[:400], re.I) else "en"
    for match in _buy_links(html):
        near = html[match.end():match.end() + NEAR]
        if not (MARK in near and "/terms/" in near and "/terms/#refunds" in near) or (is_license(match.group(0)) and not _has_owned(near, lang)):
            bad += 1
    return bad


def scripts(html: str) -> list[str]:
    """Kørende inline scripts. JSON-LD og andre databblokke tegner ingen knap."""
    return [body for attrs, body in SCRIPT_RE.findall(html) if "json" not in attrs.lower()]


def script_problems(source: str, terms: str = "/terms/") -> int:
    """Antal købslinks i et script uden vilkår og refundering tæt på."""
    bad = 0
    lookup = r"/da/license-lookup" if terms == "/da/terms/" else r"(?<!/da)/license-lookup"
    for match in re.finditer(re.escape(BUY_URL), source):
        near = source[match.end():match.end() + NEAR]
        link = source[match.start():match.end() + 40]
        if not ("buy-terms" in near and terms in near and terms + "#refunds" in near) or (is_license(link) and not re.search(lookup, near)):
            bad += 1
    return bad


def judge(name: str, text: str) -> tuple[bool, int]:
    """(sælger filen noget, antal købslinks uden linjen)."""
    if name.endswith(".js"):
        return BUY_URL in text, script_problems(text)
    code = scripts(text)
    terms = "/da/terms/" if re.search(r'<html[^>]*\blang="da"', text[:400], re.I) else "/terms/"
    return (bool(_buy_links(text)) or any(BUY_URL in body for body in code),
            problems(text) + sum(script_problems(body, terms) for body in code))


def self_test() -> int:
    buy = '<a class="b" href="https://buy.stripe.com/x">Buy</a>'
    lic = '<a class="b" href="https://buy.stripe.com/6oU4gy76PgvgdBIdAXbMQ00">Buy</a>'
    owned = add(f'<html lang="en"><p>{lic}</p></html>')
    owned_da = add(f'<html lang="da"><p>{lic}</p></html>', "https://mahope.tools")
    OWNED_EN = '<a href="/license-lookup">Find your key</a>'
    drawn = f"<html lang=\"en\"><script>h += '<p>{lic}{note('en', '')}</p>';</script></html>"
    page = f'<html lang="en"><p>{buy} <a href="https://buy.stripe.com/y">Lifetime</a></p><div>{buy}</div></html>'
    out = add(page)
    danish = add(page.replace('"en"', '"da"'), "https://mahope.tools")
    checks = {
        "én linje pr. blok": out.count(MARK) == 2 and out.count("</p>") == 1,
        "linjen står i blokken, efter knapperne": "Lifetime</a><span" in out,
        "den byggede side er grøn": problems(out) == 0,
        "mutation: siden uden linjen er rød": problems(page) == 3,
        "mutation: linjen uden refundering er rød": problems(out.replace("#refunds", "")) == 3,
        "dansk side, dansk tekst og absolut adresse": "Vilkår" in danish and "https://mahope.tools/da/terms/#refunds" in danish,
        "to gange giver det samme": add(out) == out,
        "donation og script er ikke et køb": add('<p><a href="https://donate.stripe.com/z">Give</a></p>'
                                                 f"<script>var a='{buy}</p>'</script>").count(MARK) == 0,
    }
    card = f"<html lang=\"en\"><script>html += '<p>{buy}{note('en', '')}</p>';</script></html>"
    checks |= {
        "script med linjen er grøn": judge("a.html", card) == (True, 0),
        "mutation: script uden linjen er rød": judge("a.html", card.replace(note("en", ""), "")) == (True, 1),
        "mutation: dansk side med engelske vilkår i scriptet er rød": judge("a.html", card.replace('"en"', '"da"')) == (True, 1),
        "JSON-LD er ikke en knap": judge("a.html", f'<script type="application/ld+json">{{"url":"{BUY_URL}x"}}</script>') == (False, 0),
        "mutation: .js uden linjen er rød": judge("a.js", f"anchor('{BUY_URL}x')") == (True, 1),
    }
    checks |= {
        "licens: køberen kan finde sin nøgle ved knappen": owned.count('/license-lookup"') == 1 and "Already bought it?" in owned and problems(owned) == 0,
        "licens: dansk tekst og adresse": 'https://mahope.tools/da/license-lookup"' in owned_da and "Har du allerede købt?" in owned_da,
        "en skabelon har ingen nøgle at finde": "license-lookup" not in out,
        "mutation: nøglelink uden for linjen tæller ikke": problems(owned.replace(OWNED_EN, "").replace("</p>", OWNED_EN + "</p>")) == 1,
        "mutation: dansk side med engelsk nøglelink er rød": problems(owned_da.replace("/da/license-lookup", "/license-lookup")) == 1,
        "mutation: engelsk script med dansk nøglelink er rødt": script_problems(add(drawn).replace("/license-lookup", "/da/license-lookup")) == 1,
        "mutation: licensknap uden nøglelink er rød": problems(owned.replace("/license-lookup", "/x")) == 1,
        "mutation: script med licensknap uden nøglelink er rød": judge("a.html", drawn) == (True, 1),
        "byggeriet lægger nøglelinket i scriptets linje": judge("a.html", add(drawn)) == (True, 0) and add(drawn).count("/license-lookup") == 1,
        "nøglelinket kommer kun én gang": add(owned) == owned and add(add(drawn)) == add(drawn),
        "købslinket er uændret": lic in owned,
    }
    failed = [name for name, good in checks.items() if not good]
    for name in failed:
        print(f"FEJL {name}")
    print(f"buy-terms-selftest: {len(checks) - len(failed)}/{len(checks)}")
    return 1 if failed else 0


def main() -> int:
    if "--self-test" in sys.argv:
        return self_test()
    pages = bad = 0
    for path in sorted([*DIST.rglob("*.html"), *DIST.rglob("*.js")]):
        if path.name == "_worker.js":
            continue  # serverkode: mails og katalog, ingen side
        sells, missing = judge(path.name, path.read_text(encoding="utf-8", errors="replace"))
        if not sells:
            continue
        pages += 1
        if missing:
            bad += 1
            print(f"FEJL {path.relative_to(DIST)}: {missing} købslinks uden vilkår, refundering eller nøglelink ved knappen")
    if not pages:
        print("FEJL: ingen købssider i dist/. Kør build_sites.py først.")
        return 1
    print(f"buy-terms: {pages} købssider og scripts, {bad} fejl")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
