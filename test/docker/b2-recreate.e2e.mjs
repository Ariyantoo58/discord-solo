// B2 (FIXLIST-2026-11-24) on the REAL image + compose definition: with Chrome running (a fake Discord account
// connected), every way the container is stopped or replaced must close Chrome cleanly and come back connected with
// the same session (no new Discord login): compose down + up, up --force-recreate, restart, a hard kill, and a stale
// lock left by a container with another hostname. Runs the TEST project only (test/docker/compose.test.yml).
// Usage: node test/docker/b2-recreate.e2e.mjs --image discord-solo:fix-test [--compose <app compose file>] [--quick]
//   red run on 2b3d52f: --image discord-solo:0.1.0 --compose <2b3d52f's docker-compose.yml> --quick
import fs from "node:fs";
import path from "node:path";
import { chromium } from "patchright";
import { makeChecker } from "../e2e/lib.mjs";
import {
  APP,
  APP_CONTAINER,
  apiClient,
  appProcesses,
  compose,
  connectDiscordInUi,
  containerLog,
  coolDown,
  docker,
  fakeControl,
  followLogs,
  PROJECT,
  profileLock,
  ROOT,
  setOwner,
  sleep,
  waitApp,
  waitFor,
} from "./lib.mjs";

const args = process.argv.slice(2);
const flag = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const IMAGE = flag("image", "discord-solo:fix-test");
const COMPOSE_FILE = path.resolve(flag("compose", path.join(ROOT, "docker-compose.yml")));
const QUICK = args.includes("--quick");
const RUN = path.join(ROOT, "runtime", `b2-${IMAGE.replace(/[^a-z0-9]+/gi, "_")}-${Date.now()}`);
fs.mkdirSync(RUN, { recursive: true });
const OWNER = { username: "victor", password: "b2-owner-passphrase-1" };
const check = makeChecker();
const opts = { image: IMAGE, composeFile: COMPOSE_FILE };
let api;
let browser;
let accountId;

async function connectedAgain(label, { logins }) {
  await waitApp(180_000);
  api = apiClient();
  await api.login(OWNER.username, OWNER.password);
  const st = await waitFor(
    async () => {
      const s = await api.status();
      return s?.connection?.state === "connected" ? s : null;
    },
    { timeoutMs: 120_000, everyMs: 1000, label: `${label}: realtime connected again` }
  ).catch(async (error) => {
    const s = await api.status().catch(() => null);
    throw new Error(`${error.message}; state ${s?.connection?.state} (${s?.connection?.lastError || s?.connection?.gateway?.failedReason || "-"})`);
  });
  if (st.account.discordUserId !== accountId) throw new Error(`account changed: ${st.account.discordUserId}`);
  const fakeState = await fakeControl("state");
  if (fakeState.logins !== logins) throw new Error(`a new Discord login happened (${logins} -> ${fakeState.logins}): the session was lost`);
  return st;
}

function logHas(file, re) {
  return re.test(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
}

try {
  await coolDown();
  // Fresh TEST project (its own volumes only; production is project discord-solo and is never named here).
  compose(["down", "-v", "--remove-orphans"], { ...opts, allowFail: true });
  compose(["up", "-d", "--no-build"], { ...opts, heavy: true });
  await waitApp(180_000);
  setOwner(OWNER.username, OWNER.password);
  api = apiClient();
  await api.login(OWNER.username, OWNER.password);
  check.pass("stack up", `${IMAGE} with ${path.relative(ROOT, COMPOSE_FILE) || COMPOSE_FILE}; project ${PROJECT}`);

  await check.step("connect a FAKE Discord account through the live login (Chrome running in the container)", async () => {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    await page.goto(APP);
    await page.fill('input[name="username"]', OWNER.username);
    await page.fill('input[name="password"]', OWNER.password);
    await page.click('button[type="submit"]');
    await page.waitForSelector('[data-testid="btn-login"]');
    const summary = await fakeControl("world-summary");
    await connectDiscordInUi(page, summary.credentials);
    const st = await waitFor(async () => {
      const s = await api.status();
      return s?.connection?.state === "connected" ? s : null;
    }, { timeoutMs: 90_000, label: "connected" });
    accountId = st.account.discordUserId;
    await context.close();
    const procs = appProcesses();
    if (!/chrome/.test(procs)) throw new Error("no Chrome process in the container");
    const lock = docker(["exec", APP_CONTAINER, "sh", "-c", "readlink /data/profile/SingletonLock || true"]).trim();
    return `account ${accountId}; Chrome running; lock ${lock}`;
  }, { critical: true });

  const ops = [
    {
      // `down app`: the app container is stopped and removed like a full `down` does (the volumes stay); the fakes
      // container keeps running, so the fake Discord keeps the session it issued (a full down would reset it).
      name: "compose down + up (container removed, volumes kept)",
      run: async (logFile) => {
        compose(["down", "app"], { ...opts, heavy: true });
        const lock = profileLock(IMAGE);
        fs.appendFileSync(logFile, `\n[test] lock after down: ${lock || "none"}\n`);
        if (lock && !args.includes("--no-lock-check")) throw new Error(`Chrome was killed: its profile lock is still there after the stop (${lock})`);
        compose(["up", "-d", "--no-build", "app"], { ...opts, heavy: true });
      },
    },
    { name: "up -d --force-recreate (a redeploy) with Chrome running", run: () => compose(["up", "-d", "--no-build", "--force-recreate", "app"], { ...opts, heavy: true }) },
    ...(QUICK
      ? []
      : [
          { name: "restart (same container)", run: () => compose(["restart", "app"], { ...opts, heavy: true }) },
          {
            name: "a hard kill (SIGKILL, crash-like): the restart policy brings it back",
            run: async () => {
              docker(["kill", "-s", "KILL", APP_CONTAINER]);
              await sleep(3000);
              const state = docker(["inspect", "-f", "{{.State.Status}}", APP_CONTAINER], { allowFail: true }).trim();
              if (state !== "running") compose(["start", "app"], opts);
            },
            hardKill: true,
          },
          {
            name: "a stale lock of ANOTHER hostname in the profile (an old container) is cleaned up",
            run: async () => {
              compose(["stop", "app"], { ...opts, heavy: true });
              docker([
                "run", "--rm", "--cpus", "0.5", "--user", "10001", "--entrypoint", "sh", "-v", `${PROJECT}_discord-solo-data:/data`, IMAGE,
                "-c", "ln -sfn 0123456789ab-45 /data/profile/SingletonLock && ln -sfn /tmp/.com.google.Chrome.dead/SingletonSocket /data/profile/SingletonSocket",
              ]);
              const lock = profileLock(IMAGE);
              if (!/0123456789ab-45/.test(lock)) throw new Error(`could not plant the foreign lock: ${lock}`);
              compose(["start", "app"], { ...opts, heavy: true });
            },
            foreignLock: true,
          },
        ]),
  ];

  for (const op of ops) {
    await coolDown();
    const logFile = path.join(RUN, `${op.name.replace(/[^a-z0-9]+/gi, "_").slice(0, 60)}.log`);
    const before = await fakeControl("state");
    const stopLogs = followLogs(APP_CONTAINER, logFile);
    await sleep(500);
    const ok = await check.step(`B2: ${op.name} -> connected again, same session, no new login`, async () => {
      const t = Date.now();
      await op.run(logFile);
      await sleep(1500);
      stopLogs();
      const st = await connectedAgain(op.name, { logins: before.logins });
      // Only the lines written since this op started (docker logs -f of a restarted container repeats its history).
      const after = fs.readFileSync(logFile, "utf8").split("\n").filter((l) => Date.parse(l.slice(0, 30)) >= t - 1000).join("\n");
      const clean = /"shutdown complete"/.test(after) && /\[browser\] closed/.test(after);
      if (!op.hardKill && !op.foreignLock && !clean) throw new Error("no clean shutdown in the old container's log (Chrome not closed by node)");
      const newLog = containerLog(APP_CONTAINER, ["--since", new Date(t - 1000).toISOString()]);
      const reclaimed = /removed a stale Chrome profile lock/.test(newLog);
      if (op.foreignLock && !reclaimed) throw new Error("the foreign lock was not reported as removed");
      if (!op.hardKill && !op.foreignLock && reclaimed) throw new Error("a stale lock had to be removed after a stop that should have been clean");
      return `back in ${((Date.now() - t) / 1000).toFixed(0)} s; READY ${st.connection.gateway.readies}, RESUMED ${st.connection.gateway.resumes}${clean ? "; old container: clean shutdown (Chrome closed)" : ""}${reclaimed ? "; stale lock removed at start" : ""}`;
    });
    if (!ok) {
      fs.writeFileSync(path.join(RUN, "after-fail.log"), docker(["logs", "--tail", "200", APP_CONTAINER], { allowFail: true }));
      if (QUICK) break;
    }
  }
} catch (error) {
  check.fail("harness", error?.stack || String(error));
} finally {
  await browser?.close().catch(() => {});
  try {
    fs.writeFileSync(path.join(RUN, "final-app.log"), docker(["logs", "--tail", "400", APP_CONTAINER], { allowFail: true }));
  } catch {
    // ignore
  }
  if (!args.includes("--keep")) compose(["down", "-v", "--remove-orphans"], { ...opts, allowFail: true });
  const failed = check.results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(RUN, "results.json"), JSON.stringify(check.results, null, 2));
  console.log(`\n${check.results.length - failed.length}/${check.results.length} passed; artifacts in ${RUN}`);
  process.exitCode = failed.length ? 1 : 0;
}
