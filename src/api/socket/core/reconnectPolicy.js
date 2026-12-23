"use strict";

/**
 * Reconnect / re-login pacing (pure).
 *
 * The MQTT listener used a fixed 5s gap and, after 3 failed attempts (~15 s),
 * forced a credential login - so a short network blip produced a password
 * login, one of the strongest triggers for checkpoints. This policy:
 *   1. backs off exponentially with jitter for `fastAttempts` tries,
 *   2. then drops to a slow, steady cooldown instead of giving up,
 *   3. limits credential logins to N per window.
 */

const DEFAULTS = Object.freeze({
  baseMs: 5000,
  maxMs: 120000,
  fastAttempts: 5,
  cooldownMs: 5 * 60 * 1000
});

/**
 * @param {number} attempt 1-based count of consecutive failed reconnects
 * @returns {{delayMs:number, phase:'backoff'|'cooldown', checkSession:boolean}}
 */
function nextReconnect(attempt, opts = {}, rng = Math.random) {
  const o = Object.assign({}, DEFAULTS, opts);
  const a = Math.max(1, attempt | 0);
  if (a <= o.fastAttempts) {
    const exp = Math.min(o.baseMs * Math.pow(2, a - 1), o.maxMs);
    const jitter = Math.floor(rng() * Math.min(1000, exp * 0.2));
    return { delayMs: Math.min(exp + jitter, o.maxMs), phase: "backoff", checkSession: false };
  }
  const jitter = Math.floor(rng() * o.cooldownMs * 0.1);
  // From here on, verify the session cookie (one cheap GET) before reconnecting
  // so an invalid session is detected instead of hammering the endpoint.
  return { delayMs: o.cooldownMs + jitter, phase: "cooldown", checkSession: true };
}

/** Sliding-window limiter, e.g. "at most 2 credential logins per hour". */
class AttemptLimiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.stamps = [];
  }
  _prune(now) {
    this.stamps = this.stamps.filter(t => now - t < this.windowMs);
  }
  /** Reserve one attempt. Returns false (and reserves nothing) when exhausted. */
  tryAcquire(now = Date.now()) {
    this._prune(now);
    if (this.stamps.length >= this.max) return false;
    this.stamps.push(now);
    return true;
  }
  /** ms until an attempt would be allowed (0 if allowed now). */
  retryInMs(now = Date.now()) {
    this._prune(now);
    if (this.stamps.length < this.max) return 0;
    return this.stamps[0] + this.windowMs - now;
  }
}

/**
 * One limiter per session, shared by EVERY credential-login path (performAutoLogin,
 * getSeqID re-login, ...). Default: 2 credential logins per hour
 * (config.maxCredentialLoginsPerHour to change).
 */
function getCredentialLoginLimiter(ctx, config) {
  if (!ctx._credLoginLimiter) {
    const n = Number(config && config.maxCredentialLoginsPerHour);
    ctx._credLoginLimiter = new AttemptLimiter(n > 0 ? n : 2, 60 * 60 * 1000);
  }
  return ctx._credLoginLimiter;
}

module.exports = { nextReconnect, AttemptLimiter, getCredentialLoginLimiter, DEFAULTS };
