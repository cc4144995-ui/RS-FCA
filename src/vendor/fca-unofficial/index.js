"use strict";

module.exports = function fcaRMAdapter(options, fcaOptions, callback) {
  if (global._fcarmE2EEAdapter) {
    return callback(null, global._fcarmE2EEAdapter);
  }

  const error = new Error("FCA-RM E2EE adapter is not initialized");
  if (typeof callback === "function") return callback(error);
  throw error;
};
