// Small key -> JSON settings in the `setting` table (the AI settings keep their own accessors in leads/ai-client.js).
import { q } from "../db/pool.js";

export async function getSetting(key, fallback = null) {
  const { rows } = await q("SELECT value FROM setting WHERE key = $1", [key]);
  return rows[0] ? rows[0].value : fallback;
}

export async function setSetting(key, value) {
  await q(
    `INSERT INTO setting (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)]
  );
  return value;
}

export async function deleteSetting(key) {
  await q("DELETE FROM setting WHERE key = $1", [key]);
}
