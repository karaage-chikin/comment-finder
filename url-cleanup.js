(function () {
  "use strict";

  // Remove marketing/tracking parameters without touching parameters used by the app
  // (for example author.html?channelId=... or analytics.html?days=...).
  const trackingKeys = new Set([
    "gclid", "dclid", "fbclid", "msclkid", "twclid", "ttclid", "yclid",
    "_ga", "_gl", "mc_cid", "mc_eid", "vero_id", "oly_anon_id"
  ]);
  const url = new URL(window.location.href);
  let changed = false;

  for (const key of Array.from(url.searchParams.keys())) {
    if (key.toLowerCase().startsWith("utm_") || trackingKeys.has(key.toLowerCase())) {
      url.searchParams.delete(key);
      changed = true;
    }
  }

  if (changed) {
    const cleanUrl = url.pathname + (url.search ? url.search : "") + url.hash;
    window.history.replaceState(window.history.state, "", cleanUrl);
  }

  // Keep a canonical URL in sync with the cleaned address. Functional query
  // parameters are retained; tracking-only parameters are never canonicalized.
  let canonical = document.querySelector('link[rel="canonical"]');
  if (!canonical) {
    canonical = document.createElement("link");
    canonical.rel = "canonical";
    document.head.appendChild(canonical);
  }
  canonical.href = url.origin + url.pathname + url.search;
})();