// Create or replace THE owner login (install time). Interactive (hidden password prompt), or non-interactive with
// SOLO_OWNER_USERNAME + SOLO_OWNER_PASSWORD in the environment of this one command. Replacing the owner closes
// every session. Usage: node scripts/set-owner.js   (Docker: docker compose run --rm -it app node scripts/set-owner.js)
import readline from "node:readline";
import { setOwner } from "../src/auth/auth-service.js";
import { migrate } from "../src/db/migrate.js";
import { closeDb } from "../src/db/pool.js";

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (text) => {
        if (text.includes(question)) rl.output.write(text);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer);
    });
  });
}

try {
  await migrate();
  let username = process.env.SOLO_OWNER_USERNAME;
  let password = process.env.SOLO_OWNER_PASSWORD;
  if (!username || !password) {
    if (!process.stdin.isTTY) throw new Error("no TTY: set SOLO_OWNER_USERNAME and SOLO_OWNER_PASSWORD for this command");
    username = (await ask("Email / username pemilik (3-64: huruf, angka, . _ - @ +): ")).trim();
    password = await ask("Password (min 12 karakter): ", { hidden: true });
    const again = await ask("Ulangi password: ", { hidden: true });
    if (password !== again) throw new Error("password tidak sama");
  }
  const result = await setOwner(username, password);
  console.log(`OK: pemilik "${result.username}" disimpan; semua sesi lama ditutup.`);
} catch (error) {
  console.error(`GAGAL: ${error.code || error.message}${error.problems ? ` (${error.problems.join(", ")})` : ""}`);
  process.exitCode = 1;
} finally {
  await closeDb().catch(() => {});
}
