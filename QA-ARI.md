# Discord Solo 0.3.0 QA with a real Discord account for Ari

Version 0.3.0, commit f143dfd, November 27, 2026. Solo monitors incoming messages for one Discord account, exports them in one click, and uses AI to flag opportunities or apply custom rules in selected channels and DMs. This guide records QA with a real account and subsequent simulated runs.

## 0. Before testing

- Use a real secondary Discord account. Automated sign-in can trigger a CAPTCHA or account lock, so keep primary accounts and client accounts out of the test.
- Have another Discord account available to send test DMs, group DMs, and shared-server messages.
- Solo listens on `127.0.0.1:18610` on its host because it holds the Discord session.
- Keep `.env` and the contents of `runtime/` local. They contain Discord session and database data.

## 1. Docker setup

```
cp .env.example .env && chmod 600 .env
#   SOLO_DB_PASSWORD = long random password
#   SOLO_SECRET_KEY  = output of openssl rand -hex 32
#   AI_BASE_URL / AI_API_KEY / AI_SOCKET_PATH = leave empty to use your own key (step 3)
#   SOLO_AI_SOCKET_DIR = leave empty or use ./runtime/ai-tunnel
#   SOLO_TZ = Asia/Jakarta (default; set before the first connection)
docker compose up -d db
docker compose build app
docker compose run --rm -it app node scripts/set-owner.js     # create the single owner login
docker compose up -d app                                      # open http://127.0.0.1:18610
```

On a server or VPS, use an SSH tunnel with the same port on both ends: `ssh -N -L 18610:127.0.0.1:18610 <host>`.

## 2. Connect a Discord account

Sign in as the owner, open **Account**, and select **Connect Discord account**. Complete sign-in, including any 2FA or CAPTCHA, in the live view.

## 3. Configure AI with your own credentials

The steps below record the initial QA workflow. In the current code, sign in under **Claude Accounts**, then choose the active account in **Settings → AI service**. The latest C6 test uses an expired Claude session and an account recheck. [Claude account integration retest](#7-qa-retest-after-claude-account-integration-on-december-1-2026)

For initial QA, open AI settings, choose to use your own API key, and enter an OpenAI-compatible base URL such as `https://api.openai.com/v1`, a model such as `gpt-5.5` or `gpt-4o-mini`, and your API key. New installs load the bundled lead filter based on jala's.

## 4. Checklist using Victor's three original requirements

Mark each row PASS or FAIL. Record notes and include a screenshot for failures or unusual behavior.

Real-account results were recorded on November 28, 2026. A check mark in A–D means the full row passed with a real account. Simulated retest results from November 30 are listed below.

### A. "real time monitoring of every incoming messages on your discord account"

- [x] A1. DMs from the second account appear in Live within seconds. **PASS.** Three DMs arrived over WebSocket and were stored in the feed.
- [x] A2. Group DMs appear in Live. **PASS.** `QA-ARI-GROUP` arrived over WebSocket as `group_dm`.
- [x] A3. Server channel messages appear in Live, including in servers with no watched channels. **PASS.** Six messages in unwatched channels arrived over WebSocket and were saved in the feed.
- [ ] A4. Thread replies and new forum posts appear in Live. **Passed in simulation** for thread replies and forum catch-up. **Manual.** Send `QA-ARI-THREAD` and `QA-ARI-FORUM`.
- [ ] A5. Images and files can be opened. **FAIL.** `QA-ARI-FILE` arrived in a group DM with one attachment. Live showed the file name with no link, open button, or preview. The retest reproduced the issue with `qa-a5.txt` in a simulated group DM. [Real account](runtime/qa-ari-a5-attachment.png) · [Simulation](runtime/qa-lengkap-2026-11-30/screens/live-attachment-a5.png)
- [ ] A6. Servers with more than 75,000 members appear in Live when large-server monitoring is enabled in **Settings**, as it is by default. **Passed in simulation.** The setting was enabled on the real account. Discord marked Game Dev Network `large` and reported 72,616 members. One ordinary message arrived over WebSocket and was saved in the feed. The 75,000-member threshold still needs real-account verification.
- [x] A7. Live filters work for servers, channels, DMs, and watched conversations only. **PASS.** All four were verified through the API using test-account messages.
- [x] A8. Stop the app or run `docker compose restart app` and send messages during downtime. On restart, it should catch up without another Discord sign-in. **PASS.** Solo stopped for 70 seconds (21:27:34–21:28:44 WIB), reconnected without signing in again, and stored five messages as `backfill`, including `QA-ARI-CATCHUP`. Two message gaps were processed.

### B. "one-time export button of everything, server channels, DMs, etc (for DMs, make sure they on your "direct messages" panel like we discussed)"

- [ ] B1. Start a full export, confirm the read count, file count, and duration estimates, and let it run. **Partial pass with a real account.** The confirmation and all three estimates appeared. A 50-second DM-only export finished with three messages. **Passed in simulation** on Windows and Linux. Confirmation showed the minimum estimate and the full export completed. The real-account scope followed the owner's selection.
- [ ] B2. Exported DMs exactly match the account's **Direct Messages** panel in Discord, including group DMs. Compare screenshots of the panel and export. Victor emphasized this check. **Passed in simulation** with five matching conversations. **Manual.** Compare the panel with a small real-account export.
- [ ] B3. The export includes all servers, channels, threads, and forum posts. **Passed in simulation.** QA checked 54 channels, including threads and forums. The real-account export only covered DMs.
- [x] B4. The HTML archive opens offline, contains raw JSON, and includes downloaded images and files. **PASS.** On a five-second real-account export, the ZIP SHA-256 matched, the JSON contained one message, its attachment mapped to an archive file, and the viewer opened offline without page errors.
- [ ] B5. At a read limit, the export automatically pauses and resumes without an account lock or CAPTCHA. **Passed in simulation** for automatic pause and resume. Real-account evidence depends on naturally reaching a limit.

### C. ""monitoring" of certain server channels and DMs for opportunities and/or other AI-specific filtering"

The owner chose to skip AI testing with the real Discord account. The November 30 retest used simulated Discord. C2 and C4 also used a real AI gateway.

- [ ] C1. In Live, open **Manage watched conversations** and enable **Leads** for a channel and a DM. **Passed in simulation** through the dashboard.
- [ ] C2. From a second account, send a clear request for services, for example "looking for a Unity dev to build a small mobile game, budget 1500 USD, DM me". It should appear in Leads. **Passed in simulation** for channels and DMs in E2E and DM integration tests. Through the real AI gateway, a synthetic job request in a DM was saved as approved Tier 2 and appeared in Leads.
- [ ] C3. Ordinary chat such as "lol nice build" does not qualify as a lead. **Passed in simulation.**
- [ ] C4. Create an AI filter such as "messages asking for a revision or making a complaint", assign it to a channel or DM, and send messages that match and miss. Only matches should be flagged. **Passed in simulation** for assignment and matching. The real AI gateway matched a quote request and returned a non-match for ordinary chat. Both results appeared in AI Filters.
- [ ] C5. Judge only messages posted after watch activation. **Passed in simulation.**
- [ ] C6. Disable or invalidate the AI key. The app stays up and the lead queues with an AI connection message, then proceeds after the key is restored. **Passed in simulation** for HTTP 401 and queue recovery after the gateway returned. The owner chose to skip real-account AI testing.

### D. General

- [ ] D1. Check for CAPTCHA, locks, or forced logout. If any occur, record the time and in-progress action. **Partial pass with a real account.** The session remained connected and reads were available during the last monitoring run. Recheck after remaining scenarios.
- [ ] D2. Check for red errors in the UI. If one appears, capture a screenshot and run `docker compose logs app --tail 200`. **Partial pass with a real account.** Six tabs and export confirmation showed no red errors or page exceptions. Recheck during restart and export.

### Simulated Discord retest on November 30, 2026

- [x] A4 and A6. Thread replies, forum catch-up, and large-server monitoring passed. [Windows E2E](runtime/qa-lengkap-2026-11-30/windows-full.log) · [Vitest](runtime/qa-lengkap-2026-11-30/vitest.log)
- [x] B1–B5. Confirmation and full export, DM panel parity, ZIP contents, offline viewing, and read-limit pause and resume passed. E2E passed **33/33** on Windows and **33/33** on Linux. [Windows E2E](runtime/qa-lengkap-2026-11-30/windows-full.log) · [Linux E2E](runtime/qa-lengkap-2026-11-30/linux-full.log) · [Read limit](runtime/qa-stage5/budget-and-confirmation.log) · [Offline viewer](runtime/qa-lengkap-2026-11-30/viewer-file.log)
- [x] C1–C6. Leads and AI Filters assignment, verdicts, scope boundaries, and queue recovery passed in the automated suite. Vitest passed **148/148**. [Vitest](runtime/qa-lengkap-2026-11-30/vitest.log)
- [x] C2 and C4. All four real AI gateway calls succeeded. Results were saved and displayed. [AI QA results](runtime/qa-lengkap-2026-11-30/results.json) · [Leads](runtime/qa-lengkap-2026-11-30/screens/leads-approved.png) · [AI Filters](runtime/qa-lengkap-2026-11-30/screens/filter-matched.png)

## 5. Report

- Docker installation **11/11**, session recovery after container recreation **7/7**, and OpenSSH tunnel **4/4** passed. [Docker installation](runtime/qa-lengkap-2026-11-30/docker-firstday.log) · [Docker recovery](runtime/qa-lengkap-2026-11-30/docker-b2-recreate.log) · [OpenSSH](runtime/qa-lengkap-2026-11-30/tunnel.log)
- Export history **15/15**, offline viewer **53/53**, and engine smoke test **6/6** passed. Chrome was visible on the Windows desktop during simulated Discord sign-in. [Export history](runtime/qa-lengkap-2026-11-30/export-history.log) · [Viewer](runtime/qa-lengkap-2026-11-30/viewer-file.log) · [Engine](runtime/qa-lengkap-2026-11-30/engine-smoke.log) · [Chrome](runtime/qa-lengkap-2026-11-30/native-chrome.log)
- Sign-in and network interruption scenarios passed **14/14**. After a 10-minute outage, Solo reconnected in 0.8 seconds and received new messages. The Discord fixture passed **10/10**. [Network interruptions](runtime/qa-lengkap-2026-11-30/blockers-engine.log) · [Discord fixture](runtime/qa-lengkap-2026-11-30/fake-selfcheck.log)
- Sending leads to Truck is unavailable. For an approved synthetic lead, `POST /api/leads/:id/truck` returned HTTP 501 `truck_not_available` with `TRUCK_ENABLED=true` in QA. [Truck check](runtime/qa-lengkap-2026-11-30/truck-smoke.json)

Reply in the ClickUp task or DM Victor with the completed checklist and screenshots. For bugs, include reproduction steps and expected and actual results.

## 6. Full QA retest on December 1, 2026

Automated tests used simulated Discord, a separate database, and a local AI provider. Real-account checks covered the dashboard, session status, and saved ZIPs.

| Scenario | Retest result |
| --- | --- |
| A1–A3 | **PASS in simulation.** DMs, group DMs, and unwatched channel messages appeared in Live in about 300 ms on the fixture. [Checklist log](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| A4 | **PASS in simulation.** New forum posts and thread replies appeared in Live with the correct parent forum. [Checklist log](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| A5 | **FAIL reproduced.** TXT and PNG names appeared in the group DM. Live had no controls to open or view the attachments. [Screenshot](runtime/qa-ari-2026-12-01/live-attachment-a5.png) |
| A6 | **PASS in simulation.** A large server was subscribed and messages appeared in Live. The largest of seven cached real-account servers had 72,688 members, so the 75,000 threshold remained untested on that account. [Browser regression](runtime/qa-ari-2026-12-01/full.log) · [Real-account member counts](runtime/qa-ari-2026-12-01/native-large-guilds.json) |
| A7 | **PASS in simulation.** Server, channel, DM, and watched-only filters returned the expected results. [Browser regression](runtime/qa-ari-2026-12-01/full.log) · [Checklist log](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| A8 | **PASS in simulation.** A DM and a server message sent during downtime were stored as `backfill` after restart. The number of Discord sign-ins stayed the same. [Checklist log](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| B1 | **PASS in simulation.** Full export confirmation showed estimates and produced a ZIP. [Browser regression](runtime/qa-ari-2026-12-01/full.log) |
| B2 | **PASS in simulation and matched the real-account cache.** All five conversations matched the fixture's Direct Messages panel. The real-account ZIP `172ccd48` contained the same 31 DM and group DM IDs as its job checkpoint and the saved Discord `READY` list. A visual comparison against the real panel at export time remains unavailable. [Browser regression](runtime/qa-ari-2026-12-01/full.log) · [Real-account comparison](runtime/qa-ari-2026-12-01/native-dm-panel.json) |
| B3 | **PASS in simulation.** ZIP contents were checked against 53 conversations, including threads and forums. The real-account archive used latest-50 mode with one selected server, 38 channels, and 248 threads. [Browser regression](runtime/qa-ari-2026-12-01/full.log) · [Real-account archive scope](runtime/qa-ari-2026-12-01/native-archive-scope.json) |
| B4 | **PASS in simulation and real-account ZIP hash matched.** The offline viewer passed 53 scenarios, including files and images. Job metadata listed 3,224 messages and 2,032 media files in the real-account ZIP. [Offline viewer](runtime/qa-ari-2026-12-01/viewer.log) · [Real-account ZIP check](runtime/qa-ari-2026-12-01/native-live.json) |
| B5 | **PASS in simulation.** The job paused at the read limit, waited until the retry time, and completed automatically using the same job ID. [Checklist log](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| C1–C4 | **PASS in simulation.** Leads settings persisted for a channel and a DM. A job post was approved, ordinary chat was rejected, and the custom filter distinguished matches from non-matches. [Browser regression](runtime/qa-ari-2026-12-01/full.log) · [Checklist log](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| C5–C6 | **PASS in simulation.** Messages before watch activation were not judged. An invalid custom key triggered HTTP 401 and left the lead queued. After the key was corrected and the delay expired, the same lead was processed using the local AI provider. [Checklist log](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| D1–D2 | **PASS for local inspection.** The real account remained connected, the reader was available, and Chrome was visible on the desktop. Six dashboard tabs showed no red alerts, page exceptions, or failed API responses. [Account status](runtime/qa-ari-2026-12-01/native-live.json) · [Chrome](runtime/qa-ari-2026-12-01/native-window.json) · [UI check](runtime/qa-ari-2026-12-01/native-ui.json) |

### Reproduce A5

Send a group DM containing a fixture TXT file and PNG image. Open Live and inspect the attachment section of the message card. The file should be openable or downloadable, and the image should open or show a preview. The actual result shows two file names as text. Both files return HTTP 200 from the simulated CDN. The Live payload contains each name and size, and the component displays each name as text. [CDN and payload evidence](runtime/qa-ari-2026-12-01/live-attachment.json) · [Live payload](src/monitor/ingest.js#L556) · [Live card rendering](web/src/pages/Live.tsx#L462) · [Screenshot](runtime/qa-ari-2026-12-01/live-attachment-a5.png)

### Regression and installation tests

- Dashboard build, lint, and **156/156** backend tests passed. Browser regression passed **33/33** on Windows and **33/33** on Linux. The extra checklist passed **8/9**, with A5 as the only failure. [Lint](runtime/qa-ari-2026-12-01/lint.log) · [Vitest](runtime/qa-ari-2026-12-01/vitest.log) · [Windows browser](runtime/qa-ari-2026-12-01/full.log) · [Linux browser](runtime/qa-ari-2026-12-01/linux-full-retry.log) · [Checklist](runtime/qa-ari-2026-12-01/checklist-cdn.log)
- Docker installation **11/11**, container recovery **7/7**, OpenSSH **4/4**, Discord fixture **10/10**, and engine smoke **6/6** passed. [Docker](runtime/qa-ari-2026-12-01/docker-firstday.log) · [Recovery](runtime/qa-ari-2026-12-01/docker-b2.log) · [OpenSSH](runtime/qa-ari-2026-12-01/tunnel-retry.log) · [Fixture](runtime/qa-ari-2026-12-01/fake-selfcheck.log) · [Engine](runtime/qa-ari-2026-12-01/engine.log)
- Sign-in and network interruptions passed **14/14**. With production timings, reconnection took 1.6 seconds after a one-minute outage and 0.8 seconds after a ten-minute outage. Both tests received new messages after reconnecting. QA retried after an event from a closed page caused Patchright to stop the standalone harness. The retest handled the event like app startup. [First run](runtime/qa-ari-2026-12-01/blockers.log) · [Final run](runtime/qa-ari-2026-12-01/blockers-retry.log)
- History and media recovery passed **17/17**. The media count updated in 2.02 seconds while one CDN response was held longer than 10 seconds. The previous ZIP remained available during retry. [History and media](runtime/qa-ari-2026-12-01/export-history.log)
- Truck still returned HTTP 501 `truck_not_available` for an approved simulated lead with `TRUCK_ENABLED=true`. [Checklist log](runtime/qa-ari-2026-12-01/checklist-b5.log)

## 7. QA retest after Claude account integration on December 1, 2026

QA used the working tree with local Claude integration changes on commit `1434cb4`, simulated Discord, a test database, and a simulated Claude CLI. For the real Discord account, QA checked connection status, dashboard navigation, and existing archives. Logs and screenshots under `runtime/` are available in the test workspace. Claude integration code references point to the tested version.

| Checklist | Retest result |
| --- | --- |
| A1–A4 | **PASS in simulation.** Live showed DMs, group DMs, unwatched channel messages, new forum posts, and thread replies. Forum and thread payloads had the correct parent. [Checklist log](runtime/qa-ari-rerun-2026-12-01/checklist-retry.log) |
| A5 | **FAIL.** A group DM with a TXT and PNG showed both names as text. Live lacked open or download controls and an image preview. Both files returned HTTP 200 from the simulated CDN. [Screenshot](runtime/qa-ari-rerun-2026-12-01/live-attachment-a5.png) · [CDN and payload evidence](runtime/qa-ari-rerun-2026-12-01/live-attachment.json) |
| A6–A8 | **PASS in simulation.** The large server was subscribed and its messages appeared. Server, channel, DM, and watched-only filters worked. After restart, a DM and a server message arrived as `backfill` without another Discord sign-in. The 75,000-member threshold remains untested on the real account. [Windows browser](runtime/qa-ari-rerun-2026-12-01/full-windows.log) · [Checklist log](runtime/qa-ari-rerun-2026-12-01/checklist-retry.log) |
| B1–B3 | **PASS in simulation.** Full export confirmation showed estimates and produced a ZIP. All five DMs and group DMs matched the fixture's Direct Messages panel. ZIP scope was checked against 53 conversations, including threads and forums. The visual comparison with the real panel at export time remains open. [Windows browser](runtime/qa-ari-rerun-2026-12-01/full-windows.log) · [Linux browser](runtime/qa-ari-rerun-2026-12-01/linux-full.log) |
| B4 | **PASS in simulation, FAIL for six old archives in the local install.** The simulated ZIP held JSON and 67 media files. The offline viewer passed 53 scenarios. Locally, three of nine completed download links returned HTTP 200. The SHA-256 of the smallest available ZIP matched its metadata. The other six links returned HTTP 404 `file_missing`. [Offline viewer](runtime/qa-ari-rerun-2026-12-01/viewer-retry.log) · [Local ZIP check](runtime/qa-ari-rerun-2026-12-01/native-archives.log) |
| B5 | **PASS in simulation.** The harness triggered a read limit for one job. The job waited until the retry time and completed automatically with the same ID. A naturally occurring limit on the real account remains unverified. [Checklist log](runtime/qa-ari-rerun-2026-12-01/checklist-retry.log) |
| C1–C4 | **PASS for visible behavior in simulation.** Leads watch settings persisted for a channel and a DM. A job request was approved and ordinary chat was rejected. The custom filter showed the matching result with its rule name and handled status. Integration tests verified non-matches and assigning filters to DMs. Two old browser assertions about the AI request format still failed. [Windows browser](runtime/qa-ari-rerun-2026-12-01/full-windows.log) · [AI Filters integration test](test/integration/ai-filters.test.js#L93) |
| C5 | **FAIL for catch-up near watch activation.** A message received before watch stayed in Live without queuing a lead. A message created 620 ms before watch and received later through catch-up was judged by both Leads and AI Filters. [Checklist log](runtime/qa-ari-rerun-2026-12-01/checklist-boundaries-retry.log) · [Evidence from both queues](runtime/qa-ari-rerun-2026-12-01/watch-activation.json) |
| C6 | **FAIL for account status, PASS for queue recovery.** HTTP 401 kept the lead queued. The account could still display **Active** when `checked_at` had microsecond precision. Rechecking the account allowed the same lead to run and updated `lastUsedAt`. [Controlled reproduction](runtime/qa-ari-rerun-2026-12-01/checklist-boundaries-retry.log) · [Timestamp audit](runtime/qa-ari-rerun-2026-12-01/claude-auth-audit.log) |
| D1–D2 | **PASS for session state and navigation.** Real Discord remained connected with reads available. Solo's Chrome window was visible. Seven tabs opened without red alerts, page exceptions, or API failures during navigation. See B4 for archive downloads. [Dashboard and status](runtime/qa-ari-rerun-2026-12-01/native-archives.log) · [Chrome window](runtime/qa-ari-rerun-2026-12-01/native-window.json) |

### Reproduce old archive download failures

Open **Export**, choose completed job `55503b4f`, and click **Download ZIP**. The available button should download the file. The dashboard retained the button, and the request returned HTTP 404 `file_missing`. Six related ZIPs were absent from the active export directory. The reason for their absence remains unverified. [Screenshot](runtime/qa-ari-rerun-2026-12-01/native-missing-archive.png) · [Download response](runtime/qa-ari-rerun-2026-12-01/native-archives.log) · [Export directory check](runtime/qa-ari-rerun-2026-12-01/native-export-files.json)

### Reproduce message judging before watch activation

Stop simulated Discord monitoring, send a DM, and enable **Leads** and an **AI Filter** for that DM before resuming monitoring. The message should appear only in Live as `backfill` because it predates watch activation. Both Leads and AI Filters judged it in the test. Both allowed a 60-second grace period before activation. The control message sent after activation was also judged. [Leads screenshot](runtime/qa-ari-rerun-2026-12-01/watch-activation-early-lead.png) · [Evidence from both queues](runtime/qa-ari-rerun-2026-12-01/watch-activation.json) · [Judgment cutoff](src/leads/catcher.js#L46)

### Reproduce Claude status after HTTP 401

Select an active Claude profile for Leads. After checking sign-in, configure the fixture to return HTTP 401 and send a job request to a watched DM. The profile should show that sign-in is required. In the reproduction, PostgreSQL stored `checked_at` with a fractional second of `.216525`, and the application sent back `.216`. The status-update comparison returned `false`. The lead stayed `queued` with an `auth` error and the profile remained `active`. [Screenshot](runtime/qa-ari-rerun-2026-12-01/claude-401-still-active.png) · [Timestamp audit](runtime/qa-ari-rerun-2026-12-01/claude-auth-audit.log) · [Status update](src/leads/ai-client.js#L76)

### Regression and installation tests

- Dashboard build and lint passed. Vitest passed **156/157**. The forum test failed when reading `lead` as soon as the backfilled message appeared. An isolated rerun reproduced the failure. A subsequent database check found the same lead with `source=gap_backfill`. [Build](runtime/qa-ari-rerun-2026-12-01/build.log) · [Lint](runtime/qa-ari-rerun-2026-12-01/lint.log) · [Vitest](runtime/qa-ari-rerun-2026-12-01/vitest.log) · [Focused test](runtime/qa-ari-rerun-2026-12-01/forum-retry.log) · [Lead check](runtime/qa-ari-rerun-2026-12-01/forum-audit.log)
- Browser regressions passed **31/33** on Windows and **31/33** on Linux. The failed assertions checked `reasoning_effort` and `strict` on HTTP requests reconstructed by the Claude CLI fixture. The fixture forwarded the schema and prompt, and the app passed effort and schema as CLI arguments. Export job recovery after process termination, 390 px phone layout, Discord session expiry, and owner sign-out passed. [Windows browser](runtime/qa-ari-rerun-2026-12-01/full-windows.log) · [Linux browser](runtime/qa-ari-rerun-2026-12-01/linux-full.log) · [Claude fixture](test/ai-stub/claude.mjs) · [CLI invocation](src/ai/claude-cli.js#L78)
- The additional checklist passed **10/13**. Failures covered Live attachments, judging messages before watch, and Claude status after HTTP 401. Claude account selection and the Claude Accounts page at 390 px passed. Truck still returned HTTP 501 `truck_not_available` for approved synthetic leads with `TRUCK_ENABLED=true`. [Checklist log](runtime/qa-ari-rerun-2026-12-01/checklist-boundaries-retry.log) · [Selected account](runtime/qa-ari-rerun-2026-12-01/claude-account-selected.png) · [Phone layout](runtime/qa-ari-rerun-2026-12-01/claude-account-mobile.png)
- Docker installation **11/11**, container recovery **7/7**, OpenSSH tunnel **4/4**, Discord fixture **10/10**, and engine smoke test **6/6** passed. [Docker installation](runtime/qa-ari-rerun-2026-12-01/docker-firstday.log) · [Container recovery](runtime/qa-ari-rerun-2026-12-01/docker-b2.log) · [OpenSSH](runtime/qa-ari-rerun-2026-12-01/tunnel-retry.log) · [Discord fixture](runtime/qa-ari-rerun-2026-12-01/fake-selfcheck-retry.log) · [Engine](runtime/qa-ari-rerun-2026-12-01/engine-retry.log)
- Export history and media recovery passed **17/17**. Media progress changed within 1.99 seconds while a CDN response was held for more than 10 seconds. The previous ZIP was downloadable during retry. [History and media](runtime/qa-ari-rerun-2026-12-01/export-history-retry.log)
- Sign-in and network interruption scenarios passed **14/14**. With production timings, reconnection took 4.4 seconds after a one-minute outage and 0.5 seconds after a ten-minute outage. Solo received new messages after both recoveries. [Sign-in and network interruption tests](runtime/qa-ari-rerun-2026-12-01/blockers-retry.log)
