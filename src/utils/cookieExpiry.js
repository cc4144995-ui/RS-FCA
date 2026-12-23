"use strict";

/**
 * Cookie expiry / cookie-string parsing helpers (pure, no dependencies).
 *
 * Why this exists: browser cookie exports (EditThisCookie, Cookie-Editor, ...)
 * write `expirationDate` as epoch SECONDS, while tough-cookie / appstate files
 * written by this library use epoch MILLISECONDS or ISO strings. The previous
 * heuristic ("seconds if < now + 1 year") mis-read any cookie that expires more
 * than a year away. Browsers cap cookie lifetime at 400 days, so long-lived
 * cookies such as `datr` were read as milliseconds, landed in January 1970,
 * and were silently dropped on import - leaving a session that no longer
 * looked like a known browser.
 */

// A value below this is epoch seconds (1e11 s is the year ~5138), at or above
// it is epoch milliseconds (1e11 ms is March 1973). The two ranges cannot
// overlap for any real cookie date.
const SECONDS_CEILING = 1e11;

/**
 * Convert any of the expiry shapes seen in cookie exports to a Date.
 * Returns null for session cookies / unknown / unparseable values.
 */
function parseCookieExpiry(raw) {
  if (raw === undefined || raw === null || raw === "" || raw === false) return null;
  if (raw === Infinity || raw === "Infinity" || raw === -1 || raw === "-1" || raw === 0 || raw === "0") {
    return null;
  }
  let ms;
  if (raw instanceof Date) {
    ms = raw.getTime();
  } else if (typeof raw === "number" || (typeof raw === "string" && /^\s*\d+(\.\d+)?\s*$/.test(raw))) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    ms = n < SECONDS_CEILING ? n * 1000 : n;
  } else {
    ms = Date.parse(String(raw));
  }
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isExpired(date, now = Date.now()) {
  return date instanceof Date && date.getTime() <= now;
}

/**
 * Split "a=1; b=2=3" into [["a","1"],["b","2=3"]]. Splits on the FIRST "="
 * only, so values that contain "=" (base64 padding etc.) are preserved.
 */
function parseCookiePairs(str) {
  let s = String(str || "").trim();
  if (!s) return [];
  if (/^cookie\s*:/i.test(s)) s = s.replace(/^cookie\s*:/i, "").trim();
  const out = [];
  for (const part of s.replace(/\r?\n/g, ";").split(";")) {
    const p = part.trim();
    if (!p) continue;
    const eq = p.indexOf("=");
    if (eq <= 0) continue;
    const key = p.slice(0, eq).trim();
    const value = p.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
    if (key) out.push([key, value]);
  }
  return out;
}

module.exports = { parseCookieExpiry, isExpired, parseCookiePairs, SECONDS_CEILING };
