// THE lead filter for Discord Solo: copy jala's live filter (read-only) or a seed file into Solo, in one command.
//
//   npm run filter:from-jala          = node scripts/seed-lead-filter.js --from-jala --apply
//       reads jala's app_settings.lead_filter over `ssh jala` (SELECT only), checks it (shape + version = hash of its
//       fields), writes seed/lead_filter_seed.json (what a fresh install seeds) and replaces the filter in Solo's DB.
//   node scripts/seed-lead-filter.js --file <seed.json> --apply     the same from a file (e.g. a 2.4.3 seed)
//   node scripts/seed-lead-filter.js --status                       the version in the seed file and in Solo's DB
//   (without --apply nothing is written anywhere; the check result is printed)
//
// Runs on the HOST (needs `ssh jala` for --from-jala). Solo's DB: DATABASE_URL, else the compose DB on
// 127.0.0.1:18611 with SOLO_DB_PASSWORD from ./.env. The running app picks the new filter up within 15 s.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED_FILE = path.join(ROOT, "seed/lead_filter_seed.json");
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const fileArg = args.includes("--file") ? args[args.indexOf("--file") + 1] : null;

if (!process.env.DATABASE_URL) {
  const env = fs.existsSync(path.join(ROOT, ".env")) ? fs.readFileSync(path.join(ROOT, ".env"), "utf8") : "";
  const pw = env.match(/^SOLO_DB_PASSWORD=(.+)$/m)?.[1]?.trim();
  if (pw) process.env.DATABASE_URL = `postgres://solo:${encodeURIComponent(pw)}@127.0.0.1:18611/discord_solo`;
}
process.env.LOG_LEVEL = process.env.LOG_LEVEL || "warn";

const { validateSeed, replaceLeadFilter, getLeadFilter } = await import("../src/leads/filter-store.js");
const { closeDb } = await import("../src/db/pool.js");

function fromJala() {
  const sql = "SELECT value::text FROM app_settings WHERE feature = 'lead_filter';\n";
  const remote = `docker exec -i discord-servers-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -P pager=off -tA'`;
  const out = execFileSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=40", "jala", remote], {
    input: sql,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (!out.trim()) throw new Error("jala has no lead_filter row");
  return out.trim();
}

const summary = (value) => ({
  version: value.version,
  model: value.model,
  effort: value.effort,
  textChars: value.text.length,
  firstLine: value.text.split("\n")[0].slice(0, 100),
  title: value.text.split("\n")[1]?.slice(0, 120),
});

try {
  if (has("--status")) {
    const file = validateSeed(fs.readFileSync(SEED_FILE, "utf8"));
    const db = await getLeadFilter();
    console.log(JSON.stringify({ seedFile: file.ok ? file.version : file.error, db: db.ok ? db.filter.version : db.error }));
  } else {
    if (!has("--from-jala") && !fileArg) throw new Error("usage: --from-jala | --file <path> [--apply] | --status");
    const raw = has("--from-jala") ? fromJala() : fs.readFileSync(fileArg, "utf8");
    const seed = validateSeed(raw);
    if (!seed.ok) throw new Error(`refused: ${seed.error} (${seed.detail})`);
    console.log(JSON.stringify({ source: has("--from-jala") ? "jala app_settings.lead_filter (read-only)" : fileArg, ...summary(seed.value) }));
    if (has("--apply")) {
      const pretty = `${JSON.stringify(seed.value, null, 2)}\n`;
      fs.writeFileSync(SEED_FILE, pretty);
      const result = await replaceLeadFilter(seed.value);
      if (!result.ok) throw new Error(`DB refused: ${result.error}`);
      console.log(JSON.stringify({ applied: true, seedFile: path.relative(ROOT, SEED_FILE), dbVersion: result.version }));
    } else {
      console.log("check only: add --apply to write the seed file and Solo's DB");
    }
  }
} catch (error) {
  console.error(`FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  await closeDb().catch(() => {});
}
