// Snowflake ids and a seeded PRNG for the fake Discord (test only).
//
// A Discord snowflake is ((ms - DISCORD_EPOCH) << 22) | (worker << 17) | (process << 12) | increment.
// Ids are compared as BigInt: text comparison of 17-20 digit ids sorts wrong.

export const DISCORD_EPOCH = 1420070400000n;

/**
 * Build a snowflake string from a unix time in ms.
 * @param {number} ms unix time in milliseconds
 * @param {{worker?: number, proc?: number, increment?: number}} [parts]
 * @returns {string}
 */
export function snowflakeFromMs(ms, { worker = 1, proc = 0, increment = 0 } = {}) {
  const t = BigInt(Math.floor(ms)) - DISCORD_EPOCH;
  const id = (t << 22n) | (BigInt(worker & 31) << 17n) | (BigInt(proc & 31) << 12n) | BigInt(increment & 0xfff);
  return id.toString();
}

/**
 * The unix time in ms encoded in a snowflake.
 * @param {string} id
 * @returns {number}
 */
export function msFromSnowflake(id) {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

/**
 * Compare two snowflakes numerically (-1, 0, 1).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareIds(a, b) {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * True when `value` is a decimal snowflake string (0 included, like Discord's `after=0`).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSnowflake(value) {
  return typeof value === "string" && /^\d{1,20}$/.test(value) && BigInt(value) < 2n ** 64n;
}

/**
 * Monotonic generator for ids minted at runtime (control API): never below `floor`, always increasing.
 * @param {{worker?: number, proc?: number, floor?: string}} [options]
 * @returns {{next: (ms?: number) => string, bump: (id: string) => void}}
 */
export function createIdGenerator({ worker = 31, proc = 31, floor = "0" } = {}) {
  let last = BigInt(floor);
  let increment = 0;
  return {
    next(ms = Date.now()) {
      let id = BigInt(snowflakeFromMs(ms, { worker, proc, increment: increment++ }));
      if (id <= last) id = last + 1n;
      last = id;
      return id.toString();
    },
    bump(id) {
      const value = BigInt(id);
      if (value > last) last = value;
    },
  };
}

/**
 * Seeded PRNG (mulberry32) with small helpers. Same seed -> same sequence.
 * @param {number} seed
 * @returns {{next: () => number, int: (min: number, max: number) => number, pick: <T>(list: T[]) => T,
 *   chance: (p: number) => boolean, hex: (length: number) => string, shuffle: <T>(list: T[]) => T[]}}
 */
export function createRng(seed) {
  let state = (Number(seed) >>> 0) ^ 0x9e3779b9;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  return {
    next,
    int,
    pick: (list) => list[Math.floor(next() * list.length)],
    chance: (p) => next() < p,
    hex: (length) => {
      let out = "";
      while (out.length < length) out += Math.floor(next() * 16).toString(16);
      return out;
    },
    shuffle: (list) => {
      const copy = [...list];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    },
  };
}

/**
 * Discord's timestamp format: ISO 8601 with microseconds and an explicit +00:00 offset.
 * @param {number} ms
 * @returns {string}
 */
export function discordTimestamp(ms) {
  return new Date(ms).toISOString().replace("Z", "000+00:00");
}
