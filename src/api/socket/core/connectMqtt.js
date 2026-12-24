"use strict";
/**
 * MQTT/WebSocket listener for Facebook Messenger real-time events.
 * Connects to edge-chat.facebook.com, subscribes to topics, parses deltas and typing/presence.
 */
const { formatID } = require("../../../utils/format");
const { getSessionIdentity } = require("../../../utils/clientIdentity");
const { isSessionEnforcement, isSessionEnforcementError, isTransientTransportError } = require("../../../utils/sessionStatus");
const { nextReconnect } = require("./reconnectPolicy");

const DEFAULT_RECONNECT_DELAY_MS = 5000;
const MAX_RECONNECT_DELAY_MS = 120000;
const MAX_RECONNECT_ATTEMPTS = 5; // fast (exponential-backoff) attempts before the slow cooldown phase
const RECONNECT_COOLDOWN_MS = 5 * 60 * 1000; // slow phase: one attempt per cooldown, never give up permanently
const T_MS_WAIT_TIMEOUT_MS = 15000;
let versionsLogged = false; // log the mqtt library versions once per process

module.exports = function createListenMqtt(deps) {
  const { WebSocket, mqtt, HttpsProxyAgent, buildStream, buildProxy,
    topics, parseDelta, getTaskResponseData, logger, emitAuth
  } = deps;

  return function listenMqtt(defaultFuncs, api, ctx, globalCallback) {
    if (ctx._ending || ctx._sessionEnforcement) {
      logger("mqtt connect skipped - session is stopped or requires manual review", "warn");
      return;
    }

    // Reconnect pacing (see ./reconnectPolicy.js).
    //  - fast phase: exponential backoff with jitter (5s, 10s, 20s ...)
    //  - then a slow cooldown phase (default 5 min) that first CHECKS the session cookie with one
    //    cheap request, so a dead session is detected without hammering the edge endpoint.
    //  A credential login happens only when that check proves the cookie session is invalid
    //  (performAutoLogin), never merely because the network was down for a few seconds. The old
    //  code forced a password login after 3 failed reconnects (~15 s).
    function scheduleReconnect() {
      if (ctx._stoppedForLogin) return;
      if (ctx._reconnectTimer) {
        logger("mqtt reconnect already scheduled", "warn");
        return; // debounce
      }
      if (ctx._ending) {
        // Confirmed logout/checkpoint/blocked-login: emitAuth() sets ctx._ending = true first,
        // so we never auto-reconnect after a confirmed auth failure.
        logger("mqtt reconnect skipped - ending", "warn");
        return;
      }
      ctx._reconnectAttempts = (ctx._reconnectAttempts || 0) + 1;
      const opt = ctx._mqttOpt || {};
      const plan = nextReconnect(ctx._reconnectAttempts, {
        baseMs: opt.reconnectDelayMs || DEFAULT_RECONNECT_DELAY_MS,
        maxMs: MAX_RECONNECT_DELAY_MS,
        fastAttempts: Number(opt.maxReconnectAttempts) > 0 ? Number(opt.maxReconnectAttempts) : MAX_RECONNECT_ATTEMPTS,
        cooldownMs: Number(opt.reconnectCooldownMs) > 0 ? Number(opt.reconnectCooldownMs) : RECONNECT_COOLDOWN_MS
      });
      logger(
        `mqtt reconnect #${ctx._reconnectAttempts} (${plan.phase}) in ${Math.round(plan.delayMs / 1000)}s`,
        "warn"
      );
      ctx._reconnectTimer = setTimeout(async () => {
        ctx._reconnectTimer = null;
        if (ctx._ending) return;
        if (plan.checkSession && typeof ctx.performAutoLogin === "function") {
          let ok = false;
          let transient = false;
          try {
            ok = await ctx.performAutoLogin();
          } catch (loginErr) {
            if (isSessionEnforcementError(loginErr)) {
              return emitAuth(
                ctx, api, globalCallback, "verification_required",
                "Facebook requires manual account review; automatic reconnect stopped."
              );
            }
            if (isTransientTransportError(loginErr)) {
              transient = true;
            } else {
              logger(`mqtt session check failed: ${loginErr && loginErr.message ? loginErr.message : String(loginErr)}`, "error");
            }
          }
          if (ctx._ending) return;
          if (transient) {
            logger("mqtt session check could not reach Facebook (network); staying in cooldown", "warn");
            scheduleReconnect();
            return;
          }
          if (!ok) {
            ctx._stoppedForLogin = true;
            ctx._ending = true;
            try {
              if (ctx.mqttClient) ctx.mqttClient.end(true);
            } catch (_) { }
            logger("mqtt stopped: the cookie session is invalid and an automatic re-login is not available (disabled, no credentials, or hourly limit reached). Refresh the appstate and restart the bot.", "error");
            globalCallback({ type: "stop_listen", error: "Session invalid; automatic re-login unavailable" }, null);
            return;
          }
          ctx._stoppedForLogin = false;
        }
        listenMqtt(defaultFuncs, api, ctx, globalCallback);
      }, plan.delayMs);
    }
    function isEndingLikeError(msg) {
      return /No subscription existed|client disconnecting|socket hang up|ECONNRESET/i.test(msg || "");
    }

    // Ensure only one MQTT connection exists for this session, and that any
    // previous connection is fully closed (listeners removed, socket ended)
    // before a new one is opened. Without this, a reconnect racing with a
    // still-live prior connection could leave two live sockets publishing/
    // subscribing under the same session, which looks like an invalid/
    // duplicate session to the server.
    if (ctx.mqttClient) {
      try {
        ctx.mqttClient.removeAllListeners();
        if (ctx.mqttClient.connected) ctx.mqttClient.end(true);
      } catch (_) { }
      ctx.mqttClient = undefined;
    }

    // Resolve the identity ONCE per session (cached on ctx) so MQTT and HTTP
    // never disagree about User-Agent / Accept-Language mid-session.
    const identity = getSessionIdentity(ctx);

    const chatOn = ctx.globalOptions.online;
    const sessionID = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER) + 1;
    const username = {
      u: ctx.userID, s: sessionID, chat_on: chatOn, fg: false, d: ctx.clientId,
      ct: "websocket", aid: 219994525426954, aids: null, mqtt_sid: "",
      cp: 3, ecp: 10, st: [], pm: [], dc: "", no_auto_fg: true, gas: null, pack: [], p: null, php_override: ""
    };

    const cookies = api.getCookies();
    let host;
    if (ctx.mqttEndpoint) host = `${ctx.mqttEndpoint}&sid=${sessionID}&cid=${ctx.clientId}`;
    else if (ctx.region) host = `wss://edge-chat.facebook.com/chat?region=${ctx.region.toLowerCase()}&sid=${sessionID}&cid=${ctx.clientId}`;
    else host = `wss://edge-chat.facebook.com/chat?sid=${sessionID}&cid=${ctx.clientId}`;

    const options = {
      clientId: "mqttwsclient",
      protocolId: "MQIsdp",
      protocolVersion: 3,
      username: JSON.stringify(username),
      clean: true,
      wsOptions: {
        headers: {
          Cookie: cookies,
          Origin: "https://www.facebook.com",
          "User-Agent": identity.userAgent,
          Referer: "https://www.facebook.com/",
          Host: "edge-chat.facebook.com",
          Connection: "Upgrade",
          Pragma: "no-cache",
          "Cache-Control": "no-cache",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Accept-Encoding": "gzip, deflate, br",
          // Must match the Accept-Language used for HTTP requests in this same
          // session (src/utils/headers.js) - it previously hard-coded "vi,en;q=0.9"
          // here while HTTP requests defaulted to "en-US,en;q=0.9,vi;q=0.8",
          // which is a contradictory-client signal between the two channels.
          "Accept-Language": identity.acceptLanguage,
          "Sec-WebSocket-Extensions": "permessage-deflate; client_max_window_bits"
        },
        origin: "https://www.facebook.com",
        protocolVersion: 13,
        binaryType: "arraybuffer"
      },
      keepalive: 60,
      reschedulePings: true,
      reconnectPeriod: 0,
      connectTimeout: 12000
    };
    if (ctx.globalOptions.proxy !== undefined) {
      const agent = new HttpsProxyAgent(ctx.globalOptions.proxy);
      options.wsOptions.agent = agent;
    }

    // Protocol tolerance + evidence. Facebook's edge server sends PUBACK packets whose reserved
    // header flag bits are not 0; strict mqtt-packet versions reject them and mqtt.js closes the
    // connection, so the bot reconnects into the same failure forever. buildStream normalises
    // them (flagSanitizer.js) and reports what it saw here.
    const proto = (ctx._mqttProto = ctx._mqttProto || { pubackFlagsNormalized: 0, lastPubackFlags: null, framingLost: 0 });
    const protoHooks = {
      normalizePuback: (ctx._mqttOpt || {}).normalizePubackFlags !== false,
      onPubackNormalized(info) {
        proto.pubackFlagsNormalized++;
        proto.lastPubackFlags = info.flags;
        if (proto.pubackFlagsNormalized === 1 || proto.pubackFlagsNormalized % 200 === 0) {
          logger(
            `mqtt: server PUBACK header byte 0x${info.header.toString(16)} has non-zero flag bits (0x${info.flags.toString(16)}); ` +
              `normalised so the MQTT library accepts it (#${proto.pubackFlagsNormalized} on this process)`,
            "warn"
          );
        }
      },
      onFramingLost(info) {
        proto.framingLost++;
        logger(
          `mqtt: byte-stream framing lost at offset ${info.offset} (unexpected byte 0x${info.byte.toString(16)} after ${info.packets} packets). ` +
            `This is NOT the PUBACK-flags case; the connection is out of step.`,
          "error"
        );
      }
    };
    if (!versionsLogged) {
      versionsLogged = true;
      const v = name => { try { return require(`${name}/package.json`).version; } catch (_) { return "?"; } };
      logger(`mqtt libraries: mqtt@${v("mqtt")} mqtt-packet@${v("mqtt-packet")}`, "info");
    }

    ctx.mqttClient = new mqtt.Client(
      () => buildStream(options, new WebSocket(host, options.wsOptions), buildProxy(), protoHooks),
      options
    );
    const mqttClient = ctx.mqttClient;

    mqttClient.on("error", function (err) {
      const msg = String(err && err.message ? err.message : err || "");
      if ((ctx._ending || ctx._cycling) && /No subscription existed|client disconnecting/i.test(msg)) {
        logger(`mqtt expected during shutdown: ${msg}`, "info");
        return;
      }

      if (/Invalid header flag bits|must be 0x0 for puback/i.test(msg)) {
        // The flag-bit case is normalised in buildStream, so reaching this means either that
        // normalisation is disabled (mqtt.normalizePubackFlags=false) or the byte stream is
        // genuinely out of step. A run of them means this connection is dead and the t_ms reply
        // will never come. After 3 in a row, drop and reconnect.
        ctx._badPuback = (ctx._badPuback || 0) + 1;
        logger(
          `mqtt puback error (${ctx._badPuback}/3): ${msg}` +
            (ctx._badPuback === 1 ? " | if this repeats, run `npm ls mqtt mqtt-packet` and report the versions" : ""),
          "warn"
        );
        if (ctx._badPuback >= 3) {
          ctx._badPuback = 0;
          try {
            if (mqttClient) mqttClient.end(true);
          } catch (_) { }
          scheduleReconnect();
        }
        return;
      }

      if (isSessionEnforcement(err)) {
        return emitAuth(
          ctx,
          api,
          globalCallback,
          "verification_required",
          "Facebook requires manual account review; automatic reconnect stopped."
        );
      }

      if (/Not logged in|Not logged in.|blocked the login|401|403/i.test(msg)) {
        try {
          if (mqttClient && mqttClient.connected) {
            mqttClient.end(true);
          }
        } catch (_) { }
        if (/blocked/i.test(msg)) {
          return emitAuth(ctx, api, globalCallback, "login_blocked", msg);
        }

        // Auth responses can race with the shared cookie refresh triggered by
        // another request. Treat a plain 401/403/"Not logged in" MQTT error as
        // recoverable instead of emitting account_inactive and permanently
        // setting ctx._ending. The close handler/scheduler will establish a
        // fresh MQTT connection with the refreshed session.
        logger(`mqtt transient auth error; reconnecting without logging out: ${msg}`, "warn");
        if (!ctx._ending && ctx.globalOptions.autoReconnect) {
          scheduleReconnect();
        }
        return;
      }
      logger(`mqtt error: ${msg}`, "error");
      try {
        if (mqttClient && mqttClient.connected) {
          mqttClient.end(true);
        }
      } catch (_) { }
      if (ctx._ending || ctx._cycling) return;

      if (ctx.globalOptions.autoReconnect && !ctx._ending) {
        // Let scheduleReconnect() compute the exponential-backoff delay
        // itself (instead of always passing the same fixed base delay),
        // so repeated network failures back off instead of retrying every
        // ~2s indefinitely.
        scheduleReconnect();
      } else {
        globalCallback({ type: "stop_listen", error: msg || "Connection refused" }, null);
      }
    });

    mqttClient.on("connect", function () {
      if (process.env.OnStatus === undefined) {
        logger("fca-unofficial", "info");
        process.env.OnStatus = true;
      }
      ctx._cycling = false;
      // The backoff counter is reset when the first /t_ms sync arrives (a bare TCP/WebSocket
      // connect is not proof that the session is accepted).

      topics.forEach(t => mqttClient.subscribe(t));


      const queue = {
        sync_api_version: 11, max_deltas_able_to_process: 100, delta_batch_size: 500,
        encoding: "JSON", entity_fbid: ctx.userID, initial_titan_sequence_id: ctx.lastSeqId, device_params: null
      };
      const topic = ctx.syncToken ? "/messenger_sync_get_diffs" : "/messenger_sync_create_queue";
      if (ctx.syncToken) { queue.last_seq_id = ctx.lastSeqId; queue.sync_token = ctx.syncToken; }
      mqttClient.publish(topic, JSON.stringify(queue), { qos: 1, retain: false }, (err) => {
  if (err) {
    logger(`mqtt queue publish failed: ${err.message}`, "error");
  } else {
    logger(`mqtt queue publish acknowledged: ${topic}`, "info");
  }
});
      mqttClient.publish("/foreground_state", JSON.stringify({ foreground: chatOn }), { qos: 1 });
      mqttClient.publish("/set_client_settings", JSON.stringify({ make_user_available_when_in_foreground: true }), { qos: 1 });
      let rTimeout = setTimeout(function () {
        rTimeout = null;
        if (ctx._ending) {
          logger("mqtt t_ms timeout skipped - ending", "warn");
          return;
        }
        if (ctx.mqttClient !== mqttClient) {
          // A newer connection replaced this one while we were waiting for t_ms. Acting now would
          // tear down the healthy connection and trigger a pointless reconnect cycle.
          return;
        }
        logger("mqtt t_ms timeout, cycling", "warn");
        try {
          if (mqttClient && mqttClient.connected) {
            mqttClient.end(true);
          }
        } catch (_) { }
        scheduleReconnect();
      }, T_MS_WAIT_TIMEOUT_MS);

      // Store timeout reference for cleanup
      ctx._rTimeout = rTimeout;

      ctx.tmsWait = function () {
        if (rTimeout) {
          clearTimeout(rTimeout);
          rTimeout = null;
        }
        if (ctx._rTimeout) {
          delete ctx._rTimeout;
        }
        if (ctx.globalOptions.emitReady) globalCallback({ type: "ready", error: null });
        delete ctx.tmsWait;
      };
    });

    mqttClient.on("message", function (topic, message) {
      if (ctx._ending) return; // Ignore messages if ending
      try {
        let jsonMessage = Buffer.isBuffer(message) ? Buffer.from(message).toString() : message;
        try {
          jsonMessage = JSON.parse(jsonMessage);
        } catch (parseErr) {
          logger(`mqtt message parse error for topic ${topic}: ${parseErr && parseErr.message ? parseErr.message : String(parseErr)}`, "warn");
          jsonMessage = {};
        }

        if (jsonMessage.type === "jewel_requests_add") {
          globalCallback(null, { type: "friend_request_received", actorFbId: jsonMessage.from.toString(), timestamp: Date.now().toString() });
        } else if (jsonMessage.type === "jewel_requests_remove_old") {
          globalCallback(null, { type: "friend_request_cancel", actorFbId: jsonMessage.from.toString(), timestamp: Date.now().toString() });
        } else if (topic === "/t_ms") {
          logger(
            `mqtt /t_ms received: ${JSON.stringify({
              firstDeltaSeqId: jsonMessage.firstDeltaSeqId || null,
              lastIssuedSeqId: jsonMessage.lastIssuedSeqId || null,
              hasSyncToken: !!jsonMessage.syncToken
            })}`,
            "info"
          );
          ctx._lastTmsAt = Date.now();
          ctx._reconnectAttempts = 0;
          ctx._badPuback = 0;
          if (ctx.tmsWait && typeof ctx.tmsWait == "function") ctx.tmsWait();
          if (jsonMessage.firstDeltaSeqId && jsonMessage.syncToken) {
            ctx.lastSeqId = jsonMessage.firstDeltaSeqId;
            ctx.syncToken = jsonMessage.syncToken;
          }
          if (jsonMessage.lastIssuedSeqId) ctx.lastSeqId = parseInt(jsonMessage.lastIssuedSeqId);
          for (const dlt of (jsonMessage.deltas || [])) {
            parseDelta(defaultFuncs, api, ctx, globalCallback, { delta: dlt });
          }
        } else if (topic === "/thread_typing" || topic === "/orca_typing_notifications") {
          const typ = {
            type: "typ",
            isTyping: !!jsonMessage.state,
            from: jsonMessage.sender_fbid.toString(),
            threadID: formatID((jsonMessage.thread || jsonMessage.sender_fbid).toString())
          };
          globalCallback(null, typ);
        } else if (topic === "/orca_presence") {
          if (!ctx.globalOptions.updatePresence) {
            for (const data of (jsonMessage.list || [])) {
              const presence = { type: "presence", userID: String(data.u), timestamp: data.l * 1000, statuses: data.p };
              globalCallback(null, presence);
            }
          }
        } else if (topic === "/ls_resp") {
          const parsedPayload = JSON.parse(jsonMessage.payload);
          const reqID = jsonMessage.request_id;
          const tasks = ctx.tasks;
          if (tasks && tasks instanceof Map && tasks.has(reqID)) {
            const taskData = tasks.get(reqID);
            const { type: taskType, callback: taskCallback } = taskData;
            const taskRespData = getTaskResponseData(taskType, parsedPayload);
            if (taskRespData == null) taskCallback("error", null);
            else taskCallback(null, Object.assign({ type: taskType, reqID }, taskRespData));
          }
        }
      } catch (ex) {
        const errMsg = ex && ex.message ? ex.message : String(ex || "Unknown error");
        logger(`mqtt message handler error: ${errMsg}`, "error");
        // Don't crash on message parsing errors, just log and continue
      }
    });

    mqttClient.on("close", function () {
      if (ctx._rTimeout) {
        clearTimeout(ctx._rTimeout);
        ctx._rTimeout = null;
      }
      if (ctx._ending || ctx._cycling) {
        logger("mqtt close expected", "info");
        return;
      }
      logger("mqtt connection closed", "warn");
      if (ctx.globalOptions.autoReconnect && !ctx._ending) {
        scheduleReconnect();
      }
    });

    mqttClient.on("disconnect", () => {
      if (ctx._ending || ctx._cycling) {
        logger("mqtt disconnect expected", "info");
        return;
      }
      logger("mqtt disconnected", "warn");
      if (ctx.globalOptions.autoReconnect && !ctx._ending) {
        scheduleReconnect();
      }
    });
  };
};
