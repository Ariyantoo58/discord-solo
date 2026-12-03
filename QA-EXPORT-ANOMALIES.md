# Findings from a seven-day export on a real account

On November 30, 2026, export `cdcbc769` started at 08:02 WIB for seven servers and 31 DMs, with media enabled. Solo recorded 2,366 conversations, including 1,951 threads. One server accounted for 1,557 threads. At 18:45:44 WIB the job was still **Fetching messages**, with 2,015 conversations processed and 2,509 messages fetched. The investigation used PostgreSQL checkpoints and application logs. [Local log](runtime/discord-solo-preview/restore-20261130-075556-stdout.log)

## Date-range exports read older threads

**Reproduction.** In simulated Discord, create one thread with every message older than seven days and another old thread with a reply in the past seven days. Sync both to the database. Select **Last few days**, enter seven days, and run the export. Inspect the history requests and archive messages.

**Expected.** Skip history requests when verified metadata puts every thread message before the start date. Include older threads with in-range replies.

**Observed.** The real-account job read 1,606 threads to a checkpoint before the start date without adding an in-range message. Latest-message metadata already existed for those threads and also predated the start date. `planCursors()` set all stored threads to `pending`. The discovery date filter applied to newly listed threads and left already queued threads in place. The extra reads extended the job because each request followed Solo's configured read delay. [Initial thread queue](src/export/harvest.js#L91-L97) · [Discovery filtering](src/export/harvest.js#L385-L405)

## The ZIP can include out-of-range attachments

**Reproduction.** In simulated Discord, store two messages with distinct attachments in the same channel. Put one in range and one before the start date. Export with media enabled. Compare message JSON and file hashes in the ZIP's `media/` folder, including when the older attachment is already cached.

**Expected.** A date-range export includes attachments referenced by messages in range. Files referenced only by out-of-range messages stay out of both the download queue and the ZIP.

**Observed.** At 18:46 WIB, 689 `pending` attachments belonged to selected channels but had out-of-range source message IDs. Downloads selected media by channel without a message date filter. ZIP assembly also selected by channel and added files available on disk. Both code and queue data confirmed that out-of-range files could be downloaded and added to the ZIP. The real-account ZIP had yet to be verified because the job was still fetching messages. [Download selection](src/media/media.js#L386-L393) · [Archive file selection](src/export/build.js#L47-L63) · [Adding files to the ZIP](src/export/build.js#L370-L372)

## Follow-up investigation on November 30, 2026

The next five findings were reproduced with synthetic jobs and ZIPs using a separate PostgreSQL database, simulated Discord, and a local CDN. At 19:02 WIB the real-account job was still **Fetching messages**, with 2,064 conversations processed and 3,753 messages fetched. The real-account figures below came from read-only inspection of the database and local storage.

### Thread discovery failures disappear from the ZIP report

**Reproduction.** Export a text channel with readable message history. Simulate successful active thread discovery and return HTTP 400 for archived thread discovery.

**Expected.** Record failed discovery as incomplete thread history. Surface the failure in the job or archive and provide a way to retry discovery.

**Observed.** The checkpoint recorded `threads_http_400` and `threads_listed=false`. A successful message history read cleared the discovery error. The job completed as `done`, `json/channels.json` listed the channel as `done` with `error=null`, and the runner refused to resume the finished job. Unlisted archived threads could be omitted without a report in the ZIP. [Thread error recording](src/export/harvest.js#L380-L417) · [History results](src/export/harvest.js#L488-L496) · [Resumable states](src/export/runner.js#L188-L200)

### A read limit during media link refresh makes the file fail for that job

**Reproduction.** Queue an attachment with an expired signed URL, return HTTP 403 from the CDN, and exhaust the read budget before the media phase calls Discord to refresh the link.

**Expected.** When the reader returns `read_budget`, leave the attachment `pending` and record when the job will resume automatically.

**Observed.** The reader reached its limit during the refresh. The downloader handled the error locally and stored `failed` with the original `http_403` reason. The job finished as `done` without setting `retryAt`. [Link refresh error handling](src/media/media.js#L424-L451) · [Automatic pause in the runner](src/export/runner.js#L318-L325)

### Missing local files marked complete are skipped during recovery

**Reproduction.** Mark an in-range attachment `done` in the database, remove the local file, and leave the CDN link available. Export with media enabled.

**Expected.** Check whether the file exists and try downloading missing media again. Record the result in the database.

**Observed.** The attachment remained `done`. The simulated CDN received zero requests and the ZIP finished without the file or a local attachment link. On the real-account job, 39 distinct avatar files referenced by in-range media were marked `done` and missing from disk. [Downloads limited to `pending`](src/media/media.js#L386-L393) · [ZIP assembly file checks](src/export/build.js#L59-L66)

### The ZIP includes profiles from out-of-range messages

**Reproduction.** Store an old and a recent message by different authors in the same channel. Export a range that includes only the recent message. Choose an older author who is neither a friend nor a DM participant nor the account owner, so the old message is the only source for their profile.

**Expected.** Profiles derived from messages follow the same date range as archive messages.

**Observed.** The history JSON excluded the old message, but `json/users.json` included its author. The profile query selected by channel ID without the message query's date bounds. At 19:00 WIB, 980 out-of-range profiles matched the real-account query through messages, mentions, or authors of referenced messages. None came from in-range messages, relationships, DM participants, or the owner account. [Message query bounds](src/export/build.js#L116-L122) · [Profile query](src/export/build.js#L129-L143) · [Profile output](src/export/build.js#L321)

### The seven-day range grows during thread discovery

**Reproduction.** Create a seven-day **Last few days** job. Delay message fetching and add a message after job creation but before that phase starts. Check the exported messages and effective ZIP dates.

**Expected.** Set start and end bounds for relative exports at the same time. Include both effective bounds in the ZIP.

**Observed.** The simulated ZIP included the message posted after job creation. Metadata had the start bound and `to=null`. Solo calculated `from` at creation and set `historyUntil` when **Fetching messages** began. In the real-account job, the effective end was 1 hour, 42 minutes, and 42 seconds after creation. The database held 198 messages from selected conversations between those times. [Start calculation](src/export/runner.js#L44-L55) · [End bound](src/export/runner.js#L277-L281) · [ZIP metadata](src/export/build.js#L249-L259)

## Latest-50 audit on December 1, 2026

Job `172ccd48` ran from 07:46:25 to 09:10:10 WIB. SHA-256, JSONL contents, and ZIP file counts matched the metadata. The archive contained 3,224 messages from 317 conversations. Exactly 44 conversations had 50 messages and 33 had none. One inaccessible conversation was excluded. The media phase took about 23 minutes and produced 2,032 unique files in the ZIP.

### Latest-50 download estimates omit known media

The dashboard estimated 138 downloads. As the media phase started, 1,387 of 2,067 references still awaited processing. The total included cached and oversized references. A new estimate after completion still reported `media.known=0`. The `latest` mode estimated media at 5 percent of estimated messages. Its duration estimate covered Discord reads, opening conversations, and delays between reads.

In a separate PostgreSQL instance, one synthetic DM with eight attachments produced eight queue references. `estimateExport()` still returned `media.known=0` and `media.likely=0`. Estimates should include known in-scope media and report uncertainty for unknown media. [Media and duration estimates](src/export/harvest.js#L260-L310)

### Media counts lag while a download batch is still running

At 09:03:58 WIB the dashboard showed 1,771 completed downloads. The PostgreSQL queue had recorded 1,902, a difference of 131. Counts updated after an entire batch of up to 200 files finished, allowing one slow file to delay an update for several minutes. [Media progress updates](src/export/harvest.js#L690-L722)

### Partial ZIPs cannot yet resume for media alone

Nine media files failed. Seven were embed previews with HTTP 400 or 404, and two attachments failed with network errors. Both attachment URLs were still valid at the time, and each had one attempt. Eight other files exceeded the size limit.

On a synthetic job that finished with a partial ZIP and one attachment marked `failed` with `network`, `resume()` returned `false`. The attachment state and attempt count stayed the same. **Resume** for completed ZIPs checked for history and thread discovery failures. [Resume phase selection](src/export/runner.js#L196-L224) · [Resume button](web/src/pages/Export.tsx#L145-L150)

### Differences between the archive and message cache need verification

Seven messages from five conversations were in the database before the job started and absent from the ZIP. Six were between the oldest and newest archived IDs. One was older than the oldest archived message in a three-message thread. The local cache had no deletion record for the seven messages. Whether Discord returned them to that export remains unknown, so the differences alone cannot establish a bug.

Rechecking the frozen IDs and job checkpoints found 12 additional differences with deletion markers in the cache. The table records the seven without markers. Times are WIB in 2026. IDs show the final four digits. [Full IDs in the local audit notes](runtime/qa-ari-2026-12-01/export-cache-audit-ids.md)

| Conversation ID | Message ID | Message time | Messages in ZIP | Oldest checkpoint | Position relative to archive |
| --- | --- | --- | ---: | --- | --- |
| `?2016` | `?1002` | Nov 30 11:42:14 | 50 | `?3066` | Within bounds |
| `?2016` | `?2315` | Nov 30 15:29:32 | 50 | `?3066` | Within bounds |
| `?9504` | `?6144` | Nov 30 21:23:19 | 50 | `?4759` | Within bounds |
| `?7312` | `?5981` | Nov 25 02:23:07 | 6 | `?4035` | Within bounds |
| `?7312` | `?1750` | Nov 28 11:59:39 | 6 | `?4035` | Within bounds |
| `?3231` | `?6270` | Nov 30 20:49:55 | 50 | `?9838` | Within bounds |
| `?4799` | `?4799` | Oct 26 05:25:21 | 3 | `?6768` | Older than the bound. The ID matches the thread ID. |

## QA for media estimates and recovery

- A 1,002-message fixture tested the latest-50 cap, a 1,000-message server text channel cap, and a single-date range. Eight unique attachments totaling 960 B appeared once in the estimate despite a repeated URL. With all eight cached, the remaining download count became zero. Oversized and blocked media were marked skipped. [Estimate scope test](test/integration/export-pipeline.test.js)
- Read-only inspection of the real-account cache after completion found 2,097 references. Of those, 2,031 were cached, 51 were estimated downloads, and 15 were skipped. Measured download size was about 281.5 MiB, and 16 sizes were unknown. This inspection used the cache after the prior job's downloads finished. Conversation scope and cache contents can change.
- The dashboard showed completed downloads after 1.94 seconds while another CDN response was held for more than 10 seconds. Reloading the page restored the saved counts. One retry added two downloads and one file restored from cache. SHA-256 and message IDs matched job results, and the previous ZIP stayed downloadable throughout. [Browser and CDN tests](test/e2e/export-history.e2e.mjs)
- In simulated Discord, an initial 10-message response and a follow-up page repeating the boundary ID still produced the 50 newest unique IDs. Shorter DMs stayed complete. Resuming after deletion of the checkpoint message produced the expected IDs. The seven real-account differences remain unverified because Discord's original responses were unavailable. [Browser and checkpoint tests](test/e2e/export-history.e2e.mjs)
- All 156 backend tests, 17 history and media browser scenarios, and 33 browser regressions passed. The local installation restarted at 10:01 WIB after the queue emptied. Migration 009 applied, Chrome was visible on the desktop, Discord reconnected, and old ZIPs remained downloadable and eligible for media retry.
