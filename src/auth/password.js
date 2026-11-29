import crypto from "node:crypto";

/**
 * Password hashing with scrypt (node:crypto, no native add-on). Stored format:
 *   scrypt$<N>$<r>$<p>$<salt b64>$<hash b64>
 * Verification is constant-time; `verifyPassword` against DUMMY_HASH keeps the timing equal when the username is wrong.
 */

const N = 2 ** 15;
const R = 8;
const P = 1;
const KEYLEN = 64;
const MAXMEM = 128 * N * R * 2;

function scryptAsync(password, salt, { n = N, r = R, p = P } = {}) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEYLEN, { N: n, r, p, maxmem: Math.max(MAXMEM, 128 * n * r * 2) }, (err, key) =>
      err ? reject(err) : resolve(key)
    );
  });
}

export async function hashPassword(password) {
  if (typeof password !== "string" || password.length === 0) throw new Error("password_required");
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password.normalize("NFKC"), salt);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password, stored) {
  if (typeof password !== "string" || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, "base64");
  let actual;
  try {
    actual = await scryptAsync(password.normalize("NFKC"), Buffer.from(saltB64, "base64"), {
      n: Number(n),
      r: Number(r),
      p: Number(p),
    });
  } catch {
    return false;
  }
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

let dummy = null;
/** A real hash of a random password, computed once: verifying against it costs the same as a real check. */
export async function dummyHash() {
  if (!dummy) dummy = await hashPassword(crypto.randomBytes(24).toString("hex"));
  return dummy;
}

/** Problems with a new password (empty = acceptable). */
export function passwordProblems(password, { minLength = 12, username = "" } = {}) {
  const problems = [];
  if (typeof password !== "string") return ["password_required"];
  if (password.length < minLength) problems.push(`min_length_${minLength}`);
  if (password.length > 256) problems.push("max_length_256");
  if (username && password.toLowerCase().includes(String(username).toLowerCase())) problems.push("contains_username");
  if (/^(.)\1+$/.test(password)) problems.push("one_repeated_character");
  return problems;
}

/** Constant-time string equality for usernames. */
export function safeEqualText(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
