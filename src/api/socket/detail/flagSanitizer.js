"use strict";

/**
 * MqttFlagSanitizer - byte-level tolerance for Facebook's MQTT edge server (pure, no dependencies).
 *
 * Problem: recent mqtt-packet versions validate the 4 reserved flag bits in every packet's fixed
 * header. For PUBACK the spec requires them to be 0. When the server sends a PUBACK with any of
 * them set, the parser raises
 *     Malformed Packet: Invalid header flag bits, must be 0x0 for puback packet
 * and mqtt.js closes the connection. The bot then reconnects, sends the same request, gets the
 * same PUBACK, and fails again - an endless connect/close loop in which it never comes online.
 *
 * This class sits between the WebSocket and the MQTT parser. It follows MQTT framing
 * (type/flags byte, variable-length "remaining length", body) across chunk boundaries and clears
 * the flag nibble of PUBACK packets only. Every other byte is passed through untouched.
 *
 * Fail-safe: if the framing ever looks wrong (reserved packet type 0, or a length field longer
 * than 4 bytes) it reports once, stops modifying anything and passes the rest through unchanged.
 * It never guesses.
 */

const PUBACK = 4;

class MqttFlagSanitizer {
  /**
   * @param {object}   [opts]
   * @param {boolean}  [opts.normalizePuback=true]  set false to pass everything through
   * @param {function} [opts.onNormalized]  ({flags, header, count}) each time a PUBACK was fixed
   * @param {function} [opts.onFramingLost] ({offset, byte, packets}) once, if framing breaks
   */
  constructor(opts = {}) {
    this.normalizePuback = opts.normalizePuback !== false;
    this.onNormalized = typeof opts.onNormalized === "function" ? opts.onNormalized : null;
    this.onFramingLost = typeof opts.onFramingLost === "function" ? opts.onFramingLost : null;
    this.phase = 0; // 0 = fixed-header byte, 1 = remaining-length, 2 = body
    this.mult = 1;
    this.value = 0;
    this.lenBytes = 0;
    this.remaining = 0;
    this.broken = false;
    this.normalizedCount = 0;
    this.packets = 0;
    this.offset = 0; // bytes seen so far on this connection
  }

  /** Feed one chunk; returns the chunk to hand to the MQTT parser (same Buffer if unchanged). */
  push(buf) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) return buf;
    if (this.broken || !this.normalizePuback) {
      this.offset += buf.length;
      return buf;
    }

    let out = buf;
    let copied = false;
    let lostAt = -1;
    let lostByte = 0;
    let i = 0;

    while (i < buf.length) {
      if (this.phase === 2) {
        const n = Math.min(this.remaining, buf.length - i);
        i += n;
        this.remaining -= n;
        if (this.remaining === 0) this.phase = 0;
        continue;
      }

      const b = buf[i];

      if (this.phase === 0) {
        const type = b >> 4;
        if (type === 0) {
          lostAt = i;
          lostByte = b;
          break;
        }
        if (type === PUBACK && (b & 0x0f) !== 0) {
          if (!copied) {
            out = Buffer.from(buf);
            copied = true;
          }
          out[i] = b & 0xf0;
          this.normalizedCount++;
          if (this.onNormalized) {
            try {
              this.onNormalized({ flags: b & 0x0f, header: b, count: this.normalizedCount });
            } catch (_) { /* a logging hook must never break the stream */ }
          }
        }
        this.packets++;
        this.phase = 1;
        this.mult = 1;
        this.value = 0;
        this.lenBytes = 0;
        i++;
        continue;
      }

      // phase 1: variable-length "remaining length" (1-4 bytes, 7 bits each)
      this.value += (b & 0x7f) * this.mult;
      this.mult *= 128;
      this.lenBytes++;
      i++;
      if (b & 0x80) {
        if (this.lenBytes >= 4) {
          lostAt = i - 1;
          lostByte = b;
          break;
        }
        continue;
      }
      this.remaining = this.value;
      this.phase = this.remaining > 0 ? 2 : 0;
    }

    if (lostAt >= 0) {
      this.broken = true;
      if (this.onFramingLost) {
        try {
          this.onFramingLost({ offset: this.offset + lostAt, byte: lostByte, packets: this.packets });
        } catch (_) { }
      }
    }
    this.offset += buf.length;
    return out;
  }
}

module.exports = { MqttFlagSanitizer };
