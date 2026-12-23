"use strict";

/**
 * Request body encoding for post() (pure).
 *
 * Bug fixed: retry paths (parseAndCheckLogin / autoLogin) replay a request by
 * passing `res.config.data` - which axios has ALREADY serialised into a string
 * - back into post(). The old encoder only handled objects, so a string body
 * became an empty body and the replayed request went out with no fb_dtsg and
 * no payload. Facebook answers that with a login redirect, which the library
 * then misreads as an expired session and answers with a credential re-login.
 * Strings, Buffers and URLSearchParams are now passed through unchanged.
 */

function isPlainObject(v) {
  return Object.prototype.toString.call(v) === "[object Object]";
}

function str(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

function isPairList(arr) {
  return Array.isArray(arr) && arr.length > 0 && arr.every(x => Array.isArray(x) && x.length === 2 && typeof x[0] === "string");
}

/**
 * @param {*} form
 * @param {string} contentType lower-cased content-type of the request
 * @returns {{data: string|Buffer, contentType: string}}
 */
function encodeFormBody(form, contentType) {
  const ct = String(contentType || "application/x-www-form-urlencoded").toLowerCase();
  const isJson = ct.includes("json");

  if (typeof form === "string" || Buffer.isBuffer(form)) {
    return { data: form, contentType: isJson ? "application/json" : "application/x-www-form-urlencoded" };
  }
  if (typeof URLSearchParams !== "undefined" && form instanceof URLSearchParams) {
    return { data: form.toString(), contentType: "application/x-www-form-urlencoded" };
  }
  if (isJson) {
    return { data: JSON.stringify(form || {}), contentType: "application/json" };
  }

  const p = new URLSearchParams();
  if (form && typeof form === "object") {
    for (const k of Object.keys(form)) {
      let v = form[k];
      if (isPairList(v)) {
        for (const [kk, vv] of v) p.append(`${k}[${kk}]`, str(vv));
        continue;
      }
      if (Array.isArray(v)) {
        for (const x of v) {
          if (Array.isArray(x) && x.length === 2 && typeof x[1] !== "object") p.append(k, str(x[1]));
          else p.append(k, str(x));
        }
        continue;
      }
      if (isPlainObject(v)) v = JSON.stringify(v);
      p.append(k, str(v));
    }
  }
  return { data: p.toString(), contentType: "application/x-www-form-urlencoded" };
}

module.exports = { encodeFormBody };
