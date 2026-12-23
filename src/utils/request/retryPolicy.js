"use strict";

/**
 * HTTP retry policy (pure).
 *
 * Rules, and why:
 *  - 429: never auto-retry. Retrying a rate limit is how an account gets
 *    flagged. Surface it (with Retry-After) and let the caller back off.
 *  - 5xx on GET/HEAD: retry with exponential backoff (idempotent).
 *  - 5xx on POST: retry ONLY on 503 (the server says it did not process it).
 *    500/502/504 may have been processed already; replaying a "send message"
 *    POST would duplicate it.
 *  - multipart (uploads): never replay - the body is a consumed stream.
 */

const MAX_RETRY_AFTER_MS = 5 * 60 * 1000;

/** Retry-After is either delta-seconds or an HTTP date. Returns ms or undefined. */
function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim();
  let ms;
  if (/^\d+(\.\d+)?$/.test(s)) ms = Number(s) * 1000;
  else {
    const t = Date.parse(s);
    if (!Number.isFinite(t)) return undefined;
    ms = t - now;
  }
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

function backoffMs(retryCount, rng = Math.random) {
  const base = retryCount === 0 ? 1500 : 1000 * Math.pow(2, retryCount);
  return Math.min(base + Math.floor(rng() * 200), 10000);
}

/**
 * @returns {{retry:boolean, delayMs:number, reason:string}}
 */
function decideRetry({ method, status, retryCount = 0, isMultipart = false, maxRetries = 5, retryAfterMs, rng = Math.random }) {
  const m = String(method || "GET").toUpperCase();
  if (status === 429) {
    return { retry: false, delayMs: retryAfterMs !== undefined ? retryAfterMs : 60000, reason: "rate_limited" };
  }
  if (!(status >= 500 && status < 600)) {
    return { retry: false, delayMs: 0, reason: "not_retryable_status" };
  }
  if (retryCount >= maxRetries) {
    return { retry: false, delayMs: 0, reason: "max_retries" };
  }
  if (isMultipart) {
    return { retry: false, delayMs: 0, reason: "multipart_not_replayable" };
  }
  const idempotent = m === "GET" || m === "HEAD";
  if (!idempotent && status !== 503) {
    return { retry: false, delayMs: 0, reason: "non_idempotent" };
  }
  const delay = status === 503 && retryAfterMs !== undefined
    ? Math.min(retryAfterMs, 30000)
    : backoffMs(retryCount, rng);
  return { retry: true, delayMs: delay, reason: "server_error" };
}

module.exports = { decideRetry, parseRetryAfter, backoffMs, MAX_RETRY_AFTER_MS };
