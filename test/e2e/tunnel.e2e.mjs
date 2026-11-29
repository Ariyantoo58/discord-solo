// B5 (FIXLIST-2026-11-24): reaching Solo from another computer through an SSH tunnel, tested on this machine with a
// real OpenSSH client + server, nothing exposed: a throwaway, user-level sshd on 127.0.0.1:<port> with its own host
// key and its own authorized_keys (forwarding to the app's port only, no shell), in a scratch folder that is deleted
// afterwards. ~/.ssh and the system sshd are not touched.
// "The Mac" = the tunnel's local end on 127.0.0.1:18660, the app ("the Dell") listens ONLY on 127.0.0.3:18660, so any
// page that loads at http://localhost:18660 came through ssh. Same port on both ends = the documented command
//   ssh -N -L 18660:127.0.0.1:18660 <dell>   (here: -L 127.0.0.1:18660:127.0.0.3:18660, the target moved to .3 so
//   both ends fit on one machine).
// A different local port (18661) and the app's own IP are refused WITH the readable help page.
// Usage: node test/e2e/tunnel.e2e.mjs
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "patchright";
import { appEnv, freshDatabase, makeChecker, ROOT, setOwner, sleep, startApp, waitFor } from "./lib.mjs";

const SSHD_PORT = 2222;
const APP_HOST = "127.0.0.3";
const PORT = 18660;
const WRONG_PORT = 18661;
const SCREENS = "/home/diaz/Documents/diary/deploys/discord-solo-2026-11/screens/fix-2026-11-24";
const OWNER = { username: "victor", password: "tunnel-owner-passphrase-1" };
const check = makeChecker();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solo-tunnel-"));
const children = [];
let app;
let browser;

const portOpen = (port, host = "127.0.0.1") =>
  new Promise((resolve) => {
    const s = net.connect({ port, host }, () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
  });

function startChild(cmd, argv, logName) {
  const out = fs.openSync(path.join(dir, logName), "a");
  const child = spawn(cmd, argv, { stdio: ["ignore", out, out] });
  children.push(child);
  return child;
}

try {
  fs.mkdirSync(SCREENS, { recursive: true });
  // 1. Keys + a user-level sshd that can only forward to the app's port.
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "host_ed25519")]);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "client_ed25519")]);
  const pub = fs.readFileSync(path.join(dir, "client_ed25519.pub"), "utf8").trim();
  fs.writeFileSync(path.join(dir, "authorized_keys"), `restrict,port-forwarding,permitopen="${APP_HOST}:${PORT}" ${pub}\n`, { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, "sshd_config"),
    [
      `Port ${SSHD_PORT}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${path.join(dir, "host_ed25519")}`,
      `PidFile ${path.join(dir, "sshd.pid")}`,
      `AuthorizedKeysFile ${path.join(dir, "authorized_keys")}`,
      `AllowUsers ${os.userInfo().username}`,
      "PubkeyAuthentication yes",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "StrictModes no",
      "AllowTcpForwarding local",
      `PermitOpen ${APP_HOST}:${PORT}`,
      "GatewayPorts no",
      "X11Forwarding no",
      "AllowAgentForwarding no",
      "PermitTTY no",
      "ForceCommand /bin/false",
      "LogLevel VERBOSE",
      "",
    ].join("\n")
  );
  startChild("/usr/sbin/sshd", ["-D", "-e", "-f", path.join(dir, "sshd_config")], "sshd.log");
  await waitFor(() => portOpen(SSHD_PORT), { timeoutMs: 10_000, label: "sshd listening" });

  // 2. The app ("the Dell"), listening only on 127.0.0.3; default PUBLIC_ORIGIN (its port on 127.0.0.1 / localhost).
  const dbUrl = await freshDatabase("discord_solo_tunnel");
  const env = appEnv({ port: PORT, dbUrl, dataDir: path.join(dir, "data"), fakeOrigin: "http://127.0.0.1:9", aiUrl: "", aiKey: "" });
  env.HOST = APP_HOST;
  delete env.PUBLIC_ORIGIN; // the default: http://127.0.0.1:18660, http://localhost:18660
  env.AUTO_START_REALTIME = "false";
  setOwner(env, OWNER.username, OWNER.password);
  // Polled at its own IP (refused with the 403 help page by design; 2b3d52f answered 200): any answer = it listens.
  app = await startApp(env, path.join(dir, "app.log"), { base: `http://${APP_HOST}:${PORT}`, isReady: (r) => r.status === 403 || r.ok });
  check.pass("stack up", `user-level sshd 127.0.0.1:${SSHD_PORT}, app on ${APP_HOST}:${PORT} only`);

  // 3. The tunnels, exactly the documented shape (same port both ends) + a wrong one (another local port).
  const sshArgs = (local) => [
    "-N",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=no",
    "-o", `UserKnownHostsFile=${path.join(dir, "known_hosts")}`,
    "-o", "ExitOnForwardFailure=yes",
    "-i", path.join(dir, "client_ed25519"),
    "-p", String(SSHD_PORT),
    "-L", `127.0.0.1:${local}:${APP_HOST}:${PORT}`,
    `${os.userInfo().username}@127.0.0.1`,
  ];
  startChild("ssh", sshArgs(PORT), "ssh-same-port.log");
  startChild("ssh", sshArgs(WRONG_PORT), "ssh-wrong-port.log");
  await waitFor(async () => (await portOpen(PORT)) && (await portOpen(WRONG_PORT)), { timeoutMs: 15_000, label: "tunnel ends listening" });
  const listeners = execFileSync("ss", ["-ltnp"], { encoding: "utf8" }).split("\n").filter((l) => l.includes(`:${PORT} `) || l.includes(`:${WRONG_PORT} `));

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();

  await check.step("B5: through the tunnel with the SAME port (http://localhost:18660): owner login, live websocket, an action", async () => {
    await page.goto(`http://localhost:${PORT}/`);
    await page.waitForSelector('input[name="username"]');
    if (await page.locator('[data-testid="access-warning"]').count()) throw new Error("the login page warns about the address");
    await page.fill('input[name="username"]', OWNER.username);
    await page.fill('input[name="password"]', OWNER.password);
    await page.click('button[type="submit"]');
    await page.waitForSelector('[data-testid="btn-login"]');
    await waitFor(async () => !(await page.textContent('[data-testid="conn-pill"]')).includes("offline"), { timeoutMs: 15_000, label: "websocket connected" });
    const r = await page.evaluate(async () => {
      const res = await fetch("/api/watch", { method: "PUT", headers: { "X-Solo": "1", "Content-Type": "application/json" }, body: JSON.stringify({ items: [] }) });
      return res.status;
    });
    if (r !== 200) throw new Error(`a POST-like action through the tunnel got ${r}`);
    await page.screenshot({ path: path.join(SCREENS, "b5-tunnel-same-port-ok.png") });
    const sshListens = listeners.some((l) => l.includes(`127.0.0.1:${PORT}`) && l.includes("ssh"));
    return `login + websocket + PUT ok; 127.0.0.1:${PORT} is ssh's listener: ${sshListens}`;
  });

  await check.step("B5 REGRESSION: a tunnel with ANOTHER local port shows the readable help page, not the app", async () => {
    const p2 = await context.newPage();
    const res = await p2.goto(`http://localhost:${WRONG_PORT}/`);
    if (res.status() !== 403) throw new Error(`status ${res.status()}`);
    await p2.waitForSelector('[data-testid="access-help"]');
    const text = await p2.textContent("body");
    for (const needle of [`http://127.0.0.1:${PORT}`, `ssh -N -L ${PORT}:127.0.0.1:${PORT}`, `http://localhost:${PORT}`]) {
      if (!text.includes(needle)) throw new Error(`help text lacks ${needle}`);
    }
    await p2.screenshot({ path: path.join(SCREENS, "b5-tunnel-wrong-port-help.png") });
    await p2.close();
    return "403 + help page (address + same-port tunnel command)";
  });

  await check.step("B5: the app's own IP (like a LAN address) is refused with the same help page", async () => {
    const p3 = await context.newPage();
    const res = await p3.goto(`http://${APP_HOST}:${PORT}/`);
    if (res.status() !== 403) throw new Error(`status ${res.status()}`);
    await p3.waitForSelector('[data-testid="access-help"]');
    await p3.close();
  });
} catch (error) {
  check.fail("harness", error?.stack || String(error));
} finally {
  await browser?.close().catch(() => {});
  await app?.stop().catch(() => {});
  for (const c of children) c.kill("SIGTERM");
  await sleep(500);
  const sshdLog = fs.existsSync(path.join(dir, "sshd.log")) ? fs.readFileSync(path.join(dir, "sshd.log"), "utf8") : "";
  const accepted = (sshdLog.match(/Accepted publickey/g) || []).length;
  console.log(`  (sshd: ${accepted} key logins accepted; scratch folder removed)`);
  fs.rmSync(dir, { recursive: true, force: true });
  const failed = check.results.filter((r) => !r.ok);
  console.log(`\n${check.results.length - failed.length}/${check.results.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
}
