// Outbound-link, file-download and form-submission events for the self-hosted
// Umami (stats.mahoje.dk). Umami has no queue before its script has loaded, so
// every call goes through send(), which waits up to 15 s for window.umami and
// never throws. The names and prop keys are the ones the previous statistics script
// used, because that history is imported under the same names:
//   "Outbound Link: Click" {url}   a link to another host
//   "File Download" {url}          a link to a file type below (query removed)
//   "Form: Submission"             a valid form being submitted
//   "checkout-klik" {product, source}  a click on a Stripe checkout link
//
// A checkout link also gets `client_reference_id` (`<site>_<page>_<utm_source>`)
// and the visitor's utm_* tags, so a sale can be traced to the campaign it came
// from. The tags are read from the current page's URL at the moment of the click
// and are never written to the browser (no storage, no cookies). With Do Not
// Track or Global Privacy Control the link is left as it is.
(function () {
  "use strict";

  var FILE_EXTENSIONS = ["pdf", "xlsx", "docx", "txt", "rtf", "csv", "exe", "key", "pps", "ppt", "pptx", "7z", "pkg",
    "rar", "gz", "zip", "avi", "mov", "mp4", "mpeg", "wmv", "midi", "mp3", "wav", "wma", "dmg"];

  var UTM_FIELDS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
  // Payment link id -> product key. tests/site-events.test.mjs holds it against
  // tools/stripe_catalog.json.
  var CHECKOUT_LINKS = {
    "6oU4gy76PgvgdBIdAXbMQ00": "clean-copy-pro",
    "aFadR81Mv6UGgNU68vbMQ0d": "clean-copy-pro-lifetime",
    "7sY9AS9eX3Iu418fJ5bMQ01": "deskuptime-pro",
    "eVqbJ0dvdbaW55cgN9bMQ02": "transmute-desktop",
    "eVq00i4YH6UG69g0ObbMQ03": "eucomply-pro",
    "28E5kC3UDcf0btA2WjbMQ0f": "eucomply-pro-lifetime",
    "9B6eVcgHp7YK69ggN9bMQ04": "page-profile-pro",
    "8x2cN42Qz0wifJQgN9bMQ0e": "page-profile-pro-lifetime",
    "bJe7sK8aT4My7dk7czbMQ05": "eucomply-dpa",
    "4gM4gydvd92OapwgN9bMQ06": "eucomply-nis2-clauses",
    "aFafZg1Mv92OdBI8gDbMQ07": "eucomply-nda-clauses",
    "3cI7sK2Qz3IugNUgN9bMQ08": "eucomply-eaa-statement",
    "00wdR8bn5a6S0OWeF1bMQ09": "eucomply-report-kit",
    "eVqaEW0Iren855c68vbMQ0a": "eucomply-template-bundle",
    "fZu9AScr9a6SbtA68vbMQ0b": "eu-compliance-ebook-bundle",
    "7sYeVcbn50wieFM8gDbMQ0c": "support-mahope-oss"
  };

  // Stripe drops a whole value that has any other character in it.
  function tag(value, max) {
    return String(value || "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max);
  }

  function optedOut() {
    var nav = window.navigator || {};
    return nav.doNotTrack === "1" || nav.doNotTrack === "yes" || window.doNotTrack === "1" || nav.globalPrivacyControl === true;
  }

  // Only this page's own URL: keeping the tags for later pages would need consent.
  function campaign() {
    var found = {};
    var query = new URLSearchParams(location.search || "");
    UTM_FIELDS.forEach(function (name) {
      var value = tag(query.get(name), 150);
      if (value) found[name] = value;
    });
    return found;
  }

  function onCheckout(a) {
    var clean = a.href.split("?")[0];
    var utm = optedOut() ? {} : campaign();
    send("Outbound Link: Click", { url: clean });
    send("checkout-klik", { product: CHECKOUT_LINKS[clean.split("/").pop()] || "unknown", source: utm.utm_source || "direct" });
    if (optedOut()) return;
    var url = new URL(a.href);
    var page = tag(location.pathname.replace(/\.html$/, ""), 100) || "home";
    if (!url.searchParams.has("client_reference_id")) {
      url.searchParams.set("client_reference_id",
        [tag(location.host.replace(/^www\./, "").split(".")[0], 40), page, tag(utm.utm_source, 50) || "direct"].join("_"));
    }
    UTM_FIELDS.forEach(function (name) { if (utm[name]) url.searchParams.set(name, tag(utm[name], 150)); });
    a.href = url.href;
  }

  function send(name, data) {
    var started = Date.now();
    (function attempt() {
      try {
        if (window.umami && typeof window.umami.track === "function") {
          if (data) window.umami.track(name, data);
          else window.umami.track(name);
          return;
        }
        if (Date.now() - started < 15000) setTimeout(attempt, 500);
      } catch (e) { /* statistics must never break the page */ }
    })();
  }

  function enclosingLink(node) {
    while (node && !(node.tagName && node.tagName.toLowerCase() === "a" && node.href)) node = node.parentNode;
    return node || null;
  }

  function onClick(event) {
    try {
      if (event.type === "auxclick" && event.button !== 1) return;
      var a = enclosingLink(event.target);
      if (!a || typeof a.href !== "string") return;
      if (/^(buy|donate)\.stripe\.com$/.test(a.host)) { onCheckout(a); return; }
      if (a.host && a.host !== location.host) {
        send("Outbound Link: Click", { url: a.href });
        return;
      }
      var url = a.href.split("?")[0];
      if (FILE_EXTENSIONS.indexOf(url.split(".").pop()) !== -1) send("File Download", { url: url });
    } catch (e) { /* see send() */ }
  }

  function onSubmit(event) {
    try {
      var form = event.target;
      if (form && (form.hasAttribute("novalidate") || form.checkValidity())) send("Form: Submission");
    } catch (e) { /* see send() */ }
  }

  document.addEventListener("click", onClick, true);
  document.addEventListener("auxclick", onClick, true);
  document.addEventListener("submit", onSubmit, true);
})();
