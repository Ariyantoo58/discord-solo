#!/usr/bin/env node
// CLI: node test/fake-discord/server.mjs --port 18620 [--host 127.0.0.1] [--seed 1] [--captcha on|off]
//      [--base-time ISO|ms] [--rate-limit-every N] [--attachment-ttl SEC] [--latency MS] [--boot-delay MS]
//      [--liar-rate BYTES_PER_SEC] [--extra-guilds N] [--public-origin http://host:port] [--login-landing /quest-home]
//      [--landing-gateway on|off] [--mfa on|off]
// Starts the fake Discord (test only) and logs one line with its origin. Ctrl+C (SIGINT) / SIGTERM stop it.

import { startFakeDiscord } from "./index.mjs";

const args = process.argv.slice(2);
const fail = (message) => {
  console.error(message);
  process.exit(2);
};
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) fail(`missing value for --${name}`);
  return value;
};

const captchaFlag = flag("captcha", "on");
if (!["on", "off"].includes(captchaFlag)) fail("--captcha must be on or off");
const baseTimeFlag = flag("base-time", null);
let baseTime;
if (baseTimeFlag !== null) {
  baseTime = /^\d+$/.test(baseTimeFlag) ? Number(baseTimeFlag) : Date.parse(baseTimeFlag);
  if (!Number.isFinite(baseTime)) fail("--base-time must be an ISO date or unix ms");
}

const fake = await startFakeDiscord({
  port: Number(flag("port", "18620")),
  host: flag("host", "127.0.0.1"),
  seed: Number(flag("seed", "1")),
  options: {
    captcha: captchaFlag === "on",
    baseTime,
    rateLimitEvery: Number(flag("rate-limit-every", "0")),
    attachmentTtlSec: Number(flag("attachment-ttl", "86400")),
    latencyMs: Number(flag("latency", "0")),
    bootDelayMs: Number(flag("boot-delay", "0")),
    liarBytesPerSec: Number(flag("liar-rate", String(16 * 1024 * 1024))),
    extraGuilds: Number(flag("extra-guilds", "0")),
    publicOrigin: flag("public-origin", undefined),
    loginLanding: flag("login-landing", undefined),
    landingGateway: flag("landing-gateway", "on") !== "off",
    mfa: flag("mfa", "off") === "on",
  },
});

const summary = fake.world.summary();
console.log(
  `[fake-discord] listening on ${fake.origin} (seed ${summary.seed}, ${summary.totals.guilds} guilds, ` +
    `${summary.totals.messages} messages, captcha ${captchaFlag}, built in ${summary.buildMs} ms)`
);

const stop = async (signal) => {
  console.log(`[fake-discord] ${signal}, closing`);
  await fake.close();
  process.exit(0);
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
