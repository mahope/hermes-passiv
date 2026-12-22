#!/usr/bin/env python3
"""Skærmbilleder af docs/mail-preview/*.html i lys og mørk, på bred og smal skærm.

    node tools/render_mail_preview.mjs && python3 tools/shoot_mail_preview.py

Skriver docs/mail-preview/<variant>.<light|dark>.png (700 px) og
<variant>.phone.<light|dark>.png (375 px), og fejler ved vandret overløb.
"""
from __future__ import annotations

import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

OUT = Path(__file__).resolve().parent.parent / "docs" / "mail-preview"
SIZES = (("", 700), (".phone", 375))


def main() -> int:
    pages = sorted(OUT.glob("*.html"))
    bad = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for scheme in ("light", "dark"):
            for suffix, width in SIZES:
                context = browser.new_context(viewport={"width": width, "height": 400}, color_scheme=scheme)
                page = context.new_page()
                for path in pages:
                    page.goto(path.as_uri(), wait_until="networkidle")
                    over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                    broken = page.evaluate("[...document.images].filter(i => !i.naturalWidth).length")
                    if over > 0 or broken:
                        bad.append(f"{path.stem} {scheme} {width}px: overløb {over}px, {broken} billeder uden indhold")
                    page.screenshot(path=str(OUT / f"{path.stem}{suffix}.{scheme}.png"), full_page=True)
                context.close()
        browser.close()
    for line in bad:
        print("FEJL:", line)
    print(f"{len(pages)} mails x {len(SIZES)} bredder x lys/mørk, {len(bad)} fejl")
    return 1 if bad or not pages else 0


if __name__ == "__main__":
    sys.exit(main())
