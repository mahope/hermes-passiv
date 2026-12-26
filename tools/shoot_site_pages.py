#!/usr/bin/env python3
"""Skærmbilleder af købssiderne i det byggede site, til gennemsyn før et merge.

    python3 build_sites.py && python3 tools/shoot_site_pages.py   # kræver Playwright og Pillow

Skriver docs/site-preview/<navn>.<bredde>.png. Siderne læses fra `dist/`; intet
hentes fra nettet. Fejler ved vandret overløb, eller hvis et købskort, som et
script tegner, mangler linjen med vilkår og refundering.
"""
from __future__ import annotations

import asyncio
import re
import sys
from pathlib import Path

from PIL import Image
from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parent.parent
DIST, OUT = ROOT / "dist", ROOT / "docs" / "site-preview"
WIDTHS = (390, 1100)
FILL = """() => { for (const f of document.querySelectorAll('#genForm input, #genForm textarea')) {
  if (!f.value && f.type !== 'checkbox' && f.type !== 'radio') f.value = f.type === 'date' ? '2026-01-01' : f.type === 'email' ? 'a@example.com' : f.type === 'url' ? 'https://example.com' : 'Example'; }
  document.getElementById('genForm').requestSubmit(); }"""
CONVERT = """() => { const i = document.getElementById('cc-input'); i.value = '<h2>Title</h2><p>Text</p>';
  i.dispatchEvent(new Event('input', { bubbles: true })); }"""
# navn, domæne, sti, script der får købskortet frem, element at vise (None = hele siden)
PAGES = [
    ("clean-copy.en", "cleancopy.tools", "/", None, None),
    ("clean-copy.da", "cleancopy.tools", "/da/", None, None),
    ("clean-copy-card.en", "cleancopy.tools", "/", CONVERT, "#cc-nudge"),
    ("clean-copy-card.da", "cleancopy.tools", "/da/", CONVERT, "#cc-nudge"),
    ("terms.da", "mahope.tools", "/da/terms/", None, None),
    ("privacy.da", "mahope.tools", "/da/privacy/", None, None),
    ("deskuptime-paused.en", "deskuptime.com", "/", None, None),
    ("deskuptime-paused.da", "deskuptime.com", "/da/", None, None),
    ("page-profile.en", "mahope.tools", "/page-profile", None, None),
    ("pricing.en", "mahope.tools", "/pricing", None, None),
    ("paid-templates.en", "mahope.tools", "/paid-templates", None, None),
    ("dpa-generator-card.en", "mahope.tools", "/dpa-generator", FILL, ".upsell-card"),
    ("dpa-generator-card.da", "mahope.tools", "/dpa-generator-da", FILL, ".upsell-card"),
]


def local(domain: str, path: str) -> Path | None:
    base = DIST / domain / path.lstrip("/")
    return next((c for c in (base, Path(f"{base}.html"), base / "index.html") if c.is_file()), None)


async def serve(route) -> None:
    match = re.match(r"https://([^/]+)(/[^?#]*)", route.request.url)
    found = local(match[1], match[2]) if match and (DIST / match[1]).is_dir() else None
    await (route.fulfill(path=str(found)) if found else route.abort())


async def shoot(browser, slots, page_def, width: int) -> list[str]:
    name, domain, path, action, selector = page_def
    async with slots:
        context = await browser.new_context(viewport={"width": width, "height": 900}, reduced_motion="reduce")
        page = await context.new_page()
        await page.route("**/*", serve)
        await page.goto(f"https://{domain}{path}", wait_until="load")
        bad = []
        if action:
            await page.evaluate(action)
        target = page.locator(selector).first if selector else page
        if selector:
            await target.wait_for(state="visible", timeout=10000)
            if not await target.locator(".buy-terms a[href$='/terms/#refunds']").count():
                bad.append(f"{name} {width}px: købskortet mangler vilkår og refundering")
        over = await page.evaluate("document.documentElement.scrollWidth - innerWidth")
        if over > 0:
            bad.append(f"{name} {width}px: overløb {over}px")
        shot = OUT / f"{name}.{width}.png"
        await target.screenshot(path=str(shot), **({} if selector else {"full_page": True}))
        with Image.open(shot) as image:  # 64 farver er nok til tekst og flader
            image.convert("RGB").quantize(64).save(shot, optimize=True)
        await context.close()
        return bad


async def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    slots = asyncio.Semaphore(3)
    async with async_playwright() as pw:
        browser = await pw.chromium.launch()
        results = await asyncio.gather(*(shoot(browser, slots, p, w) for p in PAGES for w in WIDTHS))
        await browser.close()
    bad = [line for lines in results for line in lines]
    for line in bad:
        print("FEJL:", line)
    print(f"{len(PAGES)} sider x {len(WIDTHS)} bredder, {len(bad)} fejl")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
