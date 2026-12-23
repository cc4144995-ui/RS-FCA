"use strict";

/**
 * Outgoing-message pacing.
 *
 * Every outgoing message (MQTT, OldMessage and E2EE) is serialised through one queue and is
 * released no sooner than a fixed `delay` after the previous one. The rolling cap limits bursts;
 * send timing is not randomized to imitate a person.
 *
 *   FCA_RM_SEND_DELAY_MS   base gap between sends, default 2800 (set 0 to disable)
 *   or at runtime: setSendDelay(ms)
 */

const state = { last: 0, chain: Promise.resolve(), delay: null, stamps: [] };
// Hard ceiling per rolling minute (FCA_RM_SEND_MAX_PER_MIN, default 8, 0 = off).
function maxPerMin() {
  const n = Number(process.env.FCA_RM_SEND_MAX_PER_MIN);
  return Number.isFinite(n) && n >= 0 ? n : 8;
}

function readNum(v, d) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
}

function getDelay() {
  return state.delay != null ? state.delay : readNum(process.env.FCA_RM_SEND_DELAY_MS, 2800);
}
function setSendDelay(ms) {
  if (ms != null) state.delay = readNum(ms, 1000);
  return { delay: getDelay(), jitter: 0 };
}

/** Resolves when it is this caller's turn to send. */
function waitTurn() {
  const delay = getDelay();
  if (delay <= 0) return Promise.resolve();
  const turn = state.chain.then(async () => {
    const wait = state.last + delay - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    const cap = maxPerMin();
    if (cap > 0) {
      for (;;) {
        const now = Date.now();
        state.stamps = state.stamps.filter(t => now - t < 60000);
        if (state.stamps.length < cap) break;
        await new Promise(r => setTimeout(r, state.stamps[0] + 60000 - now + 50));
      }
      state.stamps.push(Date.now());
    }
    state.last = Date.now();
  });
  state.chain = turn.catch(() => {});
  return turn;
}

module.exports = { waitTurn, setSendDelay };
