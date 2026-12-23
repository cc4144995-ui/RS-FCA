"use strict";

const logger = require("../../../func/logger");
const { makeParsable } = require("./textUtils");
const { delay, createEmit, headerOf, buildUrl, formatCookie } = require("./helpers");
const { createMaybeAutoLogin } = require("./autoLogin");
const { decideRetry, parseRetryAfter } = require("../request/retryPolicy");
const { tagError, CATEGORIES } = require("../errorClassifier");

// Classify an error, remember it for diagnostics (api.getSessionDiagnostics), and return it.
function track(ctx, err, category) {
  try {
    if (category) {
      err.category = category;
      err.retryable = false;
    } else {
      tagError(err);
    }
    if (ctx) {
      ctx._lastError = {
        category: err.category,
        code: err.code || err.error || null,
        status: err.statusCode || 0,
        at: Date.now()
      };
    }
  } catch (_) { /* never let diagnostics break a request */ }
  return err;
}

/**
 * Trả về hàm async (res) => parsed | throw.
 * Xử lý: retry 5xx, parse JSON, redirect, cookie/DTSG, checkpoint và auto login.
 */
function parseAndCheckLogin(ctx, http, retryCount = 0) {
  const emit = createEmit(ctx);
  const helpers = { buildUrl, headerOf, formatCookie };
  const maybeAutoLogin = createMaybeAutoLogin(ctx, http, helpers, emit, parseAndCheckLogin);

  return async function handleResponse(res) {
    const status = res?.status ?? 0;

    const reqMethod = String(res?.config?.method || "GET").toUpperCase();
    const reqCtype = String(headerOf(res?.config?.headers, "content-type") || "").toLowerCase();
    const isMultipart = reqCtype.includes("multipart/form-data");
    const retryAfterMs = parseRetryAfter(headerOf(res?.headers, "retry-after"));

    // 429: do NOT retry. Hammering a rate limit is a fast way to get an account restricted.
    if (status === 429) {
      const url = buildUrl(res?.config);
      const err = new Error(
        `Rate limited by Facebook (HTTP 429) on [${reqMethod}] ${url || "(no url)"}. Not retried automatically` +
          (retryAfterMs !== undefined ? `; Retry-After ${Math.ceil(retryAfterMs / 1000)}s.` : ".")
      );
      err.statusCode = 429;
      err.retryAfterMs = retryAfterMs;
      err.res = res?.data;
      err.error = "rate_limited";
      logger(`parseAndCheckLogin: [${reqMethod}] ${url || "(no url)"} -> 429 rate limited, not retrying`, "warn");
      emit("rateLimit", { status, url, method: reqMethod, retryAfterMs });
      throw track(ctx, err, CATEGORIES.RATE);
    }

    // 5xx: retry only when it is safe (see request/retryPolicy.js).
    if (status >= 500 && status < 600) {
      const decision = decideRetry({
        method: reqMethod,
        status,
        retryCount,
        isMultipart,
        maxRetries: 5,
        retryAfterMs
      });
      if (!decision.retry) {
        const maxed = decision.reason === "max_retries";
        const msg = maxed
          ? "Request retry failed. Check the `res` and `statusCode` property on this error."
          : `Request failed with status ${status} and was not retried (${decision.reason}). Check the \`res\` and \`statusCode\` property on this error.`;
        const err = new Error(msg);
        err.statusCode = status;
        err.res = res?.data;
        err.error = msg;
        err.retryDecision = decision.reason;
        logger(
          maxed
            ? `parseAndCheckLogin: Max retries (5) reached for status ${status}`
            : `parseAndCheckLogin: [${reqMethod}] status ${status} not retried (${decision.reason})`,
          maxed ? "error" : "warn"
        );
        throw track(ctx, err);
      }
      const url = buildUrl(res?.config);
      logger(
        `parseAndCheckLogin: [${reqMethod}] ${url || "(no url)"} -> Retrying request (attempt ${
          retryCount + 1
        }/5) after ${decision.delayMs}ms for status ${status}`,
        "warn"
      );
      await delay(decision.delayMs);
      const params = res?.config?.params;
      const nextRetry = retryCount + 1;
      try {
        // GET, or a POST that got 503 (not processed). The serialised body is replayed as-is.
        const newData =
          reqMethod === "GET"
            ? await http.get(url, ctx.jar, params || null, ctx.globalOptions, ctx)
            : await http.post(url, ctx.jar, res?.config?.data, ctx.globalOptions, ctx);
        return await parseAndCheckLogin(ctx, http, nextRetry)(newData);
      } catch (retryErr) {
        if (
          retryErr?.code === "ERR_INVALID_CHAR" ||
          (retryErr?.message && retryErr.message.includes("Invalid character in header"))
        ) {
          logger(
            `parseAndCheckLogin: Invalid header detected, aborting retry. Error: ${retryErr.message}`,
            "error"
          );
          const err = new Error("Invalid header content detected. Request aborted to prevent crash.");
          err.error = "Invalid header content";
          err.statusCode = status;
          err.res = res?.data;
          err.originalError = retryErr;
          throw track(ctx, err);
        }
        // The retry itself failed (network error after its own backoff, or a deeper 5xx
        // exhaustion). Propagate it - re-handling the stale response here used to multiply
        // requests (up to 5 x 3 attempts for a single call).
        throw track(ctx, retryErr);
      }
    }

    if (status === 404) {
      const url = buildUrl(res?.config);
      const method = String(res?.config?.method || "GET").toUpperCase();
      const err = new Error(
        `parseAndCheckLogin got status code: 404. [${method}] ${url || "(no url)"} was not found - the endpoint may have changed or been removed by Facebook.`
      );
      err.statusCode = 404;
      err.res = res?.data;
      logger(
        `parseAndCheckLogin: [${method}] ${url || "(no url)"} -> 404 Not Found`,
        "error"
      );
      throw track(ctx, err);
    }
    if (status !== 200) {
      const err = new Error(
        "parseAndCheckLogin got status code: " +
          status +
          ". Bailing out of trying to parse response."
      );
      err.statusCode = status;
      err.res = res?.data;
      throw track(ctx, err);
    }

    const resBodyRaw = res?.data;
    const body = typeof resBodyRaw === "string" ? makeParsable(resBodyRaw) : resBodyRaw;
    let parsed;
    try {
      parsed = typeof body === "object" && body !== null ? body : JSON.parse(body);
    } catch (e) {
      const err = new Error("JSON.parse error. Check the `detail` property on this error.");
      err.error = "JSON.parse error. Check the `detail` property on this error.";
      err.detail = e;
      err.res = resBodyRaw;
      throw track(ctx, err, CATEGORIES.PARSE);
    }

    const method = String(res?.config?.method || "GET").toUpperCase();
    if (parsed?.redirect && method === "GET") {
      const redirectRes = await http.get(parsed.redirect, ctx.jar, null, ctx.globalOptions, ctx);
      return await parseAndCheckLogin(ctx, http)(redirectRes);
    }

    // Cookie từ jsmods
    if (
      parsed?.jsmods &&
      parsed.jsmods.require &&
      Array.isArray(parsed.jsmods.require[0]) &&
      parsed.jsmods.require[0][0] === "Cookie"
    ) {
      parsed.jsmods.require[0][3][0] = String(parsed.jsmods.require[0][3][0] || "").replace(
        "_js_",
        ""
      );
      const requireCookie = parsed.jsmods.require[0][3];
      await ctx.jar.setCookie(
        formatCookie(requireCookie, "facebook"),
        "https://www.facebook.com"
      );
      await ctx.jar.setCookie(
        formatCookie(requireCookie, "messenger"),
        "https://www.messenger.com"
      );
    }

    // DTSG token
    if (parsed?.jsmods && Array.isArray(parsed.jsmods.require)) {
      for (const item of parsed.jsmods.require) {
        if (item[0] === "DTSG" && item[1] === "setToken") {
          ctx.fb_dtsg = item[3][0];
          ctx.ttstamp = "2";
          for (let j = 0; j < ctx.fb_dtsg.length; j++) ctx.ttstamp += ctx.fb_dtsg.charCodeAt(j);
          break;
        }
      }
    }

    if (parsed?.error === 1357001) {
      const err = new Error("Facebook blocked the login");
      err.error = "login_blocked";
      err.res = parsed;
      emit("loginBlocked", { res: parsed });
      throw track(ctx, err, CATEGORIES.BLOCKED);
    }

    const resData = parsed;
    const resStr = JSON.stringify(resData);

    if (
      resStr.includes("XCheckpointFBScrapingWarningController") ||
      resStr.includes("601051028565049")
    ) {
      emit("checkpoint", { type: "scraping_warning", res: resData });
      return await maybeAutoLogin(resData, res?.config);
    }
    if (
      resStr.includes("https://www.facebook.com/login.php?") ||
      String(parsed?.redirect || "").includes("login.php?")
    ) {
      return await maybeAutoLogin(resData, res?.config);
    }
    if (resStr.includes("1501092823525282")) {
      logger("Bot checkpoint 282 detected, please check the account!", "error");
      const err = new Error("Checkpoint 282 detected");
      err.error = "checkpoint_282";
      err.res = resData;
      emit("checkpoint", { type: "282", res: resData });
      emit("checkpoint_282", { res: resData });
      throw track(ctx, err, CATEGORIES.VERIFICATION);
    }
    if (resStr.includes("828281030927956")) {
      logger("Bot checkpoint 956 detected, please check the account!", "error");
      const err = new Error("Checkpoint 956 detected");
      err.error = "checkpoint_956";
      err.res = resData;
      emit("checkpoint", { type: "956", res: resData });
      emit("checkpoint_956", { res: resData });
      throw track(ctx, err, CATEGORIES.VERIFICATION);
    }

    return parsed;
  };
}

module.exports = {
  parseAndCheckLogin
};
