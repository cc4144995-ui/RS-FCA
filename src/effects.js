"use strict";

// fca-rm: ইমোজি ইফেক্ট
const EFFECTS = Object.freeze([
  ["fire", "🔥"], ["heart", "❤️"], ["laugh", "😂"], ["wow", "😮"],
  ["sad", "😢"], ["angry", "😡"], ["like", "👍"], ["love", "😍"]
].map(([name, emoji], i) => Object.freeze({ id: i + 1, name, emoji })));

function applyEffect(message) {
  if (!message || typeof message !== "object" || !("effect" in message)) return message;
  const { effect, ...result } = message;
  if (effect === undefined || effect === null || effect === "") return result;
  const key = String(effect).trim().toLowerCase();
  const found = EFFECTS.find(e => e.name === key || String(e.id) === key);
  if (!found) throw new Error(`[fca-rm] unknown effect "${effect}"`);
  if (result.body && typeof result.body !== "string") throw new TypeError("[fca-rm] body must be a string");
  if (result.emoji) throw new Error("[fca-rm] effect cannot be used with emoji");
  result.body = result.body ? `${result.body} ${found.emoji}` : found.emoji;
  return result;
}

function enhanceApi(api) {
  if (!api || typeof api.sendMessage !== "function" || api.__fcaRm) return api;
  const send = api.sendMessage;
  api.sendMessage = function (message, threadID, ...rest) {
    let final;
    try { final = applyEffect(message); }
    catch (err) {
      if (typeof rest[0] === "function") return rest[0](err);
      return Promise.reject(err);
    }
    return send.call(this, final, threadID, ...rest);
  };
  api.listEffects = () => EFFECTS.map(e => ({ ...e }));
  Object.defineProperty(api, "__fcaRm", { value: true });
  return api;
}

module.exports = { applyEffect, enhanceApi };
