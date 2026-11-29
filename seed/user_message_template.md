# THE filter: user message format v1 (contract, 2026-11-19)

ONE format, byte-for-byte the same in jala and the Truck. System message = the filter text, verbatim. User message =
exactly these lines, in this order, LF newlines, nothing before or after:

    source: <discord|web|manual>
    server: <server name | ->
    channel: <#channel for discord | web source name | ->
    thread_title: <forum thread title | ->
    posted_at: <YYYY-MM-DDTHH:MM:SSZ | unknown>
    judged_at: <YYYY-MM-DDTHH:MM:SSZ>
    author_is_bot: <true|false|unknown>
    url: <link | ->
    input: <text|screenshot>
    body:
    <body>

Rules
- Header values: one line each. CR, LF and TAB become a space, runs of spaces collapse to one, the value is trimmed, then
  cut to 200 chars. A missing or empty value is "-" (ASCII hyphen). Timestamps are UTC, second precision, with Z.
- discord: `channel` is "#" + the channel name. For a forum post it is the PARENT forum channel, and `thread_title` is
  the post's title. `url` is the message link when known, else "-".
- web: `server` is "-"; `channel` is the source name (e.g. "Upwork Game"); `thread_title` is the job title; `url` is the job URL.
- manual (Truck form): `server` and `channel` come from the form when given, else "-"; `input: screenshot`; the image
  goes as an image part of this same user message. `body` = the form's fields as "label: value" lines.
- body: the post's full text as the AI should judge it: message text + embed titles/descriptions/fields + forwarded
  text + attachment file names, in that order, joined with blank lines. NUL removed, trimmed, cut to 6,000 chars. Inner
  newlines are kept. Nothing comes after the body.
- `judged_at` is the time of THIS call (the filter uses it with posted_at for its "older than 2 months" rule).
- Nothing else goes in: no rate/engine/work_summary/is_rev_share lines from an earlier AI. The filter reads everything
  from the body.

jala stores the exact body it judged in caught_opportunities.filter_body (text ≤6000). The Truck rebuilds this message
from that column plus the row's own server/channel/thread/time/url columns for any row jala hands over 'unfiltered', so
both sides judge the same input.
