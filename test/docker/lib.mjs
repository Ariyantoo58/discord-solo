// Helpers for the Docker E2E runs (test only). Every compose call is pinned to the TEST project discord-solo-e2e (its own
// containers, volumes, loopback ports) on top of the app's own compose file: production (project discord-solo) is
// never touched. Heavy commands go through the shared heat lock (flock) like everything else on this Dell.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const PROJECT = "discord-solo-e2e";
export const APP = "http://127.0.0.1:18750";
export const FAKE = "http://127.0.0.1:18759"; // the fake Discord itself (control API)
export const FAKES = "http://127.0.0.1:18762"; // outage proxy + AI stub control
export const APP_CONTAINER = "discord-solo-e2e-app";
// E2E_SCREENS = a run's own folder (the default is the 2026-11-24 dated set, which a later run must not overwrite).
export const SCREENS = process.env.E2E_SCREENS || "/home/diaz/Documents/diary/deploys/discord-solo-2026-11/screens/fix-2026-11-24";
export const HEAT_LOCK = "/home/diaz/.cache/claude-heavy.lock";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * docker compose for the TEST project. composeFile = the app compose file under test (default: the working tree's;
 * for a red run on 2b3d52f, that commit's file). image = SOLO_TEST_IMAGE.
 */
export function compose(args, { image, composeFile = path.join(ROOT, "docker-compose.yml"), env = {}, heavy = false, allowFail = false } = {}) {
  if (!image) throw new Error("compose(): image is required");
  const argv = [
    "compose",
    "-p",
    PROJECT,
    "--project-directory",
    ROOT,
    "--env-file",
    path.join(ROOT, "test/docker/e2e.env"),
    "-f",
    composeFile,
    "-f",
    path.join(ROOT, "test/docker/compose.test.yml"),
    ...args,
  ];
  if (argv[2] !== PROJECT) throw new Error("refusing: not the test project");
  // The whole run usually holds the heat lock already (flock ... node test/docker/x.mjs, E2E_HOLDS_HEAT_LOCK=1): then a
  // nested flock on the same file would wait for ever.
  const lock = heavy && process.env.E2E_HOLDS_HEAT_LOCK !== "1";
  const cmd = lock ? "flock" : "docker";
  const full = lock ? [HEAT_LOCK, "nice", "-n", "15", "docker", ...argv] : argv;
  const r = spawnSync(cmd, full, { cwd: ROOT, env: { ...process.env, SOLO_TEST_IMAGE: image, ...env }, encoding: "utf8", timeout: 15 * 60_000 });
  if (r.status !== 0 && !allowFail) throw new Error(`docker ${argv.slice(0, 12).join(" ")} ... failed (${r.status}): ${(r.stderr || "").slice(-800)}`);
  return r;
}

export function docker(args, { allowFail = false } = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: 5 * 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !allowFail) throw new Error(`docker ${args.join(" ")} failed: ${(r.stderr || "").slice(-500)}`);
  return r.stdout || "";
}

/** A container's whole log, stdout AND stderr (the app writes warn / error lines to stderr). */
export function containerLog(container = APP_CONTAINER, extra = []) {
  const r = spawnSync("docker", ["logs", ...extra, container], { encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return `${r.stdout || ""}${r.stderr || ""}`;
}

export async function waitFor(fn, { timeoutMs = 60_000, everyMs = 500, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ""}`);
}

export async function waitApp(timeoutMs = 120_000) {
  return waitFor(async () => (await fetch(`${APP}/api/auth/state`)).ok, { timeoutMs, label: "app answers" });
}

export function setOwner(username, password) {
  execFileSync("docker", ["exec", "-e", `SOLO_OWNER_USERNAME=${username}`, "-e", `SOLO_OWNER_PASSWORD=${password}`, APP_CONTAINER, "node", "scripts/set-owner.js"], {
    stdio: "pipe",
  });
}

/** A tiny API client with the session cookie, the CSRF header and our Origin (like the UI). */
export function apiClient(base = APP) {
  let cookie = "";
  const call = async (p, { method = "GET", body } = {}) => {
    const res = await fetch(`${base}/api${p}`, {
      method,
      headers: { "x-solo": "1", origin: base, ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };
  return {
    call,
    async login(username, password) {
      const r = await call("/auth/login", { method: "POST", body: { username, password } });
      if (r.status !== 200) throw new Error(`app login ${r.status} ${JSON.stringify(r.json)}`);
      return r;
    },
    status: async () => (await call("/status")).json,
  };
}

export async function fakeControl(op, body) {
  const get = body === undefined && (op === "state" || op === "world-summary" || op.startsWith("requests"));
  const res = await fetch(`${FAKE}/_fake/control/${op}`, {
    method: get ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: get ? undefined : JSON.stringify(body || {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`fake control ${op} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

export async function fakes(p, body) {
  const res = await fetch(`${FAKES}${p}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`fakes ${p} -> ${res.status}`);
  return res.json();
}

/** Follow a container's log into a file (survives the container being removed). Returns stop(). */
export function followLogs(container, file) {
  const out = fs.openSync(file, "a");
  const child = spawn("docker", ["logs", "-f", "--timestamps", container], { stdio: ["ignore", out, out] });
  return () => {
    child.kill("SIGTERM");
    fs.closeSync(out);
  };
}

/** The Chrome profile lock in the test volume, read by a throwaway container (works while the app is down). */
export function profileLock(image) {
  return docker(
    [
      "run",
      "--rm",
      "--cpus",
      "0.5",
      "--entrypoint",
      "sh",
      "-v",
      `${PROJECT}_discord-solo-data:/data`,
      image,
      "-c",
      "for f in /data/profile/SingletonLock /data/profile/SingletonSocket /data/profile/SingletonCookie; do [ -L \"$f\" ] && echo \"$(basename $f) -> $(readlink $f)\"; done; true",
    ],
    { allowFail: true }
  ).trim();
}

/** Processes in the app container (from the host: docker top). */
export function appProcesses() {
  return docker(["top", APP_CONTAINER, "-o", "pid,ppid,comm,args"], { allowFail: true });
}

export function heat() {
  try {
    return Number(execFileSync("sensors", { encoding: "utf8" }).match(/Package id 0:\s+\+([\d.]+)/)?.[1] || 0);
  } catch {
    return 0;
  }
}

export async function coolDown(max = 85) {
  for (let i = 0; i < 30; i += 1) {
    const t = heat();
    if (!t || t <= max) return;
    console.log(`  (cooling down: package ${t} C)`);
    await sleep(60_000);
  }
}

/** Drive the live login screencast in the UI like a person (click the fields, type, click the captcha if shown). */
export async function connectDiscordInUi(page, { email, password, captcha = false, shot = async () => {} } = {}) {
  await page.click('[data-testid="btn-login"]');
  await page.waitForSelector('[data-testid="login-status"][data-state="waiting_user"]', { timeout: 120_000 });
  const canvas = page.locator('[data-testid="login-canvas"]');
  await waitFor(async () => (await canvas.evaluate((c) => c.width > 100)) && !(await page.locator(".screencast-wait").count()), { label: "first frame", timeoutMs: 60_000 });
  await sleep(1500);
  await shot("screencast-login-form");
  const box = await canvas.boundingBox();
  const at = async (x, y) => page.mouse.click(box.x + box.width * x, box.y + box.height * y);
  await at(0.5, 0.35);
  await page.keyboard.type(email, { delay: 20 });
  await at(0.5, 0.45);
  await page.keyboard.type(password, { delay: 20 });
  await at(0.5, 0.55);
  if (captcha) {
    await sleep(2500);
    await shot("screencast-captcha");
    for (let i = 0; i < 4; i += 1) {
      await at(0.5, 0.7);
      const done = await page
        .waitForSelector('[data-testid="login-status"][data-state="verifying"], [data-testid="login-status"][data-state="connected"], [data-testid="login-status"][data-state="success"]', { timeout: 8000 })
        .then(() => true)
        .catch(() => false);
      if (done) break;
    }
  }
  await page.waitForSelector('[data-testid="login-status"][data-state="connected"]', { timeout: 120_000 });
}
