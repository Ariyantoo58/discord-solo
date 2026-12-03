# Archive format `discord-solo-archive/1`

The export ZIP contains one top-level directory with the same name as the download filename without `.zip`.
All paths below are relative to that directory. Opening `index.html` from disk (file://) works offline. Browsers
block `fetch()` and XHR on file://, so the viewer loads its data as JavaScript files through `<script>` tags.
The `json/` directory provides raw data for other programs.

```
index.html                     the viewer page (copied verbatim from src/export/viewer/index.html)
assets/viewer.js               viewer code (copied verbatim)
assets/viewer.css              viewer styles (copied verbatim)
data/manifest.js               window.SOLO_ARCHIVE.manifest = {...}
data/users.js                  window.SOLO_ARCHIVE.users = {...}
data/c/<channelId>/<n>.js      window.SOLO_ARCHIVE.page("<channelId>", <n>, [ ...messages ])   n = 1..pages, 1 = OLDEST
json/account.json json/guilds.json json/channels.json json/users.json json/relationships.json json/export.json
json/messages/<channelId>.jsonl   one RAW Discord message object per line, oldest first, plus "_media": {url: path}
media/<aa>/<sha256>.<ext>      every downloaded file (attachments, embed images, avatars, icons, emoji, stickers)
README.txt
```

Every data file starts with `window.SOLO_ARCHIVE = window.SOLO_ARCHIVE || {};` EXCEPT page chunks, which only call
`window.SOLO_ARCHIVE.page(...)`: the viewer defines `page` before it injects any chunk. All JSON inside the JS files is
produced by `JSON.stringify` (so it is always a valid JS expression; no data is ever concatenated into code by hand).
All ids are strings (Discord snowflakes do not fit a JS number). All times are ISO-8601 UTC strings.
Media paths always match `^media/[0-9a-f]{2}/[0-9a-f]{64}\.[a-z0-9]{1,8}$`; anything else is never used as a src.

## manifest
```jsonc
{
  "format": "discord-solo-archive/1",
  "app": { "name": "Discord Solo", "version": "0.1.0" },
  "generatedAt": "2026-11-19T10:00:00.000Z",
  "account": { "id": "1", "username": "solo", "globalName": "Solo" , "avatar": "media/ab/<sha>.png" },  // avatar may be null
  "options": { "scope": "all", "from": null, "to": "2026-11-19T09:00:00.000Z", "includeMedia": true, "guildIds": null },
  "counts": { "guilds": 3, "channels": 40, "threads": 30, "dms": 5, "messages": 12345, "media": 300, "mediaSkipped": 2, "users": 200 },
  "pageSize": 500,
  "dms": [
    { "id": "…", "type": 1, "name": "Budi", "icon": null, "recipients": ["userId"], "count": 1200, "pages": 3,
      "first": "ISO", "last": "ISO" }                        // type 1 = DM, 3 = group DM; first/last null when empty
  ],
  "guilds": [
    { "id": "…", "name": "Studio", "icon": "media/…" , "lost": false,   // lost = the account is no longer in it
      "categories": [ { "id": "…", "name": "Info", "position": 0 } ],
      "channels": [
        { "id": "…", "type": 0, "name": "general", "parentId": "<category id or null>", "position": 0,
          "topic": null, "nsfw": false, "count": 3000, "pages": 6, "first": "ISO", "last": "ISO",
          "status": "ok",                                     // ok | empty | no_access | error | skipped
          "threads": [
            { "id": "…", "type": 11, "name": "post title", "count": 10, "pages": 1, "first": "ISO", "last": "ISO",
              "archived": true, "tags": ["Paid"], "status": "ok" }
          ] }
      ] }
  ]
}
```
Channel types: 0 text, 2 voice (text-in-voice), 5 announcement, 13 stage, 15 forum, 16 media. Thread types: 10
announcement thread, 11 public thread, 12 private thread. A forum (15) usually has `count: 0` itself and its posts are
its `threads`. Order in the arrays = the order to show (the builder sorts by position, then name).

Optional: `"roles": { "<roleId>": { "n": "role name" } }` (for `<@&id>` mentions). `dms` are ordered by newest
activity first.

For history exports, `options.from` and `options.to` record the effective inclusive bounds. A null bound is open.
New archives omit channels without access and their threads. Categories are included when they contain an exported channel.
The `latest` scope captures the newest 50 messages per conversation, or all available messages in a shorter conversation.
The archive records `options.messageLimit` as 50. The same `options` are stored in
`json/export.json`. Server channels in `json/channels.json` can have `threadDiscovery.active` and
`threadDiscovery.archived` entries containing a `status` and an `error` independent of message history.
`options.serverChannelLimit` records the limit for ordinary server channels. An optional `historyStop` value of `limit`
or `stalled` in the manifest and `json/channels.json` records why an individual channel's history ended early.
`partial` is true in the manifest and `json/export.json` when a conversation history, thread listing, or requested media file
could not be completed. `counts.partialChannels`, `counts.failedThreadLists`, and `counts.mediaSkipped` summarize those results.

## users
`{ "<userId>": { "n": "display name", "u": "username", "a": "media/…" | null, "b": true } }` (`b` only for bots).
A message whose author is missing from `users` falls back to its own `an` field, then to "Unknown".

## message (inside a page chunk; every field except id/ts/a/ty is optional)
Messages inside a chunk, and chunks 1..pages, are ordered oldest -> newest by snowflake id.
```jsonc
{
  "id": "…", "ts": "ISO", "ed": "ISO",          // ed = edited at
  "del": true,                                    // the app saw it deleted on Discord
  "a": "authorId", "an": "author name fallback", "ty": 0,
  "c": "content, Discord markdown, raw",
  "sys": "Budi pinned a message.",                // system line (types other than 0/19/20/23), already worded
  "ref": { "id": "…", "ch": "…", "a": "authorId", "c": "first 200 chars", "missing": true },  // reply target; missing = deleted / not in archive
  "fw": [ { "ts": "ISO", "c": "…", "at": [ ...attachments ], "em": [ ...embeds ], "ch": "origin channel id" } ],  // forwards
  "at": [ { "n": "file.png", "ct": "image/png", "sz": 12345, "p": "media/…", "w": 64, "h": 64,
            "sk": "too_large", "sp": true } ],    // p null + sk = not downloaded (too_large | failed | disabled | blocked); sp = spoiler
  "em": [ { "ty": "rich", "ti": "title", "u": "https://…", "de": "desc (markdown)", "co": 16711680,
            "au": { "n": "author", "u": "https://…" }, "fi": [ { "n": "name", "v": "value (markdown)", "il": true } ],
            "im": { "p": "media/…", "u": "https://…", "w": 640, "h": 360 }, "th": { "p": "media/…", "u": "https://…" },
            "vi": { "u": "https://…" }, "fo": { "t": "footer" }, "pr": { "n": "YouTube" }, "ts": "ISO" } ],
  "st": [ { "n": "sticker name", "p": "media/…" } ],
  "re": [ { "e": "👍", "id": null, "n": "👍", "p": null, "c": 3, "me": true } ],   // custom emoji: id + n + p (p may be null)
  "mn": ["userId"],                               // mentioned users
  "pin": true,
  "th": { "id": "thread id", "n": "thread name", "c": 12 },    // a thread started from this message
  "poll": { "q": "question", "ans": [ { "t": "answer", "c": 4 } ], "exp": "ISO" },
  "emj": { "<emojiId>": "media/…" }               // images for custom emoji used in c / fw / em
}
```
Markdown the viewer understands (Discord flavour): `**bold**`, `*italic*` / `_italic_`, `__underline__`, `~~strike~~`,
`||spoiler||`, `` `code` ``, fenced code blocks, `> quote`, `>>> quote rest`, `#`/`##`/`###` headers, `-# subtext`,
`- `/`* ` lists, `[text](url)`, bare `https://` links, `<https://…>`, `<@id>`/`<@!id>` (user), `<#id>` (channel),
`<@&id>` (role), `@everyone`/`@here`, `<:name:id>`/`<a:name:id>` (custom emoji, image from `emj` when present, else
`:name:`), `<t:unix:style>` (timestamp, shown in the reader's local time).

## Security rules for the viewer (all message, name and file data is attacker-controlled)
- Never put archive data through `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `Function`
  or inline event handlers. Build nodes with `createElement` + `textContent`.
- Links: only `http:` and `https:` (checked with `new URL`), `target="_blank" rel="noopener noreferrer nofollow"`.
  Anything else renders as plain text.
- `src` attributes only from `p` fields matching the media regex above. Remote URLs (embed `u`, image `u`) are never
  loaded: they show as links.
- `index.html` carries a CSP meta that allows nothing remote and no inline script.
- Channel ids from the manifest are checked against `^[0-9]{1,25}$` before they become part of a chunk path.
- Files the viewer links to (opens) are only these types, which every browser opens harmlessly: png jpg jpeg gif webp
  avif bmp ico apng mp4 m4v webm ogv mp3 m4a wav ogg oga opus flac pdf txt json zip gz. Anything else (including svg and
  html) is shown as a file card with its location, never as a link or an inline image.
