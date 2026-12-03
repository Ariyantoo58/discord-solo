// Web pages of the fake Discord (test only): /login, the app shell under /channels/..., and their scripts under
// /assets/. Page HTML holds no world data at all (the shell renders everything client-side with textContent), so the
// seeded XSS payloads can never execute on the fake's own pages.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { makePng } from "./media.mjs";
import { baseHeaders, sendBytes } from "./http-util.mjs";

const here = new URL("./client/", import.meta.url);
const ASSETS = {
  "/assets/login.js": fs.readFileSync(new URL("login.js", here)),
  "/assets/shell.js": fs.readFileSync(new URL("shell.js", here)),
};
const FAVICON = makePng(16, 16, [88, 101, 242]);

const LOGIN_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body { background: #313338; color: #dbdee1; font: 15px/1.4 "Noto Sans", Arial, sans-serif; overflow: hidden; }
  .at { position: fixed; left: 50%; transform: translate(-50%, -50%); }
  h1.at { top: 20%; margin: 0; font-size: 24px; color: #f2f3f5; white-space: nowrap; }
  p.at { top: 26%; margin: 0; color: #b5bac1; white-space: nowrap; }
  label.at { font-size: 12px; font-weight: 700; color: #b5bac1; width: 320px; text-align: left; }
  #email-label { top: calc(35% - 34px); }
  #password-label { top: calc(45% - 34px); }
  input.at { width: 320px; height: 40px; padding: 0 10px; border: 0; border-radius: 4px; background: #1e1f22;
    color: #dbdee1; font-size: 16px; outline: none; }
  input.at:focus { box-shadow: 0 0 0 2px #5865f2; }
  #email { top: 35%; }
  #password { top: 45%; }
  #submit { top: 55%; width: 320px; height: 40px; border: 0; border-radius: 4px; background: #5865f2; color: #fff;
    font-size: 16px; font-weight: 600; cursor: pointer; }
  #submit:disabled { opacity: .6; }
  #error { top: 62%; width: 320px; color: #fa777c; font-size: 14px; text-align: center; z-index: 2; }
  #mfa-form { position: fixed; inset: 0; background: #313338; z-index: 1; }
  #mfa-form[hidden] { display: none; }
  #mfa-label { top: calc(35% - 34px); }
  #mfa-code { top: 35%; }
  #mfa-submit { top: 55%; width: 320px; height: 40px; border: 0; border-radius: 4px; background: #5865f2; color: #fff;
    font-size: 16px; font-weight: 600; cursor: pointer; }
  #captcha { position: fixed; inset: 0; background: rgba(0, 0, 0, .86); }
  #captcha[hidden], #error[hidden] { display: none; }
  #captcha h2 { top: 50%; margin: 0; font-size: 22px; color: #fff; white-space: nowrap; }
  #captcha-box { top: 70%; width: 300px; height: 80px; display: flex; align-items: center; gap: 14px; padding: 0 18px;
    background: #f9f9f9; color: #222; border: 1px solid #d5d5d5; border-radius: 4px; font-size: 18px; cursor: pointer;
    user-select: none; }
  #captcha-box .tick { width: 28px; height: 28px; border: 2px solid #c1c1c1; border-radius: 3px; background: #fff; }
  #captcha-box.checked .tick { background: #43b581; border-color: #43b581; }
`;

const SHELL_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body { background: #313338; color: #dbdee1; font: 14px/1.375 "Noto Sans", Arial, sans-serif; overflow: hidden; }
  #app { display: flex; height: 100vh; }
  nav[data-list-id="guildsnav"] { width: 72px; flex: none; height: 100vh; overflow-y: auto; background: #1e1f22;
    padding: 12px 0; display: flex; flex-direction: column; align-items: center; gap: 8px; scrollbar-width: none; }
  .guild a { display: flex; width: 48px; height: 48px; border-radius: 50%; align-items: center; justify-content: center;
    background: #313338; color: #fff; text-decoration: none; font-weight: 600; font-size: 14px; overflow: hidden; }
  .guild.selected a { border-radius: 16px; outline: 2px solid #fff; }
  .guild.home a { background: #5865f2; }
  .separator { width: 32px; height: 2px; background: #35363c; flex: none; }
  aside { width: 240px; flex: none; background: #2b2d31; display: flex; flex-direction: column; }
  aside h2 { margin: 0; padding: 14px 16px; font-size: 15px; color: #f2f3f5; border-bottom: 1px solid #1f2023;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #sidebar-list { list-style: none; margin: 0; padding: 8px; overflow-y: auto; flex: 1; }
  #sidebar-list li a { display: block; padding: 6px 8px; border-radius: 4px; color: #949ba4; text-decoration: none;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #sidebar-list li.selected a, #sidebar-list li a:hover { background: #404249; color: #f2f3f5; }
  #sidebar-list li.category { padding: 16px 8px 4px; font-size: 12px; font-weight: 700; color: #949ba4; }
  #sidebar-list li.depth-1 a { padding-left: 16px; }
  .me { padding: 10px 16px; background: #232428; font-size: 13px; }
  main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  main header { padding: 14px 16px; border-bottom: 1px solid #26272b; display: flex; justify-content: space-between;
    gap: 8px; }
  #channel-title { margin: 0; font-size: 16px; color: #f2f3f5; white-space: nowrap; overflow: hidden;
    text-overflow: ellipsis; }
  #gateway-status { color: #949ba4; font-size: 12px; white-space: nowrap; }
  #message-scroller { flex: 1; overflow-y: auto; }
  #messages { list-style: none; margin: 0; padding: 8px 16px 24px; }
  .message { padding: 4px 0; }
  .message .head { display: flex; gap: 8px; align-items: baseline; }
  .message .author { color: #f2f3f5; font-weight: 600; }
  .message time, .message .edited { color: #949ba4; font-size: 12px; }
  .message .content { white-space: pre-wrap; word-break: break-word; }
  .message .system, .message .reply, .message .forward, .message .extras { color: #949ba4; font-size: 13px; }
  .notice, .post { padding: 12px 0; color: #949ba4; }
  .post a { color: #dbdee1; }
`;

const page = (title, css, body, env) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="icon" href="/favicon.ico">
<style>${css}</style>
<script>window.GLOBAL_ENV = ${JSON.stringify(env).replace(/</g, "\\u003c")};</script>
</head>
<body>
${body}
</body>
</html>
`;

const LOGIN_BODY = `<h1 class="at">Welcome back!</h1>
<p class="at">We're so excited to see you again!</p>
<form id="login-form" novalidate>
  <label class="at" id="email-label" for="email">EMAIL OR PHONE NUMBER</label>
  <input class="at" id="email" name="email" type="text" autocomplete="username" aria-label="Email or Phone Number">
  <label class="at" id="password-label" for="password">PASSWORD</label>
  <input class="at" id="password" name="password" type="password" autocomplete="current-password" aria-label="Password">
  <button class="at" id="submit" type="submit">Log In</button>
</form>
<div class="at" id="error" role="alert" hidden></div>
<form id="mfa-form" hidden novalidate>
  <label class="at" id="mfa-label" for="mfa-code">ENTER DISCORD AUTH CODE</label>
  <input class="at" id="mfa-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" aria-label="Auth code">
  <button class="at" id="mfa-submit" type="submit">Log In</button>
</form>
<div id="captcha" hidden>
  <h2 class="at">Wait! Are you human?</h2>
  <div class="at" id="captcha-box" role="checkbox" aria-checked="false" tabindex="0">
    <span class="tick"></span>I am not a robot
  </div>
</div>
<!--SCRIPT-->`;

const SHELL_BODY = `<div id="app">
  <nav aria-label="Servers" data-list-id="guildsnav" id="guildsnav"></nav>
  <aside>
    <h2 id="sidebar-title">Direct Messages</h2>
    <nav aria-label="Direct Messages" id="sidebar-nav">
      <ul id="sidebar-list" data-list-id="private-channels-uid_1"></ul>
    </nav>
    <div class="me">Logged in as <span id="me-name">…</span></div>
  </aside>
  <main>
    <header><h1 id="channel-title"></h1><span id="gateway-status">starting</span></header>
    <div id="message-scroller" role="log" aria-label="Messages">
      <ol id="messages" data-list-id="chat-messages"></ol>
    </div>
  </main>
</div>
<!--SCRIPT-->`;

/**
 * Create the page handler.
 * @param {{originFor: (req: import("node:http").IncomingMessage) => string, config?: {bootDelayMs?: number}}} params
 */
export function createPages({ originFor, config = {} }) {
  // config.bootDelayMs > 0 delays the page script (token check, redirect, gateway) like the real client's slow boot.
  const scriptTag = (name) => {
    const src = `/assets/${name}.js`;
    const delay = Math.max(0, Math.floor(Number(config.bootDelayMs) || 0));
    if (!delay) return `<script src="${src}"></script>`;
    const loader = `const s = document.createElement("script"); s.src = "${src}"; document.body.append(s);`;
    return `<script>setTimeout(() => { ${loader} }, ${delay});</script>`;
  };
  const withScript = (body, name) => body.replace("<!--SCRIPT-->", scriptTag(name));
  const envFor = (req) => {
    const origin = originFor(req);
    const host = origin.replace(/^https?:\/\//, "");
    return {
      API_ENDPOINT: `//${host}/api`,
      API_VERSION: 9,
      GATEWAY_ENDPOINT: `${origin.replace(/^http/, "ws")}/gateway`,
      WEBAPP_ENDPOINT: `//${host}`,
      CDN_HOST: host,
      ASSET_ENDPOINT: `//${host}`,
      MEDIA_PROXY_ENDPOINT: `//${host}`,
      RELEASE_CHANNEL: "stable",
      BUILD_NUMBER: "470000",
      FAKE_DISCORD: true,
      // test knobs read by login.js: where a finished login lands (Discord sometimes ignores redirect_to)
      LOGIN_LANDING: config.loginLanding || null,
      // read by shell.js: keep a guild cache and send its versions in IDENTIFY (partial READY guilds)
      GUILD_CACHE: config.guildCache === true,
    };
  };

  // Discord / Cloudflare set cookies on every first visit (so a logged-out profile still has cookies). __dcfduid is
  // left to the login page script, which sets it on a successful login.
  const cookieHeaders = (req) => {
    const cookies = String(req.headers.cookie || "");
    const out = [];
    for (const name of ["__sdcfduid", "__cfruid"]) {
      if (!cookies.includes(`${name}=`)) {
        out.push(`${name}=${randomBytes(16).toString("hex")}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`);
      }
    }
    return out.length ? { "set-cookie": out } : {};
  };

  const html = (req, res, body) => {
    const bytes = Buffer.from(body, "utf8");
    res.writeHead(200, {
      ...baseHeaders(),
      "content-type": "text/html; charset=utf-8",
      "content-length": bytes.length,
      "cache-control": "no-store",
      ...cookieHeaders(req),
    });
    res.end(req.method === "HEAD" ? undefined : bytes);
  };

  /**
   * Serve a page path. Returns false when the path is not a page.
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   * @param {URL} url
   * @returns {boolean}
   */
  function handle(req, res, url) {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    const path = url.pathname;
    if (path === "/" || path === "/app") {
      res.writeHead(302, { location: "/channels/@me", "content-length": 0 });
      res.end();
      return true;
    }
    if (path === "/login" || path === "/login/") {
      html(req, res, page("Discord", LOGIN_CSS, withScript(LOGIN_BODY, "login"), envFor(req)));
      return true;
    }
    if (/^\/channels\/(@me|\d+)(\/\d+){0,2}\/?$/.test(path)) {
      html(req, res, page("Discord", SHELL_CSS, withScript(SHELL_BODY, "shell"), envFor(req)));
      return true;
    }
    // Other pages of the logged-in web client (Discord landed a real login on /quest-home on 2026-11-23). Like the
    // real client they are the same app (gateway included), unless landingGateway=false makes them plain pages.
    if (/^\/(quest-home|shop|discovery|store|library)\/?$/.test(path)) {
      if (config.landingGateway === false) {
        html(req, res, page("Discord", SHELL_CSS, `<main><h1 id="channel-title">${path.slice(1)}</h1><p>Plain page (no gateway).</p></main>`, envFor(req)));
      } else {
        html(req, res, page("Discord", SHELL_CSS, withScript(SHELL_BODY, "shell"), envFor(req)));
      }
      return true;
    }
    if (ASSETS[path]) {
      sendBytes(req, res, 200, ASSETS[path], "text/javascript; charset=utf-8", { "cache-control": "no-store" });
      return true;
    }
    if (path === "/favicon.ico") {
      sendBytes(req, res, 200, FAVICON, "image/png", { "cache-control": "public, max-age=86400" });
      return true;
    }
    return false;
  }

  return { handle };
}
