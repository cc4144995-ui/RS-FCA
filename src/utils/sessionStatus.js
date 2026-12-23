"use strict";

// Only explicit enforcement signals count. Ordinary page/chat text is not
// searched for general words such as "checkpoint" or "restricted".
const SESSION_ENFORCEMENT_REQUIRED = "SESSION_VERIFICATION_REQUIRED";

const CHECKPOINT_PAGE_MARKER =
  /XCheckpointFBScrapingWarningController|\/checkpoint\/block\/|\/checkpoint\/\d{6,}/;
const CHECKPOINT_URL = /(?:facebook\.com)?\/checkpoint\/(?:\d|block|[?#]|$)/i;
const TRANSPORT_MARKER =
  /(?:timed?\s*out|timeout|network error|socket hang up|connection reset|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ERR_NETWORK|UND_ERR_CONNECT_TIMEOUT)/i;

const URL_FIELDS = ["url", "redirect", "redirectUrl", "responseUrl", "responseURL", "location", "href"];
const ACCOUNT_STATUS_FIELD_MARKER =
  /^\s*(?:your|this)\s+account\s+(?:is|has been|was)\s+(?:temporarily\s+)?(?:restricted|suspended|disabled|locked)\.?\s*$/i;
const CHECKPOINT_STATUS_FIELD_MARKER =
  /^\s*checkpoint(?:\s+(?:verification|challenge))?\s+(?:is\s+)?(?:required|needed)\.?\s*$/i;
const CODE_FIELDS = ["code", "error", "name"];
const SUMMARY_FIELDS = [
  "errorSummary",
  "error_summary",
  "errorDescription",
  "error_description",
  "errorMessage",
  "error_message",
  "error",
  "reason"
];
const NESTED_FIELDS = [
  "body",
  "config",
  "data",
  "error",
  "errors",
  "originalResponse",
  "payload",
  "request",
  "res",
  "response"
];

function isCheckpointUrl(value) {
  return typeof value === "string" && CHECKPOINT_URL.test(value);
}

function hasSignalFields(value, depth, seen) {
  if (typeof value === "string") {
    return CHECKPOINT_PAGE_MARKER.test(value) || isCheckpointUrl(value);
  }
  if (!value || typeof value !== "object" || depth > 5 || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 20).some(entry => hasSignalFields(entry, depth + 1, seen));
  }
  if (value.requiresManualAction === true) return true;
  for (const key of CODE_FIELDS) {
    if (value[key] === SESSION_ENFORCEMENT_REQUIRED) return true;
  }
  for (const key of SUMMARY_FIELDS) {
    if (
      typeof value[key] === "string" &&
      (CHECKPOINT_PAGE_MARKER.test(value[key]) || ACCOUNT_STATUS_FIELD_MARKER.test(value[key]) || CHECKPOINT_STATUS_FIELD_MARKER.test(value[key]))
    ) {
      return true;
    }
  }
  if (typeof value.message === "string" && CHECKPOINT_PAGE_MARKER.test(value.message)) return true;
  for (const key of URL_FIELDS) {
    if (isCheckpointUrl(value[key])) return true;
  }
  // Follow known response/error wrappers, not arbitrary application data.
  for (const key of NESTED_FIELDS) {
    if (hasSignalFields(value[key], depth + 1, seen)) return true;
  }
  return false;
}

function isSessionEnforcement(value) {
  return hasSignalFields(value, 0, new Set());
}

function isTransientTransportError(value) {
  if (isSessionEnforcement(value)) return false;
  const text = typeof value === "string" ? value : value && (value.message || value.error || value.code) ? String(value.message || value.error || value.code) : "";
  return TRANSPORT_MARKER.test(text);
}

function createSessionEnforcementError() {
  const error = new Error(
    "Facebook requires manual account review; automatic login and reconnect stopped. Resolve the notice with Facebook before restarting."
  );
  error.name = "SessionVerificationRequiredError";
  error.code = SESSION_ENFORCEMENT_REQUIRED;
  error.requiresManualAction = true;
  return error;
}

function isSessionEnforcementError(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value.code === SESSION_ENFORCEMENT_REQUIRED || value.requiresManualAction === true || isSessionEnforcement(value))
  );
}

module.exports = {
  SESSION_ENFORCEMENT_REQUIRED,
  isSessionEnforcement,
  isTransientTransportError,
  createSessionEnforcementError,
  isSessionEnforcementError
};
