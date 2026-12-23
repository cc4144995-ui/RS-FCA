"use strict";

/**
 * Error classification (pure). Turns the many shapes of failure in this
 * library (axios errors, parseAndCheckLogin errors, MQTT error strings,
 * enforcement signals) into one small vocabulary so callers can decide
 * "retry / re-login / stop and tell a human" without string matching.
 *
 *   verification_required  checkpoint / account notice  -> STOP, human needed
 *   login_blocked          Facebook refused the login   -> STOP, human needed
 *   auth_expired           session cookie no longer valid -> re-login (limited)
 *   rate_limited           HTTP 429                     -> back off, no retry
 *   network                DNS/TCP/TLS/timeout          -> retry with backoff
 *   server                 HTTP 5xx                     -> retry (GET / safe)
 *   client                 other 4xx                    -> do not retry
 *   parse                  response was not parseable   -> do not blind-retry
 *   unknown
 */

const { isSessionEnforcement, isTransientTransportError } = require("./sessionStatus");

const CATEGORIES = Object.freeze({
  VERIFICATION: "verification_required",
  BLOCKED: "login_blocked",
  AUTH: "auth_expired",
  RATE: "rate_limited",
  NETWORK: "network",
  SERVER: "server",
  CLIENT: "client",
  PARSE: "parse",
  UNKNOWN: "unknown"
});

function statusOf(e) {
  return Number(e?.statusCode ?? e?.status ?? e?.response?.status ?? e?.res?.status ?? 0) || 0;
}

function retryAfterOf(e) {
  const v = e?.retryAfterMs ?? e?.response?.headers?.["retry-after"];
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? (e?.retryAfterMs !== undefined ? n : n * 1000) : undefined;
}

function classifyError(e) {
  if (e && (e.category && Object.values(CATEGORIES).includes(e.category))) {
    return { category: e.category, retryable: !!e.retryable, status: statusOf(e), retryAfterMs: retryAfterOf(e), code: e.code };
  }
  if (isSessionEnforcement(e)) {
    return { category: CATEGORIES.VERIFICATION, retryable: false, status: statusOf(e), code: e?.code };
  }
  if (e?.error === "login_blocked") {
    return { category: CATEGORIES.BLOCKED, retryable: false, status: statusOf(e), code: "login_blocked" };
  }
  const status = statusOf(e);
  if (status === 429) {
    return { category: CATEGORIES.RATE, retryable: false, status, retryAfterMs: retryAfterOf(e), code: "HTTP_429" };
  }
  if (status >= 500 && status < 600) {
    return { category: CATEGORIES.SERVER, retryable: true, status, code: `HTTP_${status}` };
  }
  if (status === 401 || status === 403 || e?.error === "Not logged in." || /not logged in/i.test(String(e?.message || ""))) {
    return { category: CATEGORIES.AUTH, retryable: false, status, code: status ? `HTTP_${status}` : "NOT_LOGGED_IN" };
  }
  if (status >= 400 && status < 500) {
    return { category: CATEGORIES.CLIENT, retryable: false, status, code: `HTTP_${status}` };
  }
  if (isTransientTransportError(e)) {
    return { category: CATEGORIES.NETWORK, retryable: true, status: 0, code: e?.code };
  }
  if (e?.detail instanceof Error || /JSON\.parse error/i.test(String(e?.message || e?.error || ""))) {
    return { category: CATEGORIES.PARSE, retryable: false, status, code: "PARSE_ERROR" };
  }
  return { category: CATEGORIES.UNKNOWN, retryable: false, status, code: e?.code };
}

/** Attach the classification to an Error so downstream code does not re-derive it. */
function tagError(err) {
  try {
    const c = classifyError(err);
    err.category = c.category;
    err.retryable = c.retryable;
    if (c.retryAfterMs !== undefined && err.retryAfterMs === undefined) err.retryAfterMs = c.retryAfterMs;
  } catch (_) {}
  return err;
}

module.exports = { classifyError, tagError, CATEGORIES };
