"use strict";

const axios = require("axios");

// api.getCoverPhoto(profile, callback?)
// profile = username, profile URL, or numeric UID
// Resolves/calls back with { id, name, coverPhoto } where coverPhoto is a URL or null.
//
// Lookup goes through a third-party profile API (no session cookies are sent).
// Override the endpoint with FCA_RM_COVER_LOOKUP_URL (must end with "?profile=" style query base).
const DEFAULT_LOOKUP_BASE = "";
const LOOKUP_TIMEOUT_MS = 20000;

function parseProfileInput(raw) {
  const input = String(raw === undefined || raw === null ? "" : raw).trim();
  if (!input) return null;

  const idMatch = input.match(/[?&]id=(\d{5,})/);
  if (idMatch) return idMatch[1];

  if (/^\d{5,}$/.test(input)) return input;

  const urlMatch = input.match(/facebook\.com\/(?:people\/[^/]+\/)?([^/?#&]+)/i);
  if (urlMatch) {
    const slug = urlMatch[1];
    if (/^\d{5,}$/.test(slug)) return slug;
    if (!["profile.php", "people", "pages"].includes(slug.toLowerCase())) return slug;
    return null;
  }

  if (/^[A-Za-z0-9.]{3,}$/.test(input)) return input;

  return null;
}

module.exports = function () {
  return function getCoverPhoto(profile, callback) {
    let resolveFunc = function () {};
    let rejectFunc = function () {};
    const returnPromise = new Promise(function (resolve, reject) {
      resolveFunc = resolve;
      rejectFunc = reject;
    });

    if (typeof callback !== "function") {
      callback = function (err, data) {
        if (err) return rejectFunc(err);
        resolveFunc(data);
      };
    }

    const target = parseProfileInput(profile);
    if (!target) {
      callback({ error: "getCoverPhoto: a username, profile URL or numeric UID is required" });
      return returnPromise;
    }

    const base = DEFAULT_LOOKUP_BASE;

    if (!base) {
      callback({ error: "getCoverPhoto: disabled in fca-rm (no third-party lookup)" });
      return returnPromise;
    }

    axios
      .get(base + encodeURIComponent(target), {
        timeout: LOOKUP_TIMEOUT_MS,
        validateStatus: () => true
      })
      .then(function (res) {
        const data = res.data || {};
        if (res.status !== 200 || data.status !== true || !data.data) {
          return callback({
            error: "getCoverPhoto: lookup failed: " + (data.message || "HTTP " + res.status)
          });
        }
        return callback(null, {
          id: data.data.entity_id || target,
          name: data.data.name || null,
          coverPhoto: data.data.cover_photo || null
        });
      })
      .catch(function (err) {
        callback({ error: "getCoverPhoto: " + (err && err.message ? err.message : String(err)) });
      });

    return returnPromise;
  };
};

module.exports.parseProfileInput = parseProfileInput;
