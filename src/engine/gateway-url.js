// Adapted from discord-servers @ 6fb48947: src/services/discord/discord-gateway-url.js. Same rule (gateway hosts yes,
// the QR login socket remote-auth-gateway.discord.gg no), but the allowed hosts come from config so tests can point
// at the fake Discord. Patterns: exact host, "host:port", or a single leading-label wildcard "gateway-*.discord.gg".
import config from "../config.js";

function hostMatches(pattern, url) {
  const p = String(pattern).toLowerCase();
  const host = url.host.toLowerCase(); // includes :port when not default
  const hostname = url.hostname.toLowerCase();
  if (p.includes(":")) return host === p;
  if (p.includes("*")) {
    const [prefix, suffix] = p.split("*");
    return hostname.startsWith(prefix) && hostname.endsWith(suffix) && hostname.length > prefix.length + suffix.length;
  }
  return hostname === p;
}

export function isDiscordGatewayWsUrl(wsUrl, hosts = config.discord.gatewayHosts) {
  try {
    const url = new URL(wsUrl);
    if (url.protocol !== "wss:" && url.protocol !== "ws:") return false;
    if (url.hostname.toLowerCase() === "remote-auth-gateway.discord.gg") return false;
    return hosts.some((pattern) => hostMatches(pattern, url));
  } catch {
    return false;
  }
}

/** The `compress` query of a gateway URL: "zlib-stream" | "zstd-stream" | null (plain JSON text frames). */
export function gatewayCompression(wsUrl) {
  try {
    const value = new URL(wsUrl).searchParams.get("compress");
    return value === "zlib-stream" || value === "zstd-stream" ? value : null;
  } catch {
    return null;
  }
}
