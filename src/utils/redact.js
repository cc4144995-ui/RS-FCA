"use strict";

/**
 * Secret redaction for logs and diagnostics (pure, no dependencies).
 * Cookies, tokens and passwords must never reach a log line, an error report
 * or a pasted GitHub issue.
 */

const SECRET_NAMES = [
  "xs", "fr", "datr", "sb", "c_user", "i_user", "fb_dtsg", "jazoest", "lsd", "wd", "presence",
  "access_token", "accesstoken", "password", "pass", "twofactor", "two_factor", "totp",
  "apikey", "api_key", "x-api-key", "authorization", "cookie", "cookies", "set-cookie", "appstate", "secret", "token"
];
const NAME_ALT = SECRET_NAMES.map(n => n.replace(/[-_]/g, "[-_]?")).join("|");
const R = "[REDACTED]";

const RULES = [
  // Cookie / Set-Cookie header lines: redact everything after the colon.
  [/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1" + R],
  // JSON cookie objects: {"key":"xs","value":"..."} (either order of key/name)
  [new RegExp(`("(?:key|name)"\\s*:\\s*"(?:${NAME_ALT})"\\s*,\\s*"value"\\s*:\\s*")[^"]*`, "gi"), "$1" + R],
  // JSON fields: "password":"...", "fb_dtsg":"..."
  [new RegExp(`("(?:${NAME_ALT})"\\s*:\\s*")[^"]*`, "gi"), "$1" + R],
  // key=value (cookie strings, query strings, form bodies)
  [new RegExp(`(\\b(?:${NAME_ALT})=)[^;&\\s"']+`, "gi"), "$1" + R],
  // Graph/Messenger style access tokens
  [/\bEA[A-Za-z0-9]{3}[A-Za-z0-9]{20,}\b/g, R]
];

function redactString(input) {
  if (input === undefined || input === null) return input;
  let s = String(input);
  for (const [re, rep] of RULES) s = s.replace(re, rep);
  return s;
}

const KEY_RE = new RegExp(`^(?:${NAME_ALT})$`, "i");

/** Deep copy with secret-looking keys masked and string values scrubbed. */
function redactObject(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value !== "object") return value;
  if (depth > 6) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    // Cookie arrays: [{key:"xs", value:"..."}]
    return value.map(v => {
      if (v && typeof v === "object" && (v.key || v.name) && "value" in v && KEY_RE.test(String(v.key || v.name))) {
        return Object.assign({}, redactObject(v, depth + 1, seen), { value: R });
      }
      return redactObject(v, depth + 1, seen);
    });
  }
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message), code: value.code };
  }
  const out = {};
  for (const k of Object.keys(value)) {
    out[k] = KEY_RE.test(k) ? R : redactObject(value[k], depth + 1, seen);
  }
  return out;
}

/** "1000123456789" -> "…6789" : enough to tell accounts apart in a log. */
function tailUid(uid) {
  const s = String(uid || "");
  return s ? "…" + s.slice(-4) : "";
}

/**
 * One-line, secret-free description of anything that was thrown.
 * NEVER console.log/inspect a raw axios/http error: it carries `.request` (a ClientRequest whose
 * raw header string includes the Cookie header) and `.config`. This keeps only name, message,
 * code and HTTP status.
 */
function safeError(err) {
  if (err === undefined || err === null) return "unknown error";
  if (typeof err !== "object") return redactString(String(err));
  const name = err.name || "Error";
  const msg = redactString(err.message !== undefined ? err.message : (err.error !== undefined ? String(err.error) : ""));
  const bits = [];
  if (err.code !== undefined) bits.push(`code=${redactString(String(err.code))}`);
  const status = err.statusCode || err.status || (err.response && err.response.status);
  if (status) bits.push(`status=${status}`);
  return `${name}: ${msg}${bits.length ? " (" + bits.join(", ") + ")" : ""}`;
}

module.exports = { redactString, redactObject, tailUid, safeError, REDACTED: R };
