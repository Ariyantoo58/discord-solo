# Discord Solo

A single-user companion for ONE Discord account: connect it (live sign-in in the browser), watch EVERY incoming
message live (read-only: DMs, group DMs, every server channel, threads, forum posts), export everything in one click
("Export all": offline HTML archive + raw JSON + media, the DM list = the Direct Messages panel), and AI on chosen
channels and DMs (THE lead filter, plus the owner's own AI filters). Architecture:
`/home/diaz/Documents/diary/deploys/discord-solo-2026-11/ARCH.md` (0.3.0: section 13). Deploy notes:
`DEPLOY-0.3.0.md` in the same folder. Engine provenance: `UPSTREAM.md`. Archive format: `src/export/FORMAT.md`.

For local setup with a visible Chrome window, follow the [agent setup guide](AGENTS.md).

## Run (Docker, this machine)
```
cp .env.example .env && chmod 600 .env        # fill SOLO_DB_PASSWORD
docker compose up -d db
docker compose build app
docker compose run --rm -it app node scripts/set-owner.js      # the ONE owner login
docker compose up -d app                                       # http://127.0.0.1:18610
```
Sign in, open **Account** (`#/account`), and select **Connect Discord account** to sign in to Discord in the live view.
In **Live** (`#/live`), choose **Manage watched conversations** to assign Leads or AI Filters. In **Export** (`#/export`),
choose **Export all** for a full archive. The other dashboard pages are **Leads** (`#/leads`), **AI Filters** (`#/filter`),
**Claude Accounts** (`#/claude-accounts`), **Settings** (`#/settings`), and **Guide** (`#/guide`).

## Opening the UI (it holds a Discord session: no LAN / public door)
The app answers only at its own address. Any other address (another port, the Dell's LAN IP, a hostname) gets a page
that says how to open it, never the app.
- On the Dell: http://127.0.0.1:18610 (or http://localhost:18610).
- From another computer (e.g. the Mac), an SSH tunnel with the SAME port on both ends, then http://localhost:18610:
  ```
  ssh -N -L 18610:127.0.0.1:18610 <dell>
  ```
  The port is part of the checked address: `-L 9000:127.0.0.1:18610` shows the help page instead of the app. Tested
  with a real OpenSSH client + server on loopback: `node test/e2e/tunnel.e2e.mjs`.

## Stopping / redeploying (safe with an account connected)
`docker compose stop | down | restart | up -d --force-recreate` all close Chrome cleanly (tini -> docker/entrypoint.sh
execs node, which closes Chrome on SIGTERM; `stop_grace_period: 40s`), and the container keeps the hostname
`discord-solo`, so the Discord session survives a recreate. A lock left by a crash is removed at the next start, only
when no Chrome of ours runs. "Stop" in the UI is remembered across restarts.

## Live monitoring (0.3.0)
- Every incoming message is stored and shown live (`MONITOR_STORE_ALL=true`, the compose default; false = DMs + watched
  channels only, as 0.2.0). The Live page filters by server / channel / DMs / "Watched only".
- Big servers (more than 75,000 members, or any server Discord announces with a passive update) stream only to a session
  that opened them: with **Monitor large servers** (enabled by default under **Settings**) Solo opens every one in its Discord tab
  like a person (first 8-20 s after a fresh session, then 8-25 s apart, at most `BIG_SERVER_MAX_OPENS_PER_HOUR` = 30 per
  rolling hour) and goes back to the Direct Messages home right after Discord's client subscribed it. Off = only big
  servers with a watched channel. The opened channel may show as read on the owner's other devices for that moment
  (DEPLOY-0.3.0.md, "Read marking").
- Catch-up after a disconnect: every stored channel that got messages meanwhile (DMs first, then watched channels, then
  the rest), read newest-first like the client (50 per page), to its end, inside the read caps (below). Channels Solo
  first hears of later (a thread found by a live reply, a forum scan, a thread sync, a server back from an outage, a
  big server's channels between Discord's last passive update and the subscription) are caught up too. Reads for
  unwatched server channels stop at `CATCHUP_LOW_SHARE_PERCENT` (60) % of the monitor's share, so DMs and watched
  channels always have room.
- Storage guard: below `STORAGE_PAUSE_FREE_BYTES` (10 GiB) free, or above `STORAGE_MAX_DB_BYTES` (40 GiB) of database,
  unwatched server messages are not stored (still shown live) and not caught up (their gaps wait); below
  `STORAGE_STOP_FREE_BYTES` (3 GiB) nothing new is stored or caught up. Nothing waiting is lost: it is read once there
  is room again. The Account page shows the numbers.

## AI limits (shared office AI): leads + custom AI filters
Leads are judged only for channels / DMs ticked "leads" in the watch picker (off by default), custom AI filters only on
the channels / DMs they are assigned to, both only for posts made after the tick, and together at most
`LEADS_AI_MAX_PER_HOUR` (default 30) / `LEADS_AI_MAX_PER_DAY` (default 200) AI calls. Transient CLI errors pause calls
with increasing backoff. Set both caps to 0 to keep new items queued.

## Export and read limits (account safety)
"Export all" exports everything behind one confirm that shows the estimate (reads, files, duration). The dashboard
defaults to **Latest 50 messages** for DMs. Solo reads the newest 50 messages per conversation or all available messages in a shorter conversation.
If Discord Web loads a smaller initial batch, Solo reads the remaining messages through the shared reader.
The recent history option preselects seven days and can take longer as Solo loads older messages. Unscoped API requests
use the latest 50 messages. Server exports in that mode use known channels and threads.
Server exports include text, announcement, forum, and media channels and their threads.
Full history / all servers / more than 90 days need an explicit confirm.
Message requests and spam requests are only exported with the opt-in. Discord reads (export + the live monitor's
catch-up and thread lookups) are capped together at `READER_EXPORT_MAX_PER_HOUR` (default 1000) /
`READER_EXPORT_MAX_PER_DAY` (default 8000): the export stops `READER_MONITOR_RESERVE_PER_HOUR` / `_PER_DAY` (100 / 800)
short of them, the monitor takes at most `READER_MONITOR_MAX_PER_HOUR` / `_PER_DAY` (500 / 4000). When a cap is reached
the export pauses and continues by itself. Any sign that Discord refuses the account (40001 / 40002 / 40003, a captcha
demand, a Cloudflare block page, 5 refusals in a row) stops every read until the owner checks the account and clicks
**I've checked, resume reads** on **Account**. The export uses one Discord Web tab. For DMs it opens the Direct Messages
view and selects conversations through the sidebar, scrolling the list when needed. If the link is unavailable, it opens
the DM URL. Within a server, Export clicks channel links or categories that are already rendered in the sidebar.
If a channel link is missing, Export uses Discord's channel search to select it.
For threads, including forum and media posts, Export clicks an available link in the current server. If a thread needs a direct
GET, Export opens the target server first and reuses that view for subsequent threads. The shared reader reads up to 50 messages
per page and follows the saved cursor in history modes. Export waits a random 2–5 seconds between conversations.
The shared reader pauses for a random 1–2 minutes after every 20 reads, including reads for live catch-up.
In history modes, Export reads from newest to oldest and saves checkpoints as messages arrive. Opening conversations in Discord Web
can update their read state. Text and announcement channels are capped at the newest 1,000 messages in the selected range.
Individual conversation, thread listing, or media failures leave a downloadable partial ZIP with the available data and a summary
of missing parts. Use **Resume** to retry incomplete histories and thread listings. The latest completed ZIP stays downloadable
while the replacement is being built.

## AI with Claude Code

Install Claude Code in the environment that runs Solo and set `CLAUDE_CLI_PATH` if its executable is outside the PATH.
In **Claude Accounts**, sign in with a Claude account. In **Settings → AI service**, select that account for both Leads
and AI Filters. Messages wait in the queue when the selected account is signed out. Run `node scripts/ai-canary.js
--custom` with Solo's database and data directory to send one synthetic test message.

Solo runs the CLI on the host, and Anthropic processes the text and context of messages assigned to Leads or AI
Filters. Use those features on conversations approved for that processing. The CLI runs without built-in tools, MCP
connectors, or local session history for judgments. Limit filesystem permissions on `$DATA_DIR/claude-cli` to the
Solo service account and trusted administrators, especially when the workspace grants access to other users.

The Claude account flow is for the local Solo owner. A customer-facing deployment needs authentication and terms
that cover Claude integration in a product. [Anthropic deployment and authentication terms](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)

## Run (Windows desktop)

From PowerShell on the Windows desktop, run `npm.cmd run start:windows`. The launcher starts only the PostgreSQL service
in Docker Desktop and opens Chrome on Windows when Discord monitoring starts. It reuses the Compose database volume
and the local `runtime/discord-solo-preview/app-data` directory on each restart. See [AGENTS.md](AGENTS.md) for setup.

## Run (dev, host)
```
docker compose up -d db
npm install && npm --prefix web install && npm --prefix web run build
set -a; . ./.env; set +a; export DATABASE_URL=postgres://solo:$SOLO_DB_PASSWORD@127.0.0.1:18611/discord_solo
node scripts/set-owner.js && node src/main.js
```

## Tests against simulated Discord and AI
On this Dell run each heavy one as `flock /home/diaz/.cache/claude-heavy.lock nice -n 15 <command>` (one at a time).
The integration and E2E tests use the compose Postgres (127.0.0.1:18611, their own databases); `SOLO_TEST_PG=postgres://
user:pw@host:port` points them at a throwaway Postgres instead (it needs a database `discord_solo` to connect to).
```
npx vitest run                                  # unit + integration (real Postgres, database discord_solo_test)
node test/fake-discord/selfcheck.mjs            # the fake Discord itself
SOLO_TEST_MODE=1 DISCORD_ORIGIN=http://127.0.0.1:18640 DISCORD_GATEWAY_HOSTS=127.0.0.1:18640 \
  node test/e2e/engine-smoke.e2e.mjs            # the engine alone in a real Chrome
node test/e2e/export-history.e2e.mjs          # browser pagination, restart, and the resulting ZIP
node test/e2e/viewer-file.e2e.mjs               # the offline archive viewer from file://
node test/e2e/full.e2e.mjs                      # the whole app in a real browser against the fake Discord
node test/e2e/blockers-engine.e2e.mjs [--long]  # login landings (Quests, 2FA, captcha, wrong account) + outages
node test/e2e/tunnel.e2e.mjs                    # access through a real SSH tunnel (user-level sshd on loopback)
# The real image + compose file against fake Discord / AI containers (test project discord-solo-e2e only):
docker build -t discord-solo:fix-test .
E2E_HOLDS_HEAT_LOCK=1 node test/docker/b2-recreate.e2e.mjs --image discord-solo:fix-test   # stop / recreate with Chrome running
E2E_HOLDS_HEAT_LOCK=1 node test/docker/firstday.e2e.mjs --image discord-solo:fix-test      # the owner's first day, B1-B6
```
