"use strict";

const { getAppState } = require("../../utils/cookies");
const { tailUid } = require("../../utils/redact");

const KEY_COOKIES = ["c_user", "xs", "datr", "sb", "fr"];

/**
 * api.getSessionDiagnostics() - a safe-to-paste snapshot of the session's health.
 * Contains NO cookie values, tokens or credentials: only presence flags, counts, expiry
 * times and connection state. Attach it to bug reports instead of an appstate.
 */
module.exports = function (defaultFuncs, api, ctx) {
  return function getSessionDiagnostics() {
    let cookies = [];
    try {
      cookies = getAppState(ctx.jar);
    } catch (_) { /* jar not ready */ }

    const now = Date.now();
    const present = {};
    for (const k of KEY_COOKIES) present[k] = cookies.some(c => c.key === k && !!c.value);

    let persistent = 0;
    let expired = 0;
    let soonest = null;
    let xsExpiresAt = null;
    for (const c of cookies) {
      const t = c.expires && c.expires !== "Infinity" ? new Date(c.expires).getTime() : NaN;
      if (!Number.isFinite(t)) continue;
      persistent++;
      if (t <= now) expired++;
      if (!soonest || t < soonest.t) soonest = { name: c.key, t };
      if (c.key === "xs") xsExpiresAt = new Date(t).toISOString();
    }

    const limiter = ctx._credLoginLimiter;
    const mqtt = ctx.mqttClient;
    const last = ctx._lastError;

    let version = null;
    try { version = require("../../../package.json").version; } catch (_) { }

    return {
      generatedAt: new Date(now).toISOString(),
      library: { name: "fca-rm", version },
      node: process.version,
      account: { uid: tailUid(ctx.userID), loggedIn: !!ctx.loggedIn },
      cookies: {
        total: cookies.length,
        present,
        persistent,
        session: cookies.length - persistent,
        expired,
        xsExpiresAt,
        soonestExpiry: soonest ? { name: soonest.name, at: new Date(soonest.t).toISOString() } : null
      },
      session: {
        ending: !!ctx._ending,
        manualActionRequired: !!ctx._sessionEnforcement,
        autoLoginInProgress: !!ctx._autoLoginPromise,
        credentialLoginsLastHour: limiter ? limiter.stamps.length : 0,
        credentialLoginRetryInMs: limiter ? limiter.retryInMs() : 0
      },
      mqtt: {
        connected: !!(mqtt && mqtt.connected),
        reconnectAttempts: ctx._reconnectAttempts || 0,
        reconnectScheduled: !!ctx._reconnectTimer,
        lastSyncAt: ctx._lastTmsAt ? new Date(ctx._lastTmsAt).toISOString() : null,
        protocol: {
          pubackFlagsNormalized: ctx._mqttProto ? ctx._mqttProto.pubackFlagsNormalized : 0,
          lastPubackFlags: ctx._mqttProto ? ctx._mqttProto.lastPubackFlags : null,
          framingLost: ctx._mqttProto ? ctx._mqttProto.framingLost : 0
        }
      },
      lastError: last
        ? { category: last.category, code: last.code, status: last.status, at: new Date(last.at).toISOString() }
        : null
    };
  };
};
