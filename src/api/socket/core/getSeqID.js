"use strict";
/**
 * Fetches MQTT sync sequence ID from GraphQL and starts listenMqtt.
 * Handles retries and auto re-login via fca-config.json when session expires.
 * Added fb_dtsg/jazoest payload & 1357032 Object error fallback.
 */
const { getType } = require("../../../utils/format");
const { parseAndCheckLogin } = require("../../../utils/client");
const path = require("path");
const loginHelper = require("../../../../module/loginHelper");
const {
  isSessionEnforcement,
  isTransientTransportError,
  createSessionEnforcementError,
  isSessionEnforcementError
} = require("../../../utils/sessionStatus");
const { getCredentialLoginLimiter } = require("./reconnectPolicy");

function getConfig() {
  try {
    const configPath = path.join(process.cwd(), "fca-config.json");
    const fs = require("fs");
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, "utf8"));
    }
  } catch { }
  return {};
}

// Parse cookie string to array format
function parseCookieString(cookieStr) {
  if (!cookieStr || typeof cookieStr !== "string") return [];
  const cookies = [];
  const pairs = cookieStr.split(";").map(p => p.trim()).filter(Boolean);
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq > 0) {
      const key = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (key && value) {
        cookies.push({
          key,
          value,
          domain: ".facebook.com",
          path: "/"
        });
      }
    }
  }
  return cookies;
}

// Try to auto-login using API and refresh web session
async function tryAutoLogin(logger, config, ctx, defaultFuncs) {
  const email = config.credentials?.email || config.email;
  const password = config.credentials?.password || config.password;
  const twofactor = config.credentials?.twofactor || config.twofactor || null;

  if (config.autoLogin === false || config.autoLogin === "false" || !email || !password) {
    return null;
  }

  // Shared with performAutoLogin. Without a cap, "re-login succeeded but the session is still
  // bad" looped here forever: login -> getSeqID(retryCount=0) -> auth error -> login -> ...
  const limiter = getCredentialLoginLimiter(ctx, config);
  if (!limiter.tryAcquire()) {
    logger(`getSeqID: credential-login limit reached; next attempt allowed in ~${Math.ceil(limiter.retryInMs() / 60000)} min. Refresh the appstate manually.`, "error");
    return null;
  }

  logger("getSeqID: attempting auto re-login via API...", "warn");

  try {
    const result = await loginHelper.tokensViaAPI(
      email,
      password,
      twofactor,
      config.apiServer || null
    );
    if (isSessionEnforcement(result)) throw createSessionEnforcementError();
    if (isTransientTransportError(result)) {
      const error = new Error("The login service is temporarily unavailable.");
      error.code = result.code || "ERR_NETWORK";
      throw error;
    }

    if (result && result.status) {
      const normalizeCookieHeaderString = loginHelper.normalizeCookieHeaderString;
      let cookiePairs = [];

      if (typeof result.cookies === "string") {
        cookiePairs = normalizeCookieHeaderString(result.cookies);
      } 
      else if (Array.isArray(result.cookies)) {
        cookiePairs = result.cookies.map(c => {
          if (typeof c === "string") return c;
          if (c && typeof c === "object") return `${c.key || c.name}=${c.value}`;
          return null;
        }).filter(Boolean);
      }
      
      if (cookiePairs.length === 0 && result.cookie) {
        if (typeof result.cookie === "string") {
          cookiePairs = normalizeCookieHeaderString(result.cookie);
        } else if (Array.isArray(result.cookie)) {
          cookiePairs = result.cookie.map(c => {
            if (typeof c === "string") return c;
            if (c && typeof c === "object") return `${c.key || c.name}=${c.value}`;
            return null;
          }).filter(Boolean);
        }
      }

      if (cookiePairs.length > 0 || result.uid) {
        logger(`getSeqID: auto re-login successful! UID: ${result.uid}, Cookies: ${cookiePairs.length}`, "info");

        if (ctx.jar && cookiePairs.length > 0) {
          const expires = new Date(Date.now() + 31536e6).toUTCString();
          for (const kv of cookiePairs) {
            const cookieStr = `${kv}; expires=${expires}; domain=.facebook.com; path=/;`;
            try {
              if (typeof ctx.jar.setCookieSync === "function") {
                ctx.jar.setCookieSync(cookieStr, "https://www.facebook.com");
              } else if (typeof ctx.jar.setCookie === "function") {
                await ctx.jar.setCookie(cookieStr, "https://www.facebook.com");
              }
            } catch {
              logger("getSeqID: Failed to apply a session cookie to the cookie jar", "warn");
            }
          }
          logger(`getSeqID: applied ${cookiePairs.length} API cookies to jar`, "info");
        }

        logger("getSeqID: refreshing web session after API login...", "info");
        try {
          const { get } = require("../../../utils/request");
          const { saveCookies: saveWebCookies } = require("../../../utils/client");

          let webResponse = null;
          let htmlContent = "";
          let lastTransportError = null;
          const htmlUID = body => {
            const s = typeof body === "string" ? body : String(body ?? "");
            return s.match(/"USER_ID"\s*:\s*"(\d+)"/)?.[1] || s.match(/\["CurrentUserInitialData",\[\],\{.*?"USER_ID":"(\d+)".*?\},\d+\]/)?.[1];
          };
          const isValidUID = uid => uid && uid !== "0" && /^\d+$/.test(uid) && parseInt(uid, 10) > 0;
          const urlsToTry = ["https://m.facebook.com/", "https://www.facebook.com/"];

          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const urlToUse = attempt === 0 ? urlsToTry[0] : urlsToTry[attempt % urlsToTry.length];
              logger(`getSeqID: Refreshing ${urlToUse} (attempt ${attempt + 1}/3)...`, "info");
              
              webResponse = await get(urlToUse, ctx.jar, null, ctx.globalOptions, ctx);
              if (isSessionEnforcement(webResponse)) throw createSessionEnforcementError();
              lastTransportError = null;
              if (webResponse && webResponse.data) {
                await saveWebCookies(ctx.jar)(webResponse);
                htmlContent = typeof webResponse.data === "string" ? webResponse.data : String(webResponse.data || "");
                
                const htmlUserID = htmlUID(htmlContent);
                if (isValidUID(htmlUserID)) {
                  logger(`getSeqID: Found valid USER_ID in HTML from ${urlToUse}: ${htmlUserID}`, "info");
                  break;
                } else if (attempt < 2) {
                  logger(`getSeqID: No valid USER_ID in HTML from ${urlToUse} (attempt ${attempt + 1}/3), retrying...`, "warn");
                  await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
                }
              }
            } catch (refreshErr) {
              if (isSessionEnforcementError(refreshErr)) throw refreshErr;
              if (isTransientTransportError(refreshErr)) lastTransportError = refreshErr;
              logger(`getSeqID: Error refreshing session (attempt ${attempt + 1}/3): ${refreshErr && refreshErr.message ? refreshErr.message : String(refreshErr)}`, "warn");
              if (attempt < 2) {
                await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
              }
            }
          }

          if (lastTransportError && !isValidUID(htmlUID(htmlContent))) throw lastTransportError;

          if (webResponse && webResponse.data) {
            const updatedCookies = await ctx.jar.getCookies("https://www.facebook.com");
            logger(`getSeqID: refreshed session, now have ${updatedCookies.length} web cookies`, "info");
            
            const htmlUserID = htmlUID(htmlContent);
            if (!isValidUID(htmlUserID)) {
              logger("getSeqID: WARNING - HTML does not show valid USER_ID after refresh. Session may not be fully established.", "warn");
            }
            
            if (ctx) {
              ctx.loggedIn = true;
              if (isValidUID(htmlUserID)) {
                ctx.userID = htmlUserID;
                logger(`getSeqID: Updated ctx.userID from HTML: ${htmlUserID}`, "info");
              } else if (result.uid && isValidUID(result.uid)) {
                ctx.userID = result.uid;
                logger(`getSeqID: Updated ctx.userID from API: ${result.uid}`, "info");
              }
            }
          } else {
            logger("getSeqID: Failed to refresh web session after API login", "error");
          }
        } catch (refreshErr) {
          if (isSessionEnforcementError(refreshErr) || isTransientTransportError(refreshErr)) throw refreshErr;
          logger(`getSeqID: web session refresh failed - ${refreshErr && refreshErr.message ? refreshErr.message : String(refreshErr)}`, "warn");
        }

        return { ...result, cookies: parseCookieString(result.cookies || result.cookie) };
      }
    }

    logger(`getSeqID: auto re-login failed - ${result && result.message ? result.message : "unknown error"}`, "error");
  } catch (loginErr) {
    if (isSessionEnforcementError(loginErr) || isTransientTransportError(loginErr)) throw loginErr;
    logger(`getSeqID: auto re-login error - ${loginErr && loginErr.message ? loginErr.message : String(loginErr)}`, "error");
  }

  return null;
}

module.exports = function createGetSeqID(deps) {
  const { listenMqtt, logger, emitAuth } = deps;

  return function getSeqID(defaultFuncs, api, ctx, globalCallback, form, retryCount = 0) {
    const MAX_RETRIES = 3;
    const RETRY_DELAY = 2000;
    if (ctx._sessionEnforcement) {
      if (ctx._ending) return;
      return emitAuth(
        ctx,
        api,
        globalCallback,
        "verification_required",
        "Facebook requires manual account review; automatic login and reconnect stopped."
      );
    }
    if (ctx._ending) return;
    ctx.t_mqttCalled = false;

    // Ensure essential tokens are injected into GraphQL Batch Payload
    if (!form) {
      form = {
        av: ctx.globalOptions.pageID || ctx.userID,
        fb_dtsg: ctx.fb_dtsg,
        jazoest: ctx.jazoest,
        queries: JSON.stringify({
          o0: {
            doc_id: "3336396659757871",
            query_params: {
              limit: 1,
              before: null,
              tags: ["INBOX", "PENDING", "OTHER"],
              includeDeliveryReceipts: false,
              includeSeqID: true
            }
          }
        })
      };
    } else {
      if (!form.fb_dtsg && ctx.fb_dtsg) form.fb_dtsg = ctx.fb_dtsg;
      if (!form.jazoest && ctx.jazoest) form.jazoest = ctx.jazoest;
    }

    return defaultFuncs
      .post("https://www.facebook.com/api/graphqlbatch/", ctx.jar, form)
      .then(parseAndCheckLogin(ctx, defaultFuncs))
      .then(async resData => {
        if (isSessionEnforcement(resData)) {
          if (ctx._ending) return;
          return emitAuth(
            ctx,
            api,
            globalCallback,
            "verification_required",
            "Facebook requires manual account review; automatic login and reconnect stopped."
          );
        }
        if (ctx._sessionEnforcement) {
          if (ctx._ending) return;
          return emitAuth(
            ctx,
            api,
            globalCallback,
            "verification_required",
            "Facebook requires manual account review; automatic login and reconnect stopped."
          );
        }
        if (ctx._ending) return;

        // Safe check for non-array responses (such as Error Objects from FB)
        if (getType(resData) !== "Array") {
          logger(`getSeqID: Response is not Array, received: ${getType(resData)}`, "warn");

          // Handle Facebook GraphQL 1357032 or transient error responses without triggering re-login
          if (resData && typeof resData === "object") {
            const errCode = resData.error || resData.errorCode;
            const errorMsg = resData.errorSummary || resData.message || "";

            if (errCode === 1357032 || /Something Went Wrong/i.test(errorMsg)) {
              logger("getSeqID: FB returned error 1357032. Using fallback seqID and continuing to MQTT.", "warn");
              ctx.lastSeqId = ctx.lastSeqId || "0";
              if (!ctx._ending && !ctx._sessionEnforcement) {
                listenMqtt(defaultFuncs, api, ctx, globalCallback);
              }
              return;
            }

            if (/Not logged in|login|blocked|401|403|checkpoint/i.test(errorMsg)) {
              throw { error: "Not logged in", originalResponse: resData };
            }
          }

          // Fallback if it's an unrecognized object
          ctx.lastSeqId = ctx.lastSeqId || "0";
          if (!ctx._ending && !ctx._sessionEnforcement) {
            listenMqtt(defaultFuncs, api, ctx, globalCallback);
          }
          return;
        }

        if (!Array.isArray(resData) || !resData.length) return;
        const lastRes = resData[resData.length - 1];
        if (lastRes && lastRes.successful_results === 0) return;

        const syncSeqId = resData[0]?.o0?.data?.viewer?.message_threads?.sync_sequence_id;
        if (syncSeqId) {
          ctx.lastSeqId = syncSeqId;
          logger("mqtt getSeqID ok -> listenMqtt()", "info");
        } else {
          ctx.lastSeqId = ctx.lastSeqId || "0";
          logger("getSeqID: sync_sequence_id not found, fallback lastSeqId=" + ctx.lastSeqId, "warn");
        }
        if (!ctx._ending && !ctx._sessionEnforcement) {
          listenMqtt(defaultFuncs, api, ctx, globalCallback);
        }
      })
      .catch(async err => {
        if (
          isSessionEnforcementError(err) ||
          isSessionEnforcement(err) ||
          isSessionEnforcement(err && err.originalResponse) ||
          isSessionEnforcement(err && err.response)
        ) {
          if (ctx._ending) return;
          return emitAuth(
            ctx,
            api,
            globalCallback,
            "verification_required",
            "Facebook requires manual account review; automatic login and reconnect stopped."
          );
        }
        if (ctx._sessionEnforcement || ctx._ending) return;

        const detail = (err && err.detail && err.detail.message) ? ` | detail=${err.detail.message}` : "";
        const msg = ((err && err.error) || (err && err.message) || String(err || "")) + detail;

        const isAuthError = /Not logged in|no sync_sequence_id found|blocked the login|\b(?:401|403)\b/i.test(msg);
        const netCode = err?.code || err?.originalError?.code || "";
        const isNetworkError = !isAuthError && (
          /timeout|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network error|socket hang up/i.test(msg) ||
          /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|UND_ERR_CONNECT_TIMEOUT/.test(netCode)
        );

        if (isNetworkError) {
          if (retryCount < MAX_RETRIES) {
            const delay = RETRY_DELAY * (retryCount + 1);
            logger(`getSeqID: network error, retry ${retryCount + 1}/${MAX_RETRIES} after ${delay}ms... (${msg})`, "warn");
            await new Promise(resolve => setTimeout(resolve, delay));
            if (ctx._sessionEnforcement || ctx._ending) return;
            return getSeqID(defaultFuncs, api, ctx, globalCallback, form, retryCount + 1);
          }
          logger(`getSeqID: network error persisted after ${MAX_RETRIES} retries, giving up for now: ${msg}`, "error");
          // throw instead of silently returning undefined -
          // a bare return here made the caller think this call SUCCEEDED.
          const giveUpErr = new Error(`getSeqID network error persisted after ${MAX_RETRIES} retries: ${msg}`);
          giveUpErr.error = msg;
          giveUpErr.isNetworkError = true;
          throw giveUpErr;
        }

        if (isAuthError) {
          if (retryCount < MAX_RETRIES) {
            const delay = RETRY_DELAY * (retryCount + 1);
            logger(`getSeqID: retry ${retryCount + 1}/${MAX_RETRIES} after ${delay}ms... (error: ${msg})`, "warn");
            await new Promise(resolve => setTimeout(resolve, delay));
            if (ctx._sessionEnforcement || ctx._ending) return;
            
            if (retryCount === 0 && ctx.loggedIn) {
              try {
                logger("getSeqID: refreshing session before retry...", "info");
                const { get } = require("../../../utils/request");
                const { saveCookies } = require("../../../utils/client");
                const refreshed = await get("https://www.facebook.com/", ctx.jar, null, ctx.globalOptions, ctx);
                if (isSessionEnforcement(refreshed)) {
                  return emitAuth(
                    ctx,
                    api,
                    globalCallback,
                    "verification_required",
                    "Facebook requires manual account review; automatic login and reconnect stopped."
                  );
                }
                await saveCookies(ctx.jar)(refreshed);
              } catch (refreshErr) {
                if (isSessionEnforcementError(refreshErr) || isSessionEnforcement(refreshErr)) {
                  return emitAuth(
                    ctx,
                    api,
                    globalCallback,
                    "verification_required",
                    "Facebook requires manual account review; automatic login and reconnect stopped."
                  );
                }
                logger(`getSeqID: session refresh failed: ${refreshErr && refreshErr.message ? refreshErr.message : String(refreshErr)}`, "warn");
              }
            }
            
            return getSeqID(defaultFuncs, api, ctx, globalCallback, form, retryCount + 1);
          }

          if (ctx._sessionEnforcement || ctx._ending) return;
          logger("getSeqID: all retries failed, attempting auto re-login...", "warn");
          const config = getConfig();
          const loginResult = await tryAutoLogin(logger, config, ctx, defaultFuncs);

          if (ctx._sessionEnforcement || ctx._ending) return;
          if (loginResult) {
            logger("getSeqID: retrying with new session...", "info");
            await new Promise(resolve => setTimeout(resolve, 3000));
            return getSeqID(defaultFuncs, api, ctx, globalCallback, form, 0);
          }

          if (/blocked/i.test(msg)) {
            return emitAuth(ctx, api, globalCallback, "login_blocked", msg);
          }
          if (/Not logged in/i.test(msg)) {
            return emitAuth(ctx, api, globalCallback, "not_logged_in", msg);
          }
        }

        logger(`getSeqID error: ${msg}`, "error");
        return emitAuth(ctx, api, globalCallback, "auth_error", msg);
      });
  };
};
