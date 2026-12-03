# Discord Solo export performance and completeness plan

This plan targets date-range exports with consistent server, DM, message, and media scope. A real-account job checked 159 channels in 1 hour and 43 minutes and made over 1,000 requests. By the 18:45 WIB checkpoint it had read 1,606 older threads without finding any additional messages in range. At 18:46 WIB, 689 attachments outside the range entered the download queue. [Export anomaly report and reproduction](QA-EXPORT-ANOMALIES.md)

## 1. Use a consistent export scope

- Set one reference time when creating a job. For **Last few days**, compute both bounds from that time, save them in the job options, and include the effective bounds in `json/export.json` and the viewer manifest. Resume older jobs with the bounds saved alongside their checkpoint.
- Use the same conversation filter and message ID bounds for history, profiles derived from messages, media downloads, and files in the ZIP. Select attachments by references from in-scope messages, including forwards. Include the profiles and assets needed for content and structure shown in the viewer.
- Preserve the **Latest messages** selection using the message IDs already collected for the job. Select in batches to limit memory usage on large archives.

**Acceptance criteria.** Messages posted after job creation fall outside a seven-day export, and the ZIP records the effective dates. Profiles and attachments referenced only by out-of-range messages are absent, even when already cached on disk. Media also referenced by in-range messages remains available. [Stored time bounds](src/export/runner.js#L277-L281) · [Archive selection](src/export/build.js#L116-L143)

## 2. Reduce thread discovery and history reads

- Save active and archived thread discovery results per parent channel. Record complete, access denied, and incomplete results. Surface failed discovery and provide **Resume** to retry incomplete work from the previous checkpoint. Keep the failure visible after ordinary message reads succeed.
- For exports with a start bound, stop pagination when the verified response order guarantees the next page falls outside the range and the latest message timestamp supports that decision. Keep scanning if another page exists and the timestamp or ordering is uncertain.
- Before fetching messages, use verified latest-message metadata from discovery to exclude older threads. Keep older threads with recent replies and threads with uncertain metadata in the queue. Make updates idempotent so **Resume** can reuse discovery results and message checkpoints.

**Acceptance criteria.** A mixed fixture skips verified out-of-range thread histories, includes recent replies to older threads, and stops page requests after the verified cutoff. An archived-thread discovery failure remains visible after the message phase and is recoverable through **Resume**. [Initial queue](src/export/harvest.js#L91-L101) · [Thread discovery and checkpoints](src/export/harvest.js#L352-L422)

## 3. Improve media download speed and recovery

- Use the files selected in step 1 for downloads and ZIP assembly. Reuse existing media identifiers to deduplicate downloads. When one message has several expired attachment links, share one refresh request across its attachments, including concurrent workers.
- Propagate read-limit signals and retryable failures to the runner. Keep unfinished media queued and store the retry time when the quota runs out. Reuse completed downloads after resuming.
- Check local files for in-scope items marked `done`. Requeue missing files and record the recovery outcome in the media report.

**Acceptance criteria.** Several expired attachments on one message need a single message read to refresh their links. When the quota runs out, the job records `retryAt`, resumes after the quota resets, and includes successful downloads. Files missing from disk are downloaded again when the source remains available. [Link refresh](src/export/harvest.js#L534-L552) · [Media downloads](src/media/media.js#L386-L463)

## 4. Display progress and measure the results

- Display the current phase, the number of completed conversations, and the messages read in the active conversation. When the runner waits for quota or retries, show the reason and next attempt time if known.
- Run the same scenarios before and after the change against simulated Discord using the same delays. Record thread discovery requests, history reads, link refreshes, download bytes, and phase durations. Compare expected message IDs and file hashes with the ZIP.
- Add regression coverage for failed searches, uncertain older-thread metadata, resumed jobs, and server and DM selection. Run the existing export suite and open the generated ZIP viewer offline.

**Acceptance criteria.** The suite shows fewer requests for a fixture with many older threads and attachments. The ZIP contains every expected message and media file. The dashboard message count rises while the conversation count waits for the current channel to finish. [Pipeline tests](test/integration/export-pipeline.test.js) · [Quota and recovery tests](test/integration/export-flags.test.js) · [Browser history tests](test/e2e/export-history.e2e.mjs)

## Rollout order

1. Freeze the date range and share the archive selection logic. Add regression tests for both behaviors.
2. Fix thread discovery checkpoints, then enable early pagination stops and history filtering.
3. Apply media optimization and recovery using the shared archive scope.
4. Verify progress, compare the measurements, and test resuming old checkpoints against a simulated database. Update the local installation after the real-account job finishes.

## Simulated benchmark

The same fixture contained 51 threads and three attachments and used the same simulated read delay. The baseline used the implementation at `HEAD` before the changes. Timings are from one local run with simulated Discord and CDN.

| Metric | Before | After |
|---|---:|---:|
| Thread discovery requests | 4 | 4 |
| History reads | 52 | 2 |
| Link refresh requests | 2 | 1 |
| Media bytes downloaded | 4,033 | 33 |
| Prepare scope | 449 ms | 236 ms |
| Discover threads | 116 ms | 116 ms |
| Read history | 1,644 ms | 324 ms |
| Download media | 50 ms | 63 ms |
| Assemble ZIP | 39 ms | 47 ms |
| Messages in the ZIP | 2 | 2 |
| Media files in the ZIP | 3 | 2 |

The savings came from skipping thread histories with verified metadata and selecting media from in-range messages. Discovery still scans every page because ordering across pages has yet to be verified against real Discord.

## Follow-up to the December 1, 2026 latest-50 audit

The real-account export produced 3,224 messages. The dashboard estimated 138 downloads, and 1,387 files remained queued as the media phase began. The dashboard count lagged by 131 files. Two attachments failed because of network errors, and the partial ZIP could not yet be resumed for media alone. [Audit and reproduction](QA-EXPORT-ANOMALIES.md#latest-50-audit-on-december-1-2026)

### 1. Estimate media using the same message scope as the ZIP

- Use the same conversation selection, date range, and message limit for estimates and archives. In latest-50 mode, inspect up to 50 saved messages per conversation. Use `collectMessageMedia()` and `mediaUrlKey()` to count attachments, forwarded media, and shared assets once per normalized URL. Read the local data in batches for large archives. [Media selection](src/export/scope.js#L90)
- Show known media, cached files, and the estimated downloads still needed. Use known sizes to estimate volume. Continue estimating media from unread history. With media disabled, report zero downloads. Compute estimates from the local database. [Current estimate](src/export/harvest.js#L259)
- Record start and end times for the message, media, and ZIP phases. Show download and ZIP durations when enough local timing data is available. Otherwise label the duration as Discord read time only. Preserve response compatibility for the dashboard and old jobs.

**Acceptance criteria**

- One message with eight known attachments yields eight references. With all eight cached, zero downloads remain. Count a URL referenced by two messages once.
- The estimate counts only media from in-range messages or messages within the applicable limit in accessible channels. Known oversized media is marked skipped. With media disabled, the download queue is empty.
- On a large fixture, report estimates and known sizes and compare them with the actual queue and duration of each phase. The labels identify the phases measured.

### 2. Show media progress during downloads

- Count the queue once it is prepared. Update progress after file status changes are saved and coalesce updates with the existing progress rate limiter. Refresh the final counts from the database when the phase finishes, is cancelled, or resumes. [Media worker](src/media/media.js#L389) · [Progress updates](src/export/harvest.js#L690)
- Show completed, remaining, failed, and skipped files. Skips include size and access restrictions. Count in-progress files as unfinished. Reload persisted job progress when the dashboard reconnects.

**Acceptance criteria**

- Hold a simulated CDN response for more than 10 seconds while other files finish. On a local connection, the dashboard displays the completed files within five seconds while the batch is still running.
- After cancellation, restart, or resume, counts match PostgreSQL and each file is counted once. Final counts match the archive details.

### 3. Retry media for partial ZIPs

- Provide **Retry media** for files that failed with transient errors such as `network`, `timeout`, or HTTP 5xx. Use the existing resume endpoint and export queue with an option to start at the media phase. Determine eligibility from `export_job_media`. **Resume** handles incomplete history or thread listings. [Resume endpoint](src/http/routes.js#L430) · [Phase selection](src/export/runner.js#L196)
- Allow one additional attempt per eligible file per click and reuse the limit of three attempts per file. Skip already stored, oversized, blocked, and permanently failed files, including embeds that returned HTTP 400 or 404. If the cache recovers media before the job resumes, use it in the replacement ZIP.
- Use the job's frozen message list. Check the job state and queue in the same transaction before reopening eligible media. Keep the previous ZIP downloadable during the attempt. Replace it when the new ZIP is written and metadata is updated. [Scoped media preparation](src/export/scope.js#L90) · [ZIP publication](src/export/runner.js#L341)

**Acceptance criteria**

- One click can recover two files with network errors. The job starts at the media phase and the replacement archive has the same message IDs and two additional files. The retry queue excludes oversized and blocked files.
- Double-clicking starts one attempt. Cancellation, restart, and ZIP assembly failure leave the previous ZIP downloadable. After a retry, the partial indicator reflects the files that remain incomplete.

### 4. Verify the seven message differences from the cache

- Compare the missing message IDs and order with the 50-message cap, the checkpoint, and the initial and follow-up responses. Compare authorized conversations only and record IDs, counts, and times. Account for messages deleted or inaccessible by the time of the export.
- Use simulated Discord to test an initial 10-message response, overlapping follow-up pages, deleted messages, and checkpoint resume. Change the reader once a scenario proves Discord returned a message that Solo missed. [History reads](src/export/browser-history.js#L118)

**Acceptance criteria**

- The test returns the 50 newest unique IDs when available and every accessible ID if the history is shorter. For the seven real-account differences, record the confirmed and unresolved cases.

### Release order and QA

1. Fix estimates and time each phase using regular and media-heavy fixtures. Then verify progress while a slow download is still running.
2. Add media retry with the corrected counts and scope. Test double-clicks, retry limits, cancellation, restart, and access to the previous ZIP.
3. Reproduce the message differences and run export regressions for latest 50, last seven days, and custom ranges. Include access filtering, quota pauses, and the offline viewer. Compare message IDs, file counts, and the archive SHA-256 with the job results.
4. Update the local installation when the queue permits a restart. Run QA against simulated Discord. Any repeat measurement on a real account must stay within the export scope the user requested.
