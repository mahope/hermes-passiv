#!/usr/bin/env python3
"""Selvtest for besøgsstatistikken: selvhostet Umami, ét website-id pr. domæne.

Statistikken kører 20/12-2026 på Umami på stats.mahoje.dk. Testen dømmer ved
*opførsel*, ikke ved at læse kilden: den kører `add_umami` mod et lille
dokument og aflæser tagget, som en browser ville se det. Scrubberen køres i
Node, fordi det er den der afgør hvad der forlader browseren.

Seks ting skal være sande:

1. Hvert udgivet domæne får præcis ét `s.js`-tag med sit eget website-id og sit
   eget domæne i `data-domains`.
2. Et domæne uden id (bugbottle.dev, som ikke udgives herfra) får intet tag.
3. Tagget sættes kun én gang, også når siden har det i forvejen.
4. CSP'ens `script-src` tillader `stats.mahoje.dk` og ellers kun de værter, der
   var der i forvejen (og `'unsafe-inline'`, som scrubberen kræver).
5. `data-before-send="umamiBeforeSend"` peger på en funktion, der er defineret
   i et inline-script FØR `s.js`, og som skærer querystrengen ned til `utm_*`
   og `ref`, referreren ned til sti (egen vært) eller origin + sti, og som
   dropper en gentagen sidevisning af samme sti (Umami tæller også replaceState).
6. Hændelsesfilen `/site-events.js` er med, efter `s.js`.

    python3 tools/test_umami_tag.py
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import build_sites  # noqa: E402

IDS = {
    "mahope.tools": "e12cc1b3-3fd3-4374-b3c3-bf0c777bd138",
    "cleancopy.tools": "62451d6c-80d7-463b-8876-fe3d8e8761be",
    "deskuptime.com": "2f224081-e9f9-4c51-9f6f-0dd150b8f634",
}
PAGE = "<!doctype html><html><head><title>x</title></head><body><p>hej</p></body></html>"
SCRIPT_RE = re.compile(r"<script\b[^>]*\bsrc=\"https://stats\.mahoje\.dk/s\.js\"[^>]*>")
INLINE_RE = re.compile(r"<script>\n(.*?)\n</script>", re.S)


def site(domain: str) -> "build_sites.Site":
    return build_sites.Site(domain, build_sites.SITES[domain])


def scrub(*payloads: dict, origin: str = "https://mahope.tools") -> list:
    """Kør den indlejrede `umamiBeforeSend` i Node mod payloads i rækkefølge (den har tilstand)."""
    page = build_sites.add_umami(site("mahope.tools"), PAGE)
    code = INLINE_RE.search(page).group(1)  # type: ignore[union-attr]
    script = (
        f"globalThis.window = globalThis;\nglobalThis.location = {{ origin: {json.dumps(origin)} }};\n{code}\n"
        f"for (const p of {json.dumps(list(payloads))}) console.log(JSON.stringify(window.umamiBeforeSend('pageview', p)));\n"
    )
    done = subprocess.run(["node", "-"], input=script, capture_output=True, text=True, check=True)
    return [json.loads(line) for line in done.stdout.splitlines()]


class UmamiTagTests(unittest.TestCase):
    def test_each_domain_gets_its_own_website_id_and_domain(self) -> None:
        for domain, website_id in IDS.items():
            with self.subTest(domain=domain):
                out = build_sites.add_umami(site(domain), PAGE)
                tags = SCRIPT_RE.findall(out)
                self.assertEqual(len(tags), 1, out)
                self.assertIn(f'data-website-id="{website_id}"', tags[0])
                self.assertIn(f'data-domains="{domain},www.{domain}"', tags[0])
                self.assertIn("defer", tags[0])
                # Tagget ligger i <head>, foran den afsluttende </head>.
                self.assertLess(out.index("s.js"), out.index("</head>"))

    def test_a_domain_without_an_id_gets_no_tracker(self) -> None:
        self.assertNotIn("bugbottle.dev", IDS)
        self.assertEqual(build_sites.add_umami(site("bugbottle.dev"), PAGE), PAGE)

    def test_the_tag_is_added_once(self) -> None:
        for domain in IDS:
            with self.subTest(domain=domain):
                once = build_sites.add_umami(site(domain), PAGE)
                self.assertEqual(build_sites.add_umami(site(domain), once), once)

    def test_csp_script_src_allows_umami_and_nothing_new(self) -> None:
        csp = [ln for ln in build_sites.HEADERS_TXT.splitlines() if "Content-Security-Policy" in ln]
        self.assertEqual(len(csp), 1)
        match = re.search(r"script-src ([^;]*);", csp[0])
        assert match is not None
        self.assertEqual(
            set(match.group(1).split()),
            {"'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://stats.mahoje.dk"},
        )

    def test_the_scrubber_is_defined_before_the_tracker_and_named_in_the_tag(self) -> None:
        for domain in IDS:
            with self.subTest(domain=domain):
                out = build_sites.add_umami(site(domain), PAGE)
                self.assertIn('data-before-send="umamiBeforeSend"', SCRIPT_RE.findall(out)[0])
                self.assertLess(out.index("window.umamiBeforeSend = function"), out.index("/s.js"))
                self.assertEqual(len(INLINE_RE.findall(out)), 1)

    def test_the_events_file_follows_the_tracker(self) -> None:
        out = build_sites.add_umami(site("mahope.tools"), PAGE)
        tag = '<script defer src="/site-events.js"></script>'
        self.assertEqual(out.count(tag), 1)
        self.assertLess(out.index("/s.js"), out.index(tag))
        self.assertIn("site-events.js", build_sites.SHARED)
        self.assertTrue((Path(__file__).resolve().parent.parent / "site" / "site-events.js").is_file())

    @unittest.skipUnless(shutil.which("node"), "node er ikke installeret")
    def test_the_scrubber_keeps_only_utm_and_ref_and_the_referrer_path(self) -> None:
        got = scrub({"url": "https://mahope.tools/thanks?session_id=cs_live_secret&utm_source=x&REF=y#frag",
                     "referrer": "https://example.org/a/b?token=abc#h", "title": "t"})[0]
        self.assertEqual(got["url"], "/thanks?utm_source=x&REF=y")
        self.assertEqual(got["referrer"], "https://example.org/a/b")
        self.assertEqual(got["title"], "t")
        self.assertEqual(scrub({"url": "https://mahope.tools/blog/post/?a=1&b=2"})[0]["url"], "/blog/post/")

    @unittest.skipUnless(shutil.which("node"), "node er ikke installeret")
    def test_a_same_site_referrer_arrives_as_a_relative_path_and_loses_its_query(self) -> None:
        got = scrub({"url": "/x?code=1", "referrer": "/prev?code=2"})[0]
        self.assertEqual(got, {"url": "/x", "referrer": "/prev"})
        self.assertEqual(scrub({"url": "/x", "referrer": "https://mahope.tools/a?t=1"})[0]["referrer"], "/a")

    @unittest.skipUnless(shutil.which("node"), "node er ikke installeret")
    def test_a_repeated_pageview_of_the_same_path_is_dropped_but_events_are_not(self) -> None:
        first, again, other, event, event_again = scrub(
            {"url": "/a?x=1"}, {"url": "/a?x=2"}, {"url": "/b"},
            {"url": "/b", "name": "File Download"}, {"url": "/b", "name": "File Download"})
        self.assertEqual(first["url"], "/a")
        self.assertIs(again, False)  # replaceState med en ny query på samme sti
        self.assertEqual(other["url"], "/b")
        self.assertEqual(event["name"], "File Download")
        self.assertEqual(event_again["name"], "File Download")


if __name__ == "__main__":
    unittest.main(verbosity=2)
