#!/usr/bin/env python3
"""Ét flag for "produktet er aktivt, men kan ikke købes lige nu".

`tools/stripe_catalog.json` har `"buyable": false` på et produkt, hvis salget er
sat på pause, fx fordi en udgivet klient ikke kan bruge en ny nøgle. Kildesiderne i `site/` beholder deres købsknap og pris, så
portene over dem dømmer det samme som før. `build_sites.py` bytter knappen ud
med `paused_notice` i `dist/`, og workerens `PAUSED_SALES` fyldes fra samme
flag, så `/api/checkout` ikke udleverer et link.

Sæt et produkt på pause: `"buyable": false` plus `paused_notice` (en + da) og
`paused_contact`, og fjern købslinket fra `README.md`. Åbn det igen: sæt
`"buyable": true`, sæt linket ind i `README.md`, og byg.

`check_built()` kaldes af `tools/check_stripe_ctas.py` og beviser, at det
byggede site holder løftet i begge retninger.
"""
from __future__ import annotations

import json
import re
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "tools/stripe_catalog.json"

#: Linjen i `site/_worker.js`, som buildet fylder ud. Kilden er tom.
WORKER_RE = re.compile(r"^const PAUSED_SALES = \{.*\};", re.M)

#: En hel `<p>`, der kun er sand, når produktet kan købes ("Secure checkout …").
WHEN_BUYABLE_RE = r'[ \t]*<p\b[^>]*\bdata-when-buyable="{key}"[^>]*>.*?</p>\n?'

TEXT_SUFFIXES = {".html", ".js", ".json", ".md", ".txt", ".xml", ".yaml"}
LANG_RE = re.compile(r'<html[^>]*\blang="da"', re.I)
ROW_LABEL = {"en": ("See", "Back on sale in a few days."),
             "da": ("Se", "Til salg igen om få dage.")}


def load_catalog() -> dict:
    return json.loads(CATALOG.read_text(encoding="utf-8"))


def paused(catalog: dict | None = None) -> dict[str, dict]:
    """`product_key` -> produkt for hvert produkt med `buyable: false`."""
    catalog = load_catalog() if catalog is None else catalog
    return {key: product for key, product in (catalog.get("products") or {}).items()
            if isinstance(product, dict) and product.get("buyable") is False}


def links_of(product: dict) -> list[str]:
    lifetime = product.get("lifetime")
    found = [product.get("payment_link"),
             lifetime.get("payment_link") if isinstance(lifetime, dict) else None]
    return [link for link in found if link]


def notice(product: dict, lang: str) -> str:
    """Beskeden der står, hvor knappen stod. Uden punktum til sidst."""
    contact = product["paused_contact"]
    return product["paused_notice"][lang].replace(
        "{contact}", f'<a href="mailto:{contact}">{contact}</a>')


def pause_html(html: str, products: dict[str, dict]) -> str:
    """Byt hvert købslink til et pauset produkt ud med produktets besked."""
    if not products:
        return html
    lang = "da" if LANG_RE.search(html[:400]) else "en"
    for key, product in products.items():
        html = re.sub(WHEN_BUYABLE_RE.format(key=re.escape(key)), "", html, flags=re.S)
        for link in links_of(product):
            anchor = re.compile(r'<a\b[^>]*\bhref="' + re.escape(link) + r'"[^>]*>.*?</a>(\.?)', re.S)
            html = anchor.sub(lambda _m: f'<span class="sale-paused">{notice(product, lang)}.</span>', html)
        # Prislisten linker til produktsiden, ikke til Stripe, men dens knap siger "Buy".
        verb, note = ROW_LABEL[lang]
        row = re.compile(r'<tr data-product="' + re.escape(key) + r'">.*?</tr>', re.S)

        def quiet(match: re.Match) -> str:
            text = re.sub(r'(<a class="pc-buy"[^>]*>)[^<]*(</a>)',
                          lambda m: f'{m.group(1)}{verb} {product["name"]}{m.group(2)}', match.group(0))
            return re.sub(r'(<span class="pc-note">)[^<]*(</span>)',
                          lambda m: f"{m.group(1)}{note}{m.group(2)}", text)

        html = row.sub(quiet, html)
        # Knapper, der lover en pris, men peger på produktets egen side.
        brand, price = re.escape(product["name"].removesuffix(" Pro")), product.get("price_usd")
        if price:
            html = re.sub(r'(<a\b[^>]*\bclass="btn\b[^>]*>)[^<]*' + brand + r"[^<]*\$" + str(price) + r"\b[^<]*(</a>)",
                          lambda m: f'{m.group(1)}{verb} {product["name"]}{m.group(2)}', html)
        offer = product.get("offer_name")
        for name in (offer or {}).values():
            html = re.sub(r'(\{[^{}]*"name":\s*"' + re.escape(name) + r'"[^{}]*)\}',
                          r'\1, "availability": "https://schema.org/OutOfStock"}', html)
    return html


def worker_line(products: dict[str, dict]) -> str:
    data = {key: re.sub(r"\{contact\}", product["paused_contact"], product["paused_notice"]["en"]) + "."
            for key, product in products.items()}
    return f"const PAUSED_SALES = {json.dumps(data, ensure_ascii=False)};"


def pause_worker(source: str, products: dict[str, dict]) -> str:
    if len(WORKER_RE.findall(source)) != 1:
        raise ValueError("site/_worker.js: linjen `const PAUSED_SALES = {};` mangler eller står flere gange")
    return WORKER_RE.sub(lambda _m: worker_line(products), source)


def check_catalog(catalog: dict) -> list[str]:
    problems: list[str] = []
    for key, product in (catalog.get("products") or {}).items():
        if not isinstance(product, dict):
            continue
        if product.get("status") != "active":
            problems.append(f"catalog: {key} skal have \"status\": \"active\" — salget er åbent siden 22/12-2026")
        if "buyable" in product and not isinstance(product["buyable"], bool):
            problems.append(f"catalog: {key}.buyable skal være true eller false")
        if product.get("buyable") is False:
            texts = product.get("paused_notice")
            if not (isinstance(texts, dict) and all(texts.get(lang) for lang in ("en", "da"))
                    and product.get("paused_contact")):
                problems.append(f"catalog: {key} er sat på pause uden paused_notice (en + da) og paused_contact")
    return problems


def check_built(catalog: dict, dist: Path) -> list[str]:
    """Det byggede site må ikke sælge et pauset produkt, og skal sige det i stedet."""
    products = paused(catalog)
    if not dist.is_dir():
        return []
    problems: list[str] = []
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    for key, product in products.items():
        for link in links_of(product):
            if link in readme:
                problems.append(f"README.md: {key} er sat på pause, men købslinket står der stadig")
    for path in sorted(dist.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in TEXT_SUFFIXES:
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        name = path.relative_to(dist).as_posix()
        if path.name == "_worker.js":
            if worker_line(products) not in text:
                problems.append(f"dist/{name}: PAUSED_SALES er ikke katalogens")
            continue
        for key, product in products.items():
            if any(link in text for link in links_of(product)):
                problems.append(f"dist/{name}: sælger {key}, som katalogen har sat på pause (buyable: false)")
    for key, product in products.items():
        for source in product.get("own_pages") or []:
            # Kun domæner der er bygget: gaten kan køre på et delvist dist/.
            contact = product["paused_contact"]
            root = dist / contact.split("@")[-1]
            page = root / ("da/index.html" if "/da/" in source else "index.html")
            if root.is_dir() and not (page.is_file() and "sale-paused" in page.read_text(encoding="utf-8")):
                problems.append(f"dist/{page.relative_to(dist).as_posix()}: {key} er sat på pause, men siden siger det ikke")
    return problems


def self_test() -> int:
    """Begge tilstande af flaget, på faste testdata."""
    link = "https://buy.stripe.com/test"
    product = {"name": "X Pro", "status": "active", "buyable": False, "payment_link": link,
               "paused_notice": {"en": "Back soon, write to {contact}", "da": "Snart tilbage, skriv til {contact}"},
               "price_usd": 19, "offer_name": {"en": "X licence"}, "paused_contact": "support@x.test", "own_pages": ["site/x/index.html"]}
    page = (f'<html lang="en"><p><a href="{link}" class="b">Buy X Pro</a></p>'
            f'<p>Text <a href="{link}">Buy</a>.</p><p class="n" data-when-buyable="x-pro">Secure checkout</p>'
            '<tr data-product="x-pro"><a class="pc-buy" href="https://x.test/#pro">Buy X Pro</a>'
            '<span class="pc-note">A key.</span></tr></html>')
    worker = "const PAUSED_SALES = {};\n"
    off = {"x-pro": product}
    out = pause_html(page, off)
    checks = {
        "pauset: linket er væk": link not in out,
        "pauset: beskeden står begge steder": out.count('class="sale-paused"') == 2 and "mailto:support@x.test" in out,
        "pauset: præcis ét punktum": "</a>.</span></p>" in out and ".." not in out,
        "pauset: købsteksten er væk": "Secure checkout" not in out and "Buy X Pro" not in out,
        "pauset: dansk side får dansk besked": "Snart tilbage" in pause_html(page.replace('"en"', '"da"'), off),
        "pauset: prisknap til egen side lover ikke køb": pause_html(
            '<a class="btn" href="https://x.test/">Get X — $19 once</a>', off) == '<a class="btn" href="https://x.test/">See X Pro</a>',
        "pauset: tilbuddet i JSON-LD er udsolgt": pause_html(
            '{"offers": [{"name": "CLI", "price": "0"}, {"name": "X licence", "price": "19"}]}', off)
            == '{"offers": [{"name": "CLI", "price": "0"}, {"name": "X licence", "price": "19", "availability": "https://schema.org/OutOfStock"}]}',
        "åben: siden er uændret": pause_html(page, {}) == page,
        "åben: workeren er uændret": pause_worker(worker, {}) == worker,
        "flaget læses fra katalogen": list(paused({"products": {"x-pro": product, "y": {"status": "active"}}})) == ["x-pro"],
        "buyable: true er ikke pauset": not paused({"products": {"x-pro": {**product, "buyable": True}}}),
        "katalogfejl: pause uden besked": bool(check_catalog({"products": {"x-pro": {**product, "paused_notice": None}}})),
        "katalogfejl: lukket produkt": bool(check_catalog({"products": {"x-pro": {**product, "status": "inactive"}}})),
        "katalog i orden": not check_catalog({"products": {"x-pro": product}}),
    }
    with tempfile.TemporaryDirectory() as tmp:
        dist = Path(tmp)
        (dist / "x.test").mkdir()
        cat = {"products": {"x-pro": product}}
        index, wfile = dist / "x.test/index.html", dist / "x.test/_worker.js"
        index.write_text(out, encoding="utf-8")
        wfile.write_text(pause_worker(worker, off), encoding="utf-8")
        checks["bygget pause er grøn"] = check_built(cat, dist) == []
        wfile.write_text(worker, encoding="utf-8")
        checks["mutation: workeren kender ikke pausen"] = bool(check_built(cat, dist))
        wfile.write_text(pause_worker(worker, off), encoding="utf-8")
        index.write_text(page, encoding="utf-8")
        checks["mutation: knappen står i dist"] = any("sælger x-pro" in p for p in check_built(cat, dist))
        index.write_text("<html></html>", encoding="utf-8")
        checks["mutation: siden siger ikke, at salget er på pause"] = any("siger det ikke" in p for p in check_built(cat, dist))
    bad = [name for name, good in checks.items() if not good]
    for name in bad:
        print(f"FEJL {name}")
    print(f"paused-sales-selftest: {len(checks) - len(bad)}/{len(checks)}")
    return 1 if bad else 0


if __name__ == "__main__":
    if "--self-test" in sys.argv[1:]:
        raise SystemExit(self_test())
    for paused_key, paused_product in paused().items():
        print(f"{paused_key}: på pause — {paused_product.get('buyable_note', '')}")
