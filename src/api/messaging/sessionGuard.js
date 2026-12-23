"use strict";

/**
 * SessionGuard — Protects the appstate (session) from corruption and silent logouts.
 *
 * Features:
 *   • Auto-saves appstate to disk periodically (default every 5 min)
 *   • Saves on every successful message send (debounced, 30s cooldown)
 *   • Backs up the previous appstate before overwriting (.bak file)
 *   • Detects logout/checkpoint events from listen stream and alerts
 *   • Provides api.saveSession([path]) for manual save at any time
 *   • Never overwrites with an invalid or truncated appstate (corruption guard)
 *   • Files are written atomically with owner-only (0600) permissions
 */

var fs   = require("fs");
var path = require("path");
var logger = require("../../utils/logger");

var SAVE_INTERVAL_MS  = 5 * 60 * 1000;   // 5 minutes
var DEBOUNCE_MS       = 30 * 1000;        // 30 seconds cooldown between auto-saves

// Validation, atomic private writes and the truncation guard live in the shared store
// (src/utils/appStateStore.js) so sessionGuard and enableAutoSaveAppState behave identically.
var store = require("../../utils/appStateStore");
var isValidAppState = store.isValidAppState;
var atomicWriteFileSync = store.atomicWriteFileSync;

module.exports = function (defaultFuncs, api, ctx) {

    // sessionGuard() attaches by monkey-patching api.sendMessage. If it's
    // invoked more than once for the same api instance (e.g. accidentally
    // called twice), that patch would stack, causing double-saves and,
    // eventually, wrapping api.sendMessage in itself repeatedly. Guard
    // against that here instead of relying on callers not to do it.
    if (ctx._sessionGuardAttached) {
        logger.warn("SessionGuard", "Already active for this session — ignoring duplicate init.");
        return function alreadyActive() {
            return {
                save: api.saveSession,
                stop: api.stopSessionGuard,
                restore: api.restoreSessionBackup
            };
        };
    }
    ctx._sessionGuardAttached = true;

    function getState() {
        try { return api.getAppState(); } catch (_) { return null; }
    }

    // Serializes all writes to a given path so a periodic save and a
    // debounced on-send save can never interleave their writes to the same
    // file (the previous version had no such lock, so two concurrent
    // fs.writeFileSync calls to the same path could race).
    var writeLocks = Object.create(null);

    function withWriteLock(filePath, fn) {
        var prev = writeLocks[filePath] || Promise.resolve();
        var next = prev.catch(function () {}).then(fn);
        writeLocks[filePath] = next.catch(function () {});
        return next;
    }

    function saveToDiskSync(filePath) {
        var state = getState();
        var result = store.saveAppStateToFile(filePath, state);
        if (!result.saved) {
            logger.warn("SessionGuard", "Skipped save (" + result.reason + ", " + result.cookies + " cookies) - existing file left untouched.");
            return false;
        }
        logger.success("SessionGuard", "Session saved → " + filePath + " (" + result.cookies + " cookies)");
        return true;
    }

    function saveToDisk(filePath) {
        // Run the actual save inside the per-path lock so concurrent callers
        // (periodic timer vs. post-send debounce) are serialized.
        var result;
        return withWriteLock(filePath, function () {
            try {
                result = saveToDiskSync(filePath);
            } catch (e) {
                logger.error("SessionGuard", "Save failed: " + (e && e.message ? e.message : String(e)));
                result = false;
            }
            return result;
        }).then(function () { return result; });
    }

    return function sessionGuard(appStatePath, options) {
        options = options || {};
        var interval    = options.interval !== undefined ? options.interval : SAVE_INTERVAL_MS;
        var debounce    = options.debounce !== undefined ? options.debounce : DEBOUNCE_MS;

        appStatePath = appStatePath || path.join(process.cwd(), "appstate.json");

        var lastSave     = 0;
        var intervalRef  = null;

// Periodic save
        if (interval > 0) {
            intervalRef = setInterval(function () {
                logger.info("SessionGuard", "Periodic save...");
                saveToDisk(appStatePath);
                lastSave = Date.now();
            }, interval);
            if (intervalRef.unref) intervalRef.unref(); // don't block process exit
        }

// Debounced on-send save
        // Patch sendMessage to auto-save appstate after a successful send
        var originalSendMessage = api.sendMessage;
        api.sendMessage = function () {
            var result = originalSendMessage.apply(this, arguments);
            // After send, debounce-save
            Promise.resolve(result).then(function () {
                if (Date.now() - lastSave > debounce) {
                    saveToDisk(appStatePath);
                    lastSave = Date.now();
                }
            }).catch(function () {});
            return result;
        };

        // Expose manual save
        api.saveSession = function (customPath) {
            return saveToDisk(customPath || appStatePath);
        };

        // Expose restore from backup
        api.restoreSessionBackup = function (customPath) {
            var bakPath = (customPath || appStatePath) + ".bak";
            if (!fs.existsSync(bakPath)) {
                logger.warn("SessionGuard", "No backup file found at " + bakPath);
                return false;
            }
            try {
                var bak = fs.readFileSync(bakPath, "utf8");
                // never "restore" a backup that is itself broken
                if (!isValidAppState(JSON.parse(bak))) {
                    logger.warn("SessionGuard", "Backup at " + bakPath + " is not a valid session - not restoring.");
                    return false;
                }
                atomicWriteFileSync(customPath || appStatePath, bak);
                logger.success("SessionGuard", "Backup restored from " + bakPath);
                return true;
            } catch (e) {
                logger.error("SessionGuard", "Restore failed: " + e.message);
                return false;
            }
        };

        // Expose stop
        api.stopSessionGuard = function () {
            if (intervalRef) clearInterval(intervalRef);
            api.sendMessage = originalSendMessage;
            ctx._sessionGuardAttached = false;
            logger.info("SessionGuard", "Stopped.");
        };

        logger.success(
            "SessionGuard",
            "Active — auto-save every " + Math.round(interval / 60000) + " min → " + appStatePath
        );

        return {
            save:    function (p) { return saveToDisk(p || appStatePath); },
            stop:    api.stopSessionGuard,
            restore: api.restoreSessionBackup
        };
    };
};
