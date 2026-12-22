#!/usr/bin/env python3
"""Vilkår og refundering ved hver købsknap.

`build_sites.py` lægger én linje med links til vilkår og refundering efter hver
gruppe af Stripe-købslinks, så ingen side kan glemme den. Linjen står kun i
`dist/`; kildesiderne i `site/` er uændrede. Donationer er ikke et køb og får den ikke.

    python3 tools/buy_terms.py               # hver byggede købsside har linjen
    python3 tools/buy_terms.py --self-test
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

DIST = Path(__file__).resolve().parent.parent / "dist"
BUY = r'<a\b[^>]*\bhref="https://buy\.stripe\.com/[^"]*"[^>]*>'
BLOCK_END_RE = re.compile(r"</(p|div|li|td|article|section)>", re.I)
#: Kommentarer og scripts er ikke indhold; en skabelon i et script får ingen linje.
SKIP_RE = re.compile(r"<!--.*?-->|<(script|style)\b.*?</\1>", re.S | re.I)
MARK = 'class="buy-terms"'
#: Så langt fra knappen må linjen højst stå. Målt i tegn HTML.
NEAR = 1200
TEXT = {
    "en": ("Paid securely through Stripe.", "Terms", "14-day refund policy"),
    "da": ("Sikker betaling via Stripe.", "Vilkår", "14 dages fuld refundering"),
}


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
    return html


def problems(html: str) -> int:
    """Antal købslinks uden vilkår og refundering tæt på."""
    bad = 0
    for match in _buy_links(html):
        near = html[match.end():match.end() + NEAR]
        if not (MARK in near and "/terms/" in near and "/terms/#refunds" in near):
            bad += 1
    return bad


def self_test() -> int:
    buy = '<a class="b" href="https://buy.stripe.com/x">Buy</a>'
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
    failed = [name for name, good in checks.items() if not good]
    for name in failed:
        print(f"FEJL {name}")
    print(f"buy-terms-selftest: {len(checks) - len(failed)}/{len(checks)}")
    return 1 if failed else 0


def main() -> int:
    if "--self-test" in sys.argv:
        return self_test()
    pages = bad = 0
    for path in sorted(DIST.rglob("*.html")):
        html = path.read_text(encoding="utf-8", errors="replace")
        if not _buy_links(html):
            continue
        pages += 1
        missing = problems(html)
        if missing:
            bad += 1
            print(f"FEJL {path.relative_to(DIST)}: {missing} købslinks uden vilkår og refundering ved knappen")
    if not pages:
        print("FEJL: ingen købssider i dist/. Kør build_sites.py først.")
        return 1
    print(f"buy-terms: {pages} købssider, {bad} fejl")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
