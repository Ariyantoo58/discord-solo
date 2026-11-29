import { createApp } from "./app.js";
import log from "./log.js";

const app = await createApp();
await app.listen();

// B2: in the container this process is the direct child of tini (docker/entrypoint.sh execs node), so `docker stop`
// / `compose down` / a recreate deliver SIGTERM here and Chrome is closed cleanly before the container ends
// (compose stop_grace_period 45 s > this 35 s force-exit; every step inside is bounded, usually done in 1-3 s; if a rare
// worst case ever hits the force-exit, Chrome is killed and the next start removes its lock).
let stopping = false;
async function shutdown(signal, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  const force = setTimeout(() => {
    log.error("shutdown took too long; exiting");
    process.exit(1);
  }, 35_000);
  force.unref();
  try {
    await app.close();
    log.info("shutdown complete", { signal });
  } finally {
    process.exit(exitCode);
  }
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", (error) => log.error("unhandled rejection", { error }));
// Patchright's client throws (asynchronously, uncatchable) when the browser answers for an object whose page was
// already closed ("Cannot find parent object page@... to create disposable@..."): that one message is dropped and the
// connection keeps working, so it is logged, not fatal. Anything else: close Chrome cleanly, then exit.
const PATCHRIGHT_CLOSED_PARENT = /^Cannot find (parent )?object \S+ to (create|call)/;
process.on("uncaughtException", (error) => {
  if (PATCHRIGHT_CLOSED_PARENT.test(String(error?.message || ""))) {
    log.warn("browser driver: an answer for an already closed page was dropped", { error: error.message });
    return;
  }
  log.error("uncaught exception; shutting down", { error });
  shutdown("uncaughtException", 1);
});
