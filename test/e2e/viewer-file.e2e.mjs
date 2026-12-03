#!/usr/bin/env node
/**
 * viewer-file.e2e.mjs: real-browser check of the offline archive viewer opened straight from disk (file://).
 *
 *   node test/e2e/viewer-file.e2e.mjs
 *
 * Generates the sample archive (scripts/make-sample-archive.mjs) into a temp folder, opens its index.html in headless
 * Chromium (patchright) with no server and no network, and checks navigation, paging, every message variant,
 * search, XSS safety, zero network requests, zero console errors, theme and phone layout. Prints PASS / FAIL per
 * step and exits 0 only when every step passed.
 *
 * Patchright disables Playwright's console events, so console / exceptions / CSP reports / requests are recorded
 * through a raw CDP session (Runtime, Log, Network) attached before the page loads.
 *
 * Env: VIEWER_E2E_CHANNEL=chromium  use the full Chromium build instead of the headless shell
 *      VIEWER_E2E_KEEP=1            keep the generated archive (path printed)
 *      VIEWER_E2E_SCREENS=<dir>     screenshot folder (default: the discord-solo deploy screens folder)
 *      VIEWER_E2E_NO_HEAT_WAIT=1    skip the CPU temperature wait (this laptop throttles above ~85 C)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'patchright';
import { forumPostId, ID, makeSampleArchive, SEARCH_TOKEN, XSS, XSS_USER_NAME } from '../../scripts/make-sample-archive.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SCREENS = process.env.VIEWER_E2E_SCREENS || '/home/diaz/Documents/diary/deploys/discord-solo-2026-11/screens';
const MEDIA_RE = /^media\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{1,8}$/;

let failures = 0;
let passes = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    passes++;
    console.log(`PASS ${name}${detail ? ` (${detail})` : ''} [${Date.now() - t0} ms]`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${e && e.message ? e.message : e}`);
  }
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cpuTemp() {
  try {
    const out = execFileSync('sensors', [], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /Package id 0:\s*\+?([0-9.]+)/.exec(out);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}
async function waitCool() {
  if (process.env.VIEWER_E2E_NO_HEAT_WAIT) return;
  for (let i = 0; i < 10; i++) {
    const t = cpuTemp();
    if (t === null || t <= 85) return;
    console.log(`  (CPU package at ${t} C, waiting 60 s before starting the browser)`);
    await sleep(60000);
  }
}

// ------------------------------------------------------------------------------------------------ sample archive
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-solo-viewer-'));
const dir = path.join(tmpRoot, 'archive');
let sample;
await step('generate the sample archive (module API)', () => {
  sample = makeSampleArchive(dir);
  for (const f of ['index.html', 'assets/viewer.js', 'assets/viewer.css', 'data/manifest.js', 'data/users.js', 'README.txt', 'json/export.json']) {
    ok(fs.existsSync(path.join(dir, f)), `missing ${f}`);
  }
  const c = sample.manifest.counts;
  ok(sample.manifest.guilds.length === 2 && sample.manifest.dms.length === 3, 'guild / dm count');
  const general = sample.manifest.guilds[0].channels.find((x) => x.id === ID.chGeneral);
  eq([general.count, general.pages], [1234, 3], '#general count/pages');
  const media = fs.readdirSync(path.join(dir, 'media'), { recursive: true }).filter((f) => f.includes('.'));
  ok(media.every((f) => MEDIA_RE.test(`media/${f.split(path.sep).join('/')}`)), 'media names');
  return `${c.messages} messages, ${sample.chunks} chunks, ${c.media} media files`;
});
await step('generate the sample archive (CLI, deterministic)', () => {
  const dir2 = path.join(tmpRoot, 'cli');
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'make-sample-archive.mjs'), dir2], { encoding: 'utf8' });
  ok(r.status === 0, `exit ${r.status}: ${r.stderr}`);
  const a = fs.readFileSync(path.join(dir, 'data', 'manifest.js'), 'utf8');
  const b = fs.readFileSync(path.join(dir2, 'data', 'manifest.js'), 'utf8');
  ok(a === b, 'two runs differ');
  const again = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'make-sample-archive.mjs'), dir2], { encoding: 'utf8' });
  ok(again.status !== 0 && /non-empty/.test(again.stderr), 'must refuse a non-empty folder');
  return 'same manifest twice, refuses a non-empty folder';
});
const variantChunk = JSON.parse(
  ((t) => t.slice(t.indexOf('['), t.lastIndexOf(']') + 1))(fs.readFileSync(path.join(dir, 'data', 'c', ID.chVariants, '1.js'), 'utf8')),
);
const V = sample.variant;
const fileUrl = pathToFileURL(path.join(dir, 'index.html')).href;
const archiveUrl = `${pathToFileURL(dir).href}/`;

// ------------------------------------------------------------------------------------------------ browser + recorders
await waitCool();
const browser = await chromium.launch({ headless: true, ...(process.env.VIEWER_E2E_CHANNEL ? { channel: process.env.VIEWER_E2E_CHANNEL } : {}) });
const requests = []; // { url, initiator, initiatorUrl, phase }
const consoleMsgs = []; // { kind, level, text, url, phase }
const dialogs = [];
let phase = 'main';

async function record(context, page) {
  const cdp = await context.newCDPSession(page);
  cdp.on('Network.requestWillBeSent', (e) =>
    requests.push({ url: e.request.url, initiator: e.initiator && e.initiator.type, initiatorUrl: (e.initiator && e.initiator.url) || '', phase }),
  );
  cdp.on('Runtime.consoleAPICalled', (e) =>
    consoleMsgs.push({ kind: 'console', level: e.type, text: e.args.map((a) => a.value ?? a.description ?? '').join(' '), url: '', phase }),
  );
  cdp.on('Runtime.exceptionThrown', (e) =>
    consoleMsgs.push({ kind: 'exception', level: 'error', text: (e.exceptionDetails.exception && e.exceptionDetails.exception.description) || e.exceptionDetails.text, url: e.exceptionDetails.url || '', phase }),
  );
  cdp.on('Log.entryAdded', (e) => consoleMsgs.push({ kind: 'log', level: e.entry.level, text: e.entry.text, url: e.entry.url || '', phase }));
  await cdp.send('Network.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    d.dismiss().catch(() => {});
  });
  return cdp;
}
async function newPage(options) {
  const context = await browser.newContext(options);
  context.on('request', (r) => requests.push({ url: r.url(), initiator: 'playwright', initiatorUrl: '', phase }));
  context.on('page', (p) => p.on('dialog', (d) => {
    dialogs.push(d.message());
    d.dismiss().catch(() => {});
  }));
  const page = await context.newPage();
  await record(context, page);
  return { context, page };
}

// Use a non-English browser locale to verify the viewer's English formatting on every machine.
const LOCALE = { locale: 'id-ID', timezoneId: 'Asia/Jakarta' };
const { context, page } = await newPage({ viewport: { width: 1366, height: 900 }, colorScheme: 'light', ...LOCALE });
const ev = (fn, arg) => page.evaluate(fn, arg); // isolated world (DOM only)
const evMain = (fn, arg) => page.evaluate(fn, arg, false); // the page's own world (window.__xss etc.)
async function go(hash) {
  await ev((h) => {
    location.hash = h;
  }, hash);
}
// The list carries its channel id, so a stale list from the previous route can never satisfy the wait.
async function waitPage(p, ch, pg) {
  await p.waitForFunction(
    ([c, n]) => {
      const l = document.querySelector('.msgs[data-state="ready"]');
      return !!l && l.getAttribute('data-ch') === c && l.getAttribute('data-page') === String(n) && location.hash.startsWith(`#/c/${c}/${n}`);
    },
    [ch, pg],
    { timeout: 15000 },
  );
}
// Same for search: the view's own query box must hold this query.
async function waitSearch(p, q, state) {
  await p.waitForFunction(
    ([query, st]) => {
      const box = document.getElementById('q2');
      const res = document.querySelector('.sr-results');
      return !!box && !!res && box.value === query && res.getAttribute('data-state') === st;
    },
    [q, state || 'done'],
    { timeout: 30000 },
  );
}
const waitReady = (ch, pg) => waitPage(page, ch, pg);
async function scrollToEl(sel) {
  await ev((s) => {
    const n = document.querySelector(s);
    if (!n) throw new Error(`no element ${s}`);
    const main = document.getElementById('main');
    main.scrollTop += n.getBoundingClientRect().top - main.getBoundingClientRect().top - 150;
  }, sel);
}
async function imageLoaded(sel) {
  await scrollToEl(sel);
  await page.waitForFunction((s) => {
    const img = document.querySelector(s);
    return img && img.complete && img.naturalWidth > 0;
  }, sel, { timeout: 10000 });
  return ev((s) => document.querySelector(s).naturalWidth, sel);
}
const msg = (key) => `#m-${V[key]}`;
const text = (sel) => ev((s) => (document.querySelector(s) ? document.querySelector(s).textContent : null), sel);
const texts = (sel) => ev((s) => Array.from(document.querySelectorAll(s), (n) => n.textContent), sel);
const count = (sel) => ev((s) => document.querySelectorAll(s).length, sel);
const chunkRequests = () => [...new Set(requests.filter((r) => r.url.includes('/data/c/') && r.initiator !== 'playwright').map((r) => r.url.slice(r.url.indexOf('/data/c/') + 1)))];

// ------------------------------------------------------------------------------------------------ boot + sidebar
await step('open index.html from file:// (no server)', async () => {
  await page.goto(fileUrl);
  await page.waitForSelector('#sidebar .sb-guild', { timeout: 15000 });
  const title = await page.title();
  eq(await ev(() => document.documentElement.lang), 'en', 'English document language');
  ok(/Discord Archive/.test(title), `title ${title}`);
  ok((await count('#boot-fallback')) === 0, 'boot fallback still shown');
  ok(await text('.home h1'), 'home view');
  return title;
});

await step('sidebar: DMs + group DM, newest activity first, with counts', async () => {
  const names = await texts('.sb-sec-dms .sb-dm .sb-name');
  eq(names, ['Budi Santoso', 'Budi Santoso, Siti, Rina', XSS_USER_NAME], 'DM order');
  const manifestOrder = sample.manifest.dms.map((d) => d.id);
  ok(manifestOrder[0] === ID.dmXss, 'sample must list DMs out of activity order');
  eq(await texts('.sb-sec-dms .sb-dm .count'), ['30', '11', '3'], 'DM counts');
  return names.join(' | ');
});

await step('sidebar: both guilds, lost one marked "left"', async () => {
  const guilds = await texts('.sb-guild .sb-guild-name');
  eq(guilds, ['Studio Smelter', `Former Server ${XSS.svg}`], 'guild names');
  eq(await texts(`.sb-guild[data-guild="${ID.guildB}"] .badge-lost`), ['left'], 'lost badge');
  eq(await count(`.sb-guild[data-guild="${ID.guildA}"] .badge-lost`), 0, 'no lost badge on live guild');
  return guilds.length + ' guilds';
});

await step('sidebar: categories in order, channels with type icons, counts and status labels', async () => {
  const cats = await texts(`.sb-guild[data-guild="${ID.guildA}"] .sb-cat-name`);
  eq(cats, ['Info', 'General', 'Forum & Gallery', `Voice ${XSS.img}`], 'category order');
  const chans = await texts(`.sb-guild[data-guild="${ID.guildA}"] .sb-ch .sb-name`);
  eq(chans, ['rules', 'announcements', XSS.script, 'general', 'discussion', 'message-variants', 'admin-only', 'empty', 'failed', 'skipped', 'job-openings', 'gallery', 'Voice Room', 'Stage'], 'channel order');
  const kinds = await ev(() => Array.from(document.querySelectorAll('.sb-ch'), (a) => a.getAttribute('data-kind')));
  for (const k of ['0', '5', '2', '13', '15', '16']) ok(kinds.includes(k), `no channel of type ${k}`);
  const status = await ev(() => Object.fromEntries(Array.from(document.querySelectorAll('.sb-ch.is-muted'), (a) => [a.querySelector('.sb-name').textContent, a.querySelector('.sb-status') && a.querySelector('.sb-status').textContent])));
  eq(status, { 'admin-only': 'no access', empty: 'empty', failed: 'failed', skipped: 'skipped', Stage: 'empty' }, 'status labels');
  const generalCount = await text(`.sb-ch[data-ch="${ID.chGeneral}"] .count`);
  ok(/^1,234$/.test(generalCount), `general count "${generalCount}"`);
  const icons = await ev(() => Array.from(document.querySelectorAll('.sb-ch'), (a) => a.querySelector('svg.icon path').getAttribute('d')));
  ok(new Set(icons).size >= 6, 'distinct type icons');
  return `${cats.length} categories, ${chans.length} channels`;
});

await step('sidebar: forum posts (12, archived marked) and channel threads nested + collapsible', async () => {
  ok((await count(`#t-${ID.chForum}:not([hidden])`)) === 0, 'forum posts start collapsed');
  await page.click(`.sb-ch[data-ch="${ID.chForum}"] + .sb-thr-toggle`);
  eq(await count(`#t-${ID.chForum} .sb-thread`), 12, 'forum posts');
  eq(await count(`#t-${ID.chForum} .sb-thread .badge-arch`), 4, 'archived posts');
  ok((await texts(`#t-${ID.chForum} .sb-thread .sb-name`)).includes(`${XSS.svg} job-openings`), 'xss post name as text');
  await page.click(`.sb-ch[data-ch="${ID.chDiscussion}"] + .sb-thr-toggle`);
  eq(await texts(`#t-${ID.chDiscussion} .sb-thread .sb-name`), ['Long thread', 'Old thread', XSS.img], 'discussion threads');
  eq(await texts(`#t-${ID.chDiscussion} .badge-arch`), ['archived', 'private'], 'archived + private badges');
  await page.click(`.sb-ch[data-ch="${ID.chDiscussion}"] + .sb-thr-toggle`);
  eq(await count(`#t-${ID.chDiscussion}[hidden]`), 1, 'thread list collapses again');
  await page.click(`.sb-guild[data-guild="${ID.guildB}"] .sb-guild-head`);
  eq(await count(`#g-${ID.guildB}[hidden]`), 1, 'guild collapses');
  await page.click(`.sb-guild[data-guild="${ID.guildB}"] .sb-guild-head`);
  eq(await count(`#g-${ID.guildB}:not([hidden])`), 1, 'guild expands');
  return '12 posts, 3 threads';
});

await step('forum channel opens as a post list', async () => {
  await page.click(`.sb-ch[data-ch="${ID.chForum}"]`);
  await page.waitForSelector('.forum-post');
  eq(await count('.forum-post'), 12, 'post cards');
  eq(await ev(() => location.hash), `#/c/${ID.chForum}`, 'forum hash');
  return '12 cards';
});

await step('no_access / error / skipped / empty channels explain themselves', async () => {
  const want = { [ID.chNoAccess]: 'No access', [ID.chError]: 'Could not retrieve messages', [ID.chSkipped]: 'Skipped', [ID.chEmpty]: 'Empty' };
  for (const [id, title] of Object.entries(want)) {
    await go(`#/c/${id}`);
    await page.waitForFunction(([t]) => {
      const h = document.querySelector('.panel h2');
      return h && h.textContent === t;
    }, [title]);
  }
  return Object.values(want).join(', ');
});

await step('sidebar quick filter (channel names)', async () => {
  await page.fill('#flt', 'job');
  await page.waitForFunction(() => !document.querySelector('.sb-filter').hidden && document.querySelector('.sb-tree').hidden);
  const n = await count('.sb-filter .sb-item');
  ok(n === 12 + 1, `filter hits ${n}`);
  await page.fill('#flt', '');
  await page.waitForFunction(() => document.querySelector('.sb-filter').hidden && !document.querySelector('.sb-tree').hidden);
  return `${n} hits for "job"`;
});

// ------------------------------------------------------------------------------------------------ paging
await step('big channel opens on its newest page (3 of 3), one chunk loaded, scrolled to bottom', async () => {
  const before = chunkRequests().length;
  await page.click(`.sb-ch[data-ch="${ID.chGeneral}"]`);
  await waitReady(ID.chGeneral, 3);
  eq(await text('.ch-head .pg-label'), 'Page 3 of 3', 'pager label');
  eq(await ev(() => location.hash), `#/c/${ID.chGeneral}/3`, 'hash');
  eq(await count('.msgs .msg'), 234, 'messages on page 3');
  ok((await text('.msgs .msg:last-child .md')).startsWith('Message number 1234'), 'newest message last');
  const loaded = chunkRequests().slice(before);
  eq(loaded, [`data/c/${ID.chGeneral}/3.js`], 'only the needed chunk is loaded');
  await page.waitForFunction(() => {
    const m = document.getElementById('main');
    return m.scrollTop + m.clientHeight >= m.scrollHeight - 4;
  });
  return 'ok';
});

let renderMs = 0;
await step('paging: older (page 2, 500 msgs, fast render), first page, hash updates', async () => {
  await page.click('.ch-head .pg-prev');
  await waitReady(ID.chGeneral, 2);
  eq(await text('.ch-head .pg-label'), 'Page 2 of 3', 'label page 2');
  eq(await count('.msgs .msg'), 500, 'page 2 holds 500 messages (DOM = one page)');
  renderMs = Number(await ev(() => document.querySelector('.msgs').getAttribute('data-render-ms')));
  ok(renderMs > 0 && renderMs < 1000, `render took ${renderMs} ms`);
  await page.click('.ch-head .pg-first');
  await waitReady(ID.chGeneral, 1);
  eq(await text('.ch-head .pg-label'), 'Page 1 of 3', 'label page 1');
  ok((await text('.msgs .msg .md')).startsWith('Message number 1 in #general'), 'oldest message first');
  ok(await ev(() => document.querySelector('.ch-head .pg-prev').disabled && document.querySelector('.ch-head .pg-first').disabled), 'older/first disabled on page 1');
  return `500-message page rendered in ${renderMs} ms`;
});

await step('reload restores the page from the hash', async () => {
  await page.reload();
  await waitReady(ID.chGeneral, 1);
  eq(await text('.ch-head .pg-label'), 'Page 1 of 3', 'label after reload');
  eq(await ev(() => document.querySelector('.sb-item[aria-current="page"]') && document.querySelector('.sb-item[aria-current="page"]').getAttribute('data-ch')), ID.chGeneral, 'active channel');
  return 'ok';
});

await step('back / forward walk the page history', async () => {
  await ev(() => history.back());
  await waitReady(ID.chGeneral, 2);
  await ev(() => history.back());
  await waitReady(ID.chGeneral, 3);
  await ev(() => history.forward());
  await waitReady(ID.chGeneral, 2);
  await ev(() => history.forward());
  await waitReady(ID.chGeneral, 1);
  return '3 -> 2 -> 1 and back';
});

await step('reply on page 3 jumps to its target on page 1 (searched page) and highlights it', async () => {
  await page.click('.ch-head .pg-last');
  await waitReady(ID.chGeneral, 3);
  const replyMsg = `#m-${sample.generalIds[1100]}`;
  const targetId = sample.generalIds[10];
  await scrollToEl(replyMsg);
  ok((await text(`${replyMsg} .reply-author`)) === '@Siti' || (await text(`${replyMsg} .reply-author`)).startsWith('@'), 'reply author');
  await page.click(`${replyMsg} .reply-jump`);
  await waitReady(ID.chGeneral, 1);
  await page.waitForSelector(`#m-${targetId}.msg--target`);
  eq(await ev(() => location.hash), `#/c/${ID.chGeneral}/1/${targetId}`, 'hash with message');
  const inView = await ev((id) => {
    const r = document.getElementById(`m-${id}`).getBoundingClientRect();
    const m = document.getElementById('main').getBoundingClientRect();
    return r.top >= m.top && r.bottom <= m.bottom;
  }, targetId);
  ok(inView, 'target scrolled into view');
  return 'page 3 -> page 1';
});

// ------------------------------------------------------------------------------------------------ message variants
await step('open the all-variants channel', async () => {
  await page.click(`.sb-ch[data-ch="${ID.chVariants}"]`);
  await waitReady(ID.chVariants, 1);
  eq(await count('.msgs .msg'), variantChunk.length, 'all messages rendered');
  return `${variantChunk.length} messages`;
});

await step('markdown: headers, subtext, bold/italic/underline/strike, code, pre, quotes, lists, escapes', async () => {
  const m = msg('markdown');
  eq(await texts(`${m} h1`), ['Heading H1'], 'h1');
  eq(await texts(`${m} h2`), ['Heading H2'], 'h2');
  eq(await texts(`${m} h3`), ['Heading H3'], 'h3');
  eq(await texts(`${m} .md-sub`), ['small subtext'], 'subtext');
  eq(await texts(`${m} .md > strong`), ['bold', 'bold italic'], 'strong');
  eq(await texts(`${m} .md > em`), ['italic', 'also italic'], 'em');
  eq(await texts(`${m} strong > em`), ['bold italic'], 'bold italic');
  eq(await texts(`${m} u`), ['underline'], 'underline');
  eq(await texts(`${m} s`), ['strike'], 'strike');
  eq(await texts(`${m} code.md-code`), ['inline code'], 'inline code');
  eq(await texts(`${m} blockquote`), ['single line quote'], 'quote');
  eq(await texts(`${m} .md > ul > li`), ['first item', 'second itemnested item', 'star item'], 'bullet list (- and *)');
  eq(await count(`${m} .md > ul`), 1, 'one bullet list');
  eq(await texts(`${m} .md > ul > li > ul > li`), ['nested item'], 'nested list');
  eq(await texts(`${m} .md > ol > li`), ['first number', 'second number'], 'ordered list');
  ok((await text(`${m} .md`)).includes('escape: *plain text* and snake_case_name stays plain'), 'escapes + snake_case');
  const code = msg('code');
  eq(await count(`${code} pre.md-pre > code`), 1, 'fenced code block');
  ok((await text(`${code} pre`)).includes('const x = 1 < 2 && "<b>plain HTML</b>";'), 'code text');
  eq(await count(`${code} pre b`), 0, 'no html inside code');
  eq(await ev((s) => getComputedStyle(document.querySelector(s)).fontFamily.toLowerCase().includes('mono'), `${code} pre`), true, 'monospace');
  const q = msg('quoteAll');
  ok((await text(`${q} blockquote`)).includes('third line bold'), '>>> quote');
  eq(await texts(`${q} blockquote strong`), ['bold'], 'markdown inside quote');
  return 'all forms';
});

await step('spoiler text is hidden until clicked (and works from the keyboard)', async () => {
  const sp = `${msg('markdown')} .spoiler`;
  const hidden = await ev((s) => {
    const n = document.querySelector(s);
    return { cls: n.className, color: getComputedStyle(n).color, inner: getComputedStyle(n.firstElementChild).visibility, role: n.getAttribute('role') };
  }, sp);
  ok(!hidden.cls.includes('revealed') && hidden.color === 'rgba(0, 0, 0, 0)' && hidden.inner === 'hidden' && hidden.role === 'button', `hidden spoiler ${JSON.stringify(hidden)}`);
  await scrollToEl(sp);
  await page.click(sp);
  const shown = await ev((s) => {
    const n = document.querySelector(s);
    return { cls: n.className, color: getComputedStyle(n).color, text: n.textContent };
  }, sp);
  ok(shown.cls.includes('revealed') && shown.color !== 'rgba(0, 0, 0, 0)' && shown.text === 'secret spoiler', `revealed spoiler ${JSON.stringify(shown)}`);
  const kb = `${msg('xssMixed')} .spoiler`;
  await scrollToEl(kb);
  await page.focus(kb);
  await page.keyboard.press('Enter');
  ok((await ev((s) => document.querySelector(s).className, kb)).includes('revealed'), 'Enter reveals');
  return 'click + Enter';
});

await step('links: http(s) only, new tab, noopener/noreferrer/nofollow; javascript:/data: stay plain text', async () => {
  const m = msg('links');
  const links = await ev((s) => Array.from(document.querySelectorAll(`${s} a`), (a) => ({ t: a.textContent, href: a.getAttribute('href'), target: a.target, rel: a.rel })), m);
  eq(links.map((l) => l.href), ['https://example.com/studio', 'https://example.org/path?q=1&x=2', 'https://example.net/no-embed', `https://example.com/${'a'.repeat(300)}`], 'anchors');
  ok(links.every((l) => l.target === '_blank' && l.rel === 'noopener noreferrer nofollow'), 'target/rel');
  eq(links[0].t, 'our site (example.com)', 'masked link text + its real host');
  ok(await ev((s) => Array.from(document.querySelectorAll(`${s} a`)).every((a) => a.getAttribute('dir') === 'ltr'), m), 'links are bidi-isolated');
  const body = await text(`${m} .md`);
  ok(body.includes(`[x](${XSS.js})`) && body.includes('[z](JaVaScRiPt:window.') && body.includes('[d](data:text/html,<script>window.__xss=1</script>)'), 'unsafe links visible as text');
  return `${links.length} safe anchors`;
});

await step('mentions resolve through users / channels; @everyone/@here; unknown ids', async () => {
  const m = msg('mentions');
  eq(await texts(`${m} .mention`), ['@Siti', '@Rina', '#general', '#unknown-channel', '@unknown-role', '@everyone', '@here', '@unknown-user'], 'mentions');
  eq(await ev((s) => document.querySelector(`${s} a.mention`).getAttribute('href'), m), `#/c/${ID.chGeneral}/3`, 'channel mention link');
  return 'ok';
});

await step('custom emoji: image from emj (loads) / :name: fallback / jumbo', async () => {
  const w = await imageLoaded(`${msg('emoji')} img.emoji`);
  eq(await ev((s) => document.querySelector(s).alt, `${msg('emoji')} img.emoji`), ':smelter:', 'alt');
  eq(await texts(`${msg('emoji')} .emoji-text`), [':dance:'], 'fallback');
  eq(await count(`${msg('jumbo')} .md-jumbo img.emoji`), 2, 'jumbo emoji');
  return `naturalWidth ${w}`;
});

await step('<t:...> timestamps in English with a non-English browser locale', async () => {
  const ts = await ev((s) => Array.from(document.querySelectorAll(`${s} time.ts-mention`), (t) => [t.getAttribute('datetime'), t.textContent]), msg('timestamps'));
  eq(ts.length, 8, 'timestamp count (styles F R d t default D T f)');
  ok(ts.every(([d, t]) => d === '2025-11-21T08:00:00.000Z' && t.length > 3 && !t.includes('<t:')), JSON.stringify(ts));
  ok(ts[0][1].includes('Friday, November 21, 2025'), JSON.stringify(ts));
  return ts.map((x) => x[1]).slice(0, 2).join(' | ');
});

await step('long (4,000 chars), RTL and zalgo text render without breaking the layout', async () => {
  eq((await text(`${msg('long')} .md`)).length, 4000, '4000 chars');
  eq(await ev((s) => getComputedStyle(document.querySelector(s)).direction, `${msg('rtl')} .md`), 'rtl', 'rtl direction');
  ok((await text(`${msg('zalgo')} .md`)).length > 100, 'zalgo text');
  // Newlines (and U+2028 / U+2029) stay text inside the pre-wrap block: line breaks without one <br> per line.
  const sep = await ev((s) => {
    const md = document.querySelector(`${s} .md`);
    return [md.textContent.split('\n').length - 1, md.querySelectorAll('br').length, getComputedStyle(md).whiteSpace, md.getClientRects()[0].height > 30];
  }, msg('separators'));
  eq(sep, [2, 0, 'pre-wrap', true], 'U+2028 / U+2029 shown as line breaks');
  const sw = await ev(() => ({ doc: document.documentElement.scrollWidth, win: innerWidth, main: document.getElementById('main').scrollWidth, mainc: document.getElementById('main').clientWidth }));
  ok(sw.doc <= sw.win && sw.main <= sw.mainc + 1, `horizontal overflow ${JSON.stringify(sw)}`);
  return 'ok';
});

await step('grouping (same author < 7 min), day separators, unknown authors, bot badge, mention of me', async () => {
  const cls = (k) => ev((s) => document.querySelector(s).className, msg(k));
  ok(!(await cls('first')).includes('msg--compact'), 'first not compact');
  ok((await cls('group2')).includes('msg--compact') && (await cls('group3')).includes('msg--compact'), 'grouped');
  ok(!(await cls('afterGap')).includes('msg--compact'), 'new group after 10 min');
  eq(await count('.msgs .day-sep'), 3, 'day separators');
  eq(await text(`${msg('ghostNamed')} .msg-author`), 'Deleted User', 'an fallback');
  eq(await text(`${msg('ghostUnnamed')} .msg-author`), 'Unknown', 'Unknown fallback');
  eq(await text(`${msg('botPlain')} .badge-bot`), 'BOT', 'bot badge');
  ok((await cls('mentionMe')).includes('msg--mention'), 'mention of the account highlighted');
  return 'ok';
});

await step('reply preview + missing original; clicking jumps within the page', async () => {
  eq(await text(`${msg('reply')} .reply-author`), '@Budi Santoso', 'reply author');
  ok((await text(`${msg('reply')} .reply-text`)).startsWith('# Heading H1'), 'reply snippet');
  eq(await text(`${msg('replyMissing')} .reply-missing`), 'original message unavailable', 'missing original');
  await scrollToEl(msg('reply'));
  await page.click(`${msg('reply')} .reply-jump`);
  await page.waitForSelector(`${msg('markdown')}.msg--target`);
  eq(await ev(() => location.hash), `#/c/${ID.chVariants}/1/${V.markdown}`, 'hash');
  return 'ok';
});

await step('forward block: "Forwarded" label, content, attachment, embed, origin', async () => {
  const f = `${msg('forward')} .fw`;
  eq(await text(`${f} .fw-label`), 'Forwarded', 'label');
  eq(await texts(`${f} .md strong`), ['release'], 'content markdown');
  const w = await imageLoaded(`${f} img.att-img`);
  eq(await text(`${f} .embed-title a`), 'Forwarded embed (example.com)', 'embed');
  ok((await text(`${f} .fw-meta`)).includes('#general'), 'origin channel');
  return `image ${w}px`;
});

await step('rich embed: colour bar, author, title link, description, fields grid, local image, remote-only thumbnail, footer, provider', async () => {
  const info = await ev((s) => {
    const [a, b] = document.querySelectorAll(`${s} .embed`);
    const q = (root, sel) => root.querySelector(sel);
    return {
      colour: getComputedStyle(a).borderLeftColor,
      provider: [q(a, '.embed-provider').textContent, q(b, '.embed-provider').textContent],
      author: q(a, '.embed-author a').getAttribute('href'),
      title: [q(a, '.embed-title a').getAttribute('href'), q(a, '.embed-title a').textContent],
      desc: Array.from(a.querySelectorAll('.embed-desc strong'), (n) => n.textContent),
      fields: a.querySelectorAll('.embed-field').length,
      inline: a.querySelectorAll('.embed-field.inline').length,
      imgSrc: q(a, '.embed-image img').getAttribute('src'),
      remoteA: Array.from(a.querySelectorAll('.embed-remote a'), (n) => n.getAttribute('href')),
      remoteB: Array.from(b.querySelectorAll('.embed-remote a'), (n) => n.getAttribute('href')),
      footer: q(a, '.embed-footer').textContent,
      remoteImgs: Array.from(document.querySelectorAll(`${s} img`), (n) => n.getAttribute('src')).filter((x) => !x.startsWith('media/')),
    };
  }, msg('embeds'));
  eq(info.colour, 'rgb(88, 101, 242)', 'colour bar');
  eq(info.provider, ['Example News', 'YouTube'], 'providers');
  eq(info.author, 'https://example.com/author', 'author link');
  eq(info.title, ['https://example.com/article', 'Rich embed title (example.com)'], 'title link (+ its real host)');
  eq(info.desc, ['bold text'], 'description markdown');
  eq([info.fields, info.inline], [4, 3], 'fields grid (3 inline)');
  ok(MEDIA_RE.test(info.imgSrc), 'local embed image');
  eq(info.remoteA, ['https://cdn.example.com/thumbnail-remote.png'], 'remote-only thumbnail is a link');
  eq(info.remoteB, ['https://www.youtube.com/embed/dQw4w9WgXcQ', 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'], 'video + thumbnail only as links');
  eq(info.remoteImgs, [], 'no remote <img>');
  ok(info.footer.startsWith('Footer embed'), 'footer + timestamp');
  const w = await imageLoaded(`${msg('embeds')} .embed-image img`);
  eq(await count(`${msg('embedImage')} .embed--bare img`), 1, 'image-type embed renders the bare picture');
  return `embed image ${w}px`;
});

await step('attachments: png/gif inline (loaded), click opens the file in a new tab; svg is a card, never an image or link', async () => {
  const m = msg('images');
  const widths = [];
  for (let i = 1; i <= 2; i++) widths.push(await imageLoaded(`${m} .att:nth-of-type(${i}) img`));
  eq(widths, [640, 48], 'natural widths');
  eq(await count(`${m} .att:nth-of-type(1) a.att-img-link[target="_blank"][rel="noopener noreferrer nofollow"]`), 1, 'png opens in a new tab');
  // SVG would run script if opened as a document (also via the browser's own "Open image in new tab").
  eq(await count(`${m} .att:nth-of-type(3) a, ${m} .att:nth-of-type(3) img`), 0, 'svg: no link, no <img>');
  ok((await text(`${m} .att:nth-of-type(3) .att-note`)).includes('Open this file type directly'), 'svg card explains');
  eq(await count('img[src$=".svg"]'), 0, 'no svg <img> anywhere');
  eq(await texts(`${m} .att-name`), ['office-photo.png', 'animation.gif', 'logo.svg'], 'file names');
  const [popup] = await Promise.all([context.waitForEvent('page', { timeout: 10000 }), page.click(`${m} .att:nth-of-type(1) a`)]);
  await popup.waitForLoadState('load');
  const url = popup.url();
  ok(url.startsWith('file://') && url.endsWith('.png') && url.includes('/media/'), `popup url ${url}`);
  await popup.close();
  return widths.join('/') + ' px';
});

await step('attachments: video + audio with controls (metadata loads)', async () => {
  const m = msg('media');
  await scrollToEl(m);
  await page.waitForFunction((s) => {
    const v = document.querySelector(`${s} video`);
    const a = document.querySelector(`${s} audio`);
    return v && a && v.readyState >= 1 && a.readyState >= 1;
  }, m, { timeout: 10000 });
  const info = await ev((s) => {
    const v = document.querySelector(`${s} video`);
    const a = document.querySelector(`${s} audio`);
    return [v.controls, a.controls, v.videoWidth, Math.round(a.duration * 10) / 10, v.getAttribute('src').startsWith('media/')];
  }, m);
  eq(info, [true, true, 32, 0.6, true], 'media elements');
  return 'webm 32x24, wav 0.6 s';
});

await step('attachments: file cards (pdf/txt open links), html never linked, xss file name as text', async () => {
  const m = msg('files');
  eq(await texts(`${m} .att-file .att-name`), ['report.pdf', 'notes.txt', 'page.html'], 'cards');
  const opens = await ev((s) => Array.from(document.querySelectorAll(`${s} .att-file a`), (a) => [a.textContent, a.getAttribute('href').endsWith('.pdf') || a.getAttribute('href').endsWith('.txt'), a.target]), m);
  eq(opens, [['Open', true, '_blank'], ['Open', true, '_blank']], 'open links');
  ok((await text(`${m} .att-file:nth-of-type(3) .att-note`)).includes('Open this file type directly'), 'html explained, not linked');
  ok((await texts(`${m} .att-size`)).every((s) => /\d/.test(s)), 'sizes');
  ok((await texts(`${m} .att-name`)).includes(`${XSS.img}.png`), 'xss file name shown as text');
  return 'ok';
});

await step('attachments: skipped files say why', async () => {
  eq(await texts(`${msg('skipped')} .att-note`), ['File was not downloaded (too large)', 'File was not downloaded (failed)', 'File was not downloaded (disabled)', 'File was not downloaded (blocked)', 'File unavailable in the archive'], 'notes');
  ok((await texts(`${msg('skipped')} .att-size`))[0].includes('MB'), 'size of skipped file');
  return 'ok';
});

await step('spoiler attachment is blurred until clicked', async () => {
  const box = `${msg('spoilerAtt')} .spoiler-box`;
  await scrollToEl(box);
  const before = await ev((s) => [document.querySelector(s).className, getComputedStyle(document.querySelector(`${s} .spoiler-inner`)).filter], box);
  ok(before[0].includes('is-spoiler') && before[1].includes('blur'), `before ${before}`);
  await page.click(`${box} .spoiler-cover`);
  const after = await ev((s) => [document.querySelector(s).className, getComputedStyle(document.querySelector(`${s} .spoiler-inner`)).filter, !!document.querySelector(`${s} .spoiler-cover`)], box);
  ok(!after[0].includes('is-spoiler') && after[1] === 'none' && !after[2], `after ${after}`);
  await imageLoaded(`${box} img`);
  return 'ok';
});

await step('sticker (image + name-only), reactions (me highlighted, custom emoji), poll', async () => {
  eq(await imageLoaded(`${msg('sticker')} img.sticker`), 160, 'sticker image');
  ok((await text(`${msg('stickerXss')} .sticker-missing`)).includes(`${XSS.svg} sticker`), 'sticker name as text');
  const r = msg('reactions');
  eq(await texts(`${r} .reaction-count`), ['3', '2', '1', '12'], 'reaction counts');
  eq(await count(`${r} .reaction.me`), 1, 'me');
  eq(await text(`${r} .reaction.me .reaction-emoji`), '👍', 'unicode reaction');
  eq(await imageLoaded(`${r} .reaction img.emoji`), 48, 'custom reaction image');
  eq(await texts(`${r} .reaction-name`), [':dance:'], 'custom reaction without image');
  const p = msg('poll');
  eq(await text(`${p} .poll-q`), `Choose an engine ${XSS.script}`, 'poll question');
  eq(await texts(`${p} .poll-ans-text`), ['Godot', 'Unity', XSS.img], 'answers');
  eq(await count(`${p} progress`), 3, 'bars');
  ok((await text(`${p} .poll-meta`)).includes('6 votes'), 'total votes');
  return 'ok';
});

await step('pinned marker, "(edited)" with time tooltip, deleted strike + "deleted" badge', async () => {
  eq(await text(`${msg('pinned')} .pin-badge`), 'Pinned', 'pinned badge');
  eq(await text(`${msg('edited')} .edited`), '(edited)', 'edited');
  ok((await ev((s) => document.querySelector(s).title, `${msg('edited')} .edited`)).startsWith('Edited '), 'edited tooltip');
  eq(await text(`${msg('deleted')} .badge-del`), 'deleted', 'deleted badge');
  ok((await ev((s) => getComputedStyle(document.querySelector(s)).textDecorationLine, `${msg('deleted')} .md`)).includes('line-through'), 'strike');
  return 'ok';
});

await step('system lines: every kind rendered (centred, muted), thread created line links the thread', async () => {
  const want = variantChunk.filter((m) => m.sys).map((m) => m.sys);
  eq(await texts('.msg--sys .sys-text'), want, 'system lines');
  eq(await ev(() => getComputedStyle(document.querySelector('.msg--sys .sys-line')).justifyContent), 'center', 'centred');
  ok(new Set(variantChunk.filter((m) => m.sys).map((m) => m.ty)).size >= 20, 'kinds');
  return `${want.length} lines`;
});

await step('link spoofing, overlong masked link, mention inside a link, reply to an unarchived channel, huge image', async () => {
  const isBidi = (s) => [...s].some((c) => {
    const n = c.codePointAt(0);
    return (n >= 0x202a && n <= 0x202e) || (n >= 0x2066 && n <= 0x2069) || n === 0x200e || n === 0x200f || n === 0x61c;
  });
  const link = (k) => ev((s) => {
    const a = document.querySelector(`${s} a`);
    return a ? { dir: a.getAttribute('dir'), text: a.textContent, href: a.getAttribute('href'), host: (a.querySelector('.link-host') || {}).textContent || '' } : null;
  }, msg(k));
  const bidi = await link('bidiLink');
  eq([bidi.dir, bidi.text, isBidi(bidi.text)], ['ltr', 'https://evil.example/moc.knab.www//:sptth', false], 'RLO cannot flip the link text');
  const fake = await link('fakeLabel');
  eq([fake.href, fake.text], ['https://evil.example/login', 'https://www.paypal.com/signin (evil.example)'], 'URL-looking label shows the real host');
  const puny = await link('punycode');
  ok(puny.href.includes('xn--') && puny.host.includes('xn--'), `look-alike host shown as punycode: ${JSON.stringify(puny)}`);
  eq(await count(`${msg('longMasked')} a`), 0, 'overlong masked link is not a link');
  const longText = await text(`${msg('longMasked')} .md`);
  ok(longText.startsWith('before [text stays visible](https://a.example/') && longText.endsWith(') after'), 'overlong masked link stays visible as text');
  eq(await texts(`${msg('mentionInLink')} a span.mention`), ['#general'], 'channel mention inside a link is a plain pill');
  eq(await count('a a'), 0, 'no nested links anywhere');
  eq(await count(`${msg('replyElsewhere')} button.reply-jump`), 0, 'reply into an unarchived channel is not clickable');
  ok((await text(`${msg('replyElsewhere')} .reply-elsewhere`)).includes('Message in another channel'), 'its preview is still shown');
  eq(await count(`${msg('hugeImage')} .att img`), 0, '30000 x 30000 image is not decoded inline');
  ok((await text(`${msg('hugeImage')} .att-note`)).includes('Preview unavailable for this large image'), 'huge image explained');
  eq(await count(`${msg('hugeImage')} .att a.att-open`), 1, 'huge image can still be opened on purpose');
  return 'ok';
});

await step('thread link "Thread: name — N messages" opens the thread', async () => {
  const t = `${msg('threadStarter')} .thread-link`;
  eq(await text(t), 'Thread:Long thread — 620 messages', 'thread link text');
  await scrollToEl(t);
  await page.click(t);
  await waitReady(ID.thLong, 2);
  eq(await text('.ch-title-text'), 'Long thread', 'thread opened');
  ok((await text('.crumbs')).includes('discussion'), 'parent channel in crumbs');
  ok(await ev((id) => !document.getElementById(`t-${id}`).hidden, ID.chDiscussion), 'thread list expanded in the sidebar');
  return 'ok';
});

await step('reply to a message that was never archived: found absent by binary search, not by loading every page', async () => {
  // Grow #general to 8 pages on disk (pages 4-8 newer than page 3) so a full scan and a binary search differ, then
  // reload so the viewer starts with an empty chunk cache. Old behaviour: 7 loads; binary search: 3 (pages 4, 2, 1).
  const manPath = path.join(dir, 'data', 'manifest.js');
  const manText = fs.readFileSync(manPath, 'utf8');
  const prefix = 'window.SOLO_ARCHIVE.manifest = ';
  const at = manText.indexOf(prefix) + prefix.length;
  const man = JSON.parse(manText.slice(at, manText.lastIndexOf(';')));
  const gen = man.guilds[0].channels.find((c) => c.id === ID.chGeneral);
  let nextId = BigInt(sample.generalIds[sample.generalIds.length - 1]);
  for (let n = 4; n <= 8; n++) {
    const msgs = Array.from({ length: 500 }, (_, k) => ({ id: String((nextId += 4194304n)), ts: new Date(Date.UTC(2026, 9, 20, 0, n * 600 + k)).toISOString(), a: ID.budi, ty: 0, c: `Extra message ${n}.${k}` }));
    fs.writeFileSync(path.join(dir, 'data', 'c', ID.chGeneral, `${n}.js`), `window.SOLO_ARCHIVE.page(${JSON.stringify(ID.chGeneral)}, ${n}, ${JSON.stringify(msgs)});\n`);
  }
  gen.pages = 8;
  gen.count = 1234 + 2500;
  fs.writeFileSync(manPath, `${manText.slice(0, at)}${JSON.stringify(man)};\n`);
  await go(`#/c/${ID.chGeneral}/3`);
  await page.reload();
  await waitReady(ID.chGeneral, 3);
  eq(await text('.ch-head .pg-label'), 'Page 3 of 8', 'channel now has 8 pages');
  const loads = () => requests.filter((r) => r.url.includes(`/data/c/${ID.chGeneral}/`) && r.initiator !== 'playwright').length;
  const before = loads();
  const sel = `#m-${sample.generalIds[1150]}`;
  await scrollToEl(sel);
  await page.click(`${sel} .reply-jump`);
  await page.waitForFunction(() => {
    const t = document.querySelector('.toast');
    return t && !t.hidden && t.textContent.includes('missing from the archive');
  });
  await sleep(300);
  const extra = loads() - before;
  ok(extra <= 3, `chunk loads for the lookup: ${extra} (a full scan would be 7)`);
  eq(await ev(() => location.hash), `#/c/${ID.chGeneral}/3`, 'stays on the page');
  // Put the sample back (3 pages) so the later steps and screenshots see the documented archive.
  fs.writeFileSync(manPath, manText);
  for (let n = 4; n <= 8; n++) fs.rmSync(path.join(dir, 'data', 'c', ID.chGeneral, `${n}.js`));
  await page.reload();
  await waitReady(ID.chGeneral, 3);
  eq(await text('.ch-head .pg-label'), 'Page 3 of 3', 'sample restored');
  return `${extra} chunk loads for an 8-page channel`;
});

// ------------------------------------------------------------------------------------------------ search
await step('search: unique token in a thread (page 1 of 2) found, highlighted, click jumps + highlights', async () => {
  await page.fill('#q', SEARCH_TOKEN);
  await page.press('#q', 'Enter');
  await waitSearch(page, SEARCH_TOKEN);
  eq(await ev(() => location.hash), `#/s/${SEARCH_TOKEN}`, 'search hash');
  ok(/Done: (\d+) \/ \1 chunks/.test(await text('.sr-status-text')), `progress ${await text('.sr-status-text')}`);
  eq(await count('.sr-item'), 1, 'one result');
  eq(await texts('.sr-item mark'), [SEARCH_TOKEN], 'highlight in snippet');
  ok((await text('.sr-group-title')).includes('Long thread'), 'grouped by channel');
  await page.click('.sr-item');
  await waitReady(ID.thLong, 1);
  eq(await ev(() => location.hash), `#/c/${ID.thLong}/1/${sample.tokenMessageId}`, 'result hash');
  eq(await text('.ch-head .pg-label'), 'Page 1 of 2', 'opened page 1');
  await page.waitForSelector(`#m-${sample.tokenMessageId}.msg--target`);
  eq(await texts(`#m-${sample.tokenMessageId} mark.hit`), [SEARCH_TOKEN], 'match highlighted in the message');
  const inView = await ev((id) => {
    const r = document.getElementById(`m-${id}`).getBoundingClientRect();
    const m = document.getElementById('main').getBoundingClientRect();
    return r.top >= m.top && r.bottom <= m.bottom;
  }, sample.tokenMessageId);
  ok(inView, 'scrolled to the match');
  await ev(() => history.back());
  await waitSearch(page, SEARCH_TOKEN);
  eq(await count('.sr-item'), 1, 'cached result shown again');
  return 'back returns to the cached results';
});

await step('search: case-insensitive, author / attachment / embed text, capped at 500, cancel works', async () => {
  await go('#/s/zebra-quokka');
  await waitSearch(page, 'zebra-quokka');
  eq(await count('.sr-item'), 1, 'case-insensitive');
  await go(`#/s/${encodeURIComponent('report.pdf')}`);
  await waitSearch(page, 'report.pdf');
  eq(await count('.sr-item'), 1, 'attachment name');
  await go(`#/s/${encodeURIComponent('Forwarded embed')}`);
  await waitSearch(page, 'Forwarded embed');
  eq(await count('.sr-item'), 1, 'forward embed text');
  await go(`#/s/${encodeURIComponent('Deleted User')}`);
  await waitSearch(page, 'Deleted User');
  eq(await count('.sr-item'), 1, 'author name');
  await go(`#/s/${encodeURIComponent('Message number')}`);
  await waitSearch(page, 'Message number');
  eq(await count('.sr-item'), 500, 'capped at 500');
  ok((await text('.sr-status-text')).includes('showing the first 500'), 'cap explained');
  // Cancel: click "Cancel" right after the search starts (our hashchange listener runs after the viewer's).
  await ev(
    () =>
      new Promise((resolve) => {
        addEventListener('hashchange', () => {
          document.querySelector('.sr-cancel').click();
          resolve();
        }, { once: true });
        location.hash = '#/s/no-matching-message';
      }),
  );
  await waitSearch(page, 'no-matching-message', 'cancelled');
  ok((await text('.sr-status-text')).startsWith('Cancelled'), 'cancel status');
  return 'ok';
});

// ------------------------------------------------------------------------------------------------ missing chunk, other views
await step('missing chunk file shows a clear message (no hang)', async () => {
  const post = forumPostId(3);
  fs.rmSync(path.join(dir, 'data', 'c', post, '1.js'));
  phase = 'missing-chunk';
  await go(`#/c/${post}`);
  await page.waitForSelector('.msgs[data-state="error"] .chunk-error', { timeout: 10000 });
  ok((await text('.chunk-error')).includes('could not be found'), 'message');
  phase = 'main';
  return await text('.chunk-error h2');
});

await step('DMs, xss-named thread / channels / guild render their names as text', async () => {
  await go(`#/c/${ID.dmXss}/1`);
  await waitReady(ID.dmXss, 1);
  eq(await text('.ch-title-text'), XSS_USER_NAME, 'dm title');
  eq(await texts('.msgs .md'), [`Hello from ${XSS_USER_NAME}`, XSS.script, 'Who is this?'], 'dm messages');
  await go(`#/c/${ID.thXss}/1`);
  await waitReady(ID.thXss, 1);
  eq(await text('.ch-title-text'), XSS.img, 'thread title');
  await go(`#/c/${ID.chOldXss}/1`);
  await waitReady(ID.chOldXss, 1);
  ok((await text('.crumbs')).includes(`Former Server ${XSS.svg}`), 'guild name in crumbs');
  await go(`#/c/${ID.chXss}/1`);
  await waitReady(ID.chXss, 1);
  ok((await text('.ch-topic')).includes(`${XSS.img} unsafe topic`), 'topic');
  await go(`#/c/${ID.gdm}/1`);
  await waitReady(ID.gdm, 1);
  eq(await count('.msgs .msg--sys'), 3, 'group DM system lines');
  return 'ok';
});

await step('XSS: payloads visible as text, nothing executed, no unsafe nodes or attributes', async () => {
  await go(`#/c/${ID.chVariants}/1`);
  await waitReady(ID.chVariants, 1);
  eq(await text(`${msg('xssScript')} .md`), XSS.script, 'script payload as text');
  eq(await text(`${msg('xssImg')} .md`), XSS.img, 'img payload as text');
  eq(await text(`${msg('xssSvg')} .md`), XSS.svg, 'svg payload as text');
  eq(await text(`${msg('xssJs')} .md`), XSS.js, 'javascript: payload as text');
  eq(await text(`${msg('xssScript')} .msg-author`), XSS.script, 'user name as text');
  eq(await text(`${msg('embedXss')} .embed-title`), XSS.script, 'embed title as text');
  eq(await count(`${msg('embedXss')} .embed-title a, ${msg('embedXss')} .embed-author a`), 0, 'javascript: embed urls are not links');
  // The description is markdown: "window.__xss ... window.__" legitimately becomes underline (as on Discord), so check
  // the payload fragments as text and that the markdown made no element other than <u>.
  const desc = await text(`${msg('embedXss')} .embed-desc`);
  ok(desc.includes('<img src=x onerror="window.') && desc.includes('"><svg onload=window.') && desc.includes('[click](javascript:window.'), `embed description as text: ${desc}`);
  eq(await ev((s) => Array.from(document.querySelectorAll(`${s} .embed-desc *`), (n) => n.tagName), msg('embedXss')), ['U'], 'only markdown underline inside');
  eq(await text(`${msg('embedXss')} .embed-field-name`), XSS.script, 'embed field as text');
  ok((await text('#sidebar')).includes(XSS.script) && (await text('#sidebar')).includes(XSS.svg) && (await text('#sidebar')).includes(XSS_USER_NAME), 'names in the sidebar as text');
  const audit = await ev(() => {
    const bad = [];
    for (const n of document.querySelectorAll('*')) {
      for (const a of n.attributes) if (/^on/i.test(a.name)) bad.push(`${n.tagName}[${a.name}]`);
    }
    const scripts = Array.from(document.scripts, (s) => s.getAttribute('src'));
    const imgs = Array.from(document.querySelectorAll('img'), (i) => i.getAttribute('src'));
    const hrefs = Array.from(document.querySelectorAll('a[href]'), (a) => a.getAttribute('href'));
    const media = Array.from(document.querySelectorAll('video, audio, source'), (v) => v.getAttribute('src'));
    return {
      bad,
      scripts,
      imgs,
      hrefs,
      media,
      foreignSvg: document.querySelectorAll('svg:not(.icon)').length,
      dangerous: document.querySelectorAll('iframe, object, embed, frame, base, form[action], meta[http-equiv="refresh"], link:not([rel="stylesheet"])').length,
      styleAttrs: Array.from(document.querySelectorAll('[style]'), (n) => n.getAttribute('style')),
    };
  });
  eq(audit.bad, [], 'inline event handler attributes');
  eq(audit.scripts, ['data/manifest.js', 'data/users.js', 'assets/viewer.js'], 'script elements (chunks are removed after loading)');
  ok(audit.imgs.length > 10 && audit.imgs.every((s) => /^media\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{1,8}$/.test(s)), `img srcs ${audit.imgs.filter((s) => !/^media\//.test(s))}`);
  ok(audit.media.every((s) => /^media\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{1,8}$/.test(s)), 'media srcs');
  const badHref = audit.hrefs.filter((h) => !(/^#\/(c\/\d+(\/\d+(\/\d+)?)?|s\/.*)?$/.test(h) || /^media\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{1,8}$/.test(h) || /^https?:\/\//.test(h)));
  eq(badHref, [], 'hrefs other than #/ routes, media files and http(s)');
  eq(audit.foreignSvg, 0, 'svg elements other than the viewer icons');
  eq(audit.dangerous, 0, 'iframe/object/embed/base/form/refresh/link elements');
  eq(await count('a a'), 0, 'nested links');
  eq(await ev(() => document.documentElement.getAttribute('translate')), 'no', 'page translation off');
  ok(audit.styleAttrs.every((s) => /^border-left-color: rgb\(\d+, \d+, \d+\);$/.test(s)), `style attributes ${audit.styleAttrs}`);
  eq(await evMain(() => typeof window.__xss), 'undefined', 'window.__xss');
  eq(dialogs, [], 'dialogs');
  return `${audit.imgs.length} images, ${audit.hrefs.length} links audited`;
});

await step('keyboard: "/" focuses search, focus ring visible, controls are real buttons', async () => {
  await page.click('.ch-title');
  await page.keyboard.press('/');
  eq(await ev(() => document.activeElement && document.activeElement.id), 'q', 'slash focuses search');
  await page.keyboard.press('Shift+Tab');
  const ring = await ev(() => {
    const a = document.activeElement;
    return [a.tagName, getComputedStyle(a).outlineStyle];
  });
  ok(ring[1] !== 'none', `focus ring ${ring}`);
  const nonButtons = await ev(() => Array.from(document.querySelectorAll('.sb-guild-head, .sb-cat-head, .sb-thr-toggle, .pg-btn, .theme-btn, .reply-jump, .spoiler-cover, .menu-btn, .sr-cancel')).filter((n) => n.tagName !== 'BUTTON').length);
  eq(nonButtons, 0, 'controls are <button>');
  return ring.join(' ');
});

// ------------------------------------------------------------------------------------------------ theme + screenshots
fs.mkdirSync(SCREENS, { recursive: true });
await step('dark-mode toggle works and is remembered (localStorage)', async () => {
  const bg = () => ev(() => getComputedStyle(document.body).backgroundColor);
  eq(await bg(), 'rgb(255, 255, 255)', 'light by default (prefers light)');
  await page.click('.theme-btn');
  eq(await ev(() => document.documentElement.getAttribute('data-theme')), 'dark', 'data-theme');
  eq(await bg(), 'rgb(49, 51, 56)', 'dark background');
  await page.reload();
  await waitReady(ID.chVariants, 1);
  eq(await bg(), 'rgb(49, 51, 56)', 'dark after reload');
  await page.click('.theme-btn');
  eq(await bg(), 'rgb(255, 255, 255)', 'light again');
  return 'ok';
});

await step('desktop screenshot', async () => {
  await scrollToEl(msg('embeds'));
  await sleep(400);
  const file = path.join(SCREENS, 'viewer-desktop.png');
  await page.screenshot({ path: file });
  return file;
});

// ------------------------------------------------------------------------------------------------ phone
phase = 'phone';
const phone = await newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'dark', ...LOCALE });
const pev = (fn, arg) => phone.page.evaluate(fn, arg);
await step('phone (390 px): sidebar is a drawer, no horizontal scroll anywhere, dark via prefers-color-scheme', async () => {
  await phone.page.goto(`${fileUrl}#/c/${ID.chVariants}/1`);
  await waitPage(phone.page, ID.chVariants, 1);
  eq(await pev(() => getComputedStyle(document.body).backgroundColor), 'rgb(49, 51, 56)', 'dark from the OS preference');
  const closed = await pev(() => {
    const r = document.getElementById('sidebar').getBoundingClientRect();
    return { right: r.right, vis: getComputedStyle(document.getElementById('sidebar')).visibility, menu: getComputedStyle(document.querySelector('.menu-btn')).display };
  });
  ok(closed.right <= 0 && closed.vis === 'hidden' && closed.menu !== 'none', `drawer closed ${JSON.stringify(closed)}`);
  const overflow = async (label) => {
    const o = await pev(() => ({ doc: document.documentElement.scrollWidth, win: innerWidth, main: document.getElementById('main').scrollWidth, mainc: document.getElementById('main').clientWidth }));
    ok(o.doc <= o.win && o.main <= o.mainc + 1, `${label}: horizontal overflow ${JSON.stringify(o)}`);
  };
  await overflow('variants top');
  for (const k of ['links', 'embeds', 'images', 'files', 'long', 'code', 'poll']) {
    await phone.page.evaluate((s) => {
      const n = document.querySelector(s);
      const m = document.getElementById('main');
      m.scrollTop += n.getBoundingClientRect().top - 120;
    }, `#m-${V[k]}`);
    await overflow(k);
  }
  const wide = await pev(() => Array.from(document.querySelectorAll('.msg *')).filter((n) => n.getBoundingClientRect().right > innerWidth + 1 && !n.closest('pre')).slice(0, 3).map((n) => n.tagName + '.' + n.className));
  eq(wide, [], 'elements wider than the screen (outside scrollable code blocks)');
  await phone.page.click('.menu-btn');
  await phone.page.waitForFunction(() => document.getElementById('app').classList.contains('drawer-open'));
  await sleep(350);
  const open = await pev(() => {
    const r = document.getElementById('sidebar').getBoundingClientRect();
    return { left: r.left, right: r.right, vis: getComputedStyle(document.getElementById('sidebar')).visibility, backdrop: getComputedStyle(document.querySelector('.backdrop')).display };
  });
  ok(open.left >= 0 && open.right <= 390 && open.vis === 'visible' && open.backdrop === 'block', `drawer open ${JSON.stringify(open)}`);
  await overflow('drawer open');
  await phone.page.click(`.sb-dm[data-ch="${ID.dmBudi}"]`);
  await waitPage(phone.page, ID.dmBudi, 1);
  ok(!(await pev(() => document.getElementById('app').classList.contains('drawer-open'))), 'drawer closes after picking a chat');
  await overflow('dm');
  await phone.page.click('.menu-btn');
  await phone.page.waitForFunction(() => document.getElementById('app').classList.contains('drawer-open'));
  await phone.page.keyboard.press('Escape');
  ok(!(await pev(() => document.getElementById('app').classList.contains('drawer-open'))), 'Escape closes the drawer');
  await phone.page.evaluate(() => {
    location.hash = '#/s/Job%20opening';
  });
  await waitSearch(phone.page, 'Job opening');
  ok((await pev(() => document.querySelector('.sr-status-text').textContent)).includes('1 chunk failed to load'), 'search reports the deleted chunk');
  await overflow('search');
  await phone.page.evaluate(() => {
    location.hash = '#/';
  });
  await phone.page.waitForSelector('.home h1');
  await overflow('home');
  return 'ok';
});

await step('phone screenshot', async () => {
  await phone.page.evaluate((h) => {
    location.hash = h;
  }, `#/c/${ID.chVariants}/1`);
  await waitPage(phone.page, ID.chVariants, 1);
  await phone.page.evaluate((s) => {
    const n = document.querySelector(s);
    const m = document.getElementById('main');
    m.scrollTop += n.getBoundingClientRect().top - 140;
  }, `#m-${V.reactions}`);
  await pev(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
  await sleep(400);
  const file = path.join(SCREENS, 'viewer-phone.png');
  await phone.page.screenshot({ path: file });
  return file;
});
phase = 'main';

// ------------------------------------------------------------------------------------------------ hostile markdown
await step('hostile markdown: 32 pathological messages of up to 20,000 chars render in under a second', async () => {
  const N = 20000;
  const cases = [
    '*'.repeat(N), '*a'.repeat(N / 2), '**a'.repeat(N / 3), `${'_a_'.repeat(N / 3)}_`, '__a'.repeat(N / 3), '~~a'.repeat(N / 3),
    '||a'.repeat(N / 3), '`'.repeat(N), '`a'.repeat(N / 2), '['.repeat(N), '[a]('.repeat(N / 4),
    `${'[x]('.repeat(2000)}https://e.com${')'.repeat(2000)}`, '<@'.repeat(N / 2), '<t:'.repeat(N / 3), 'https://a.b/'.repeat(N / 12),
    `https://${'a'.repeat(N)}`, `${'\\'.repeat(N - 2)}**`, `${'\\'.repeat(30)}**`.repeat(600), '**_~~||`[<@'.repeat(N / 12),
    `${'**'.repeat(5000)}x${'**'.repeat(5000)}`, `${'||'.repeat(5000)}x${'||'.repeat(5000)}`, '> '.repeat(N / 2), '>>> '.repeat(N / 4),
    '- a\n  - b\n    - c\n      - d\n'.repeat(N / 40), '# '.repeat(N / 2), '```'.repeat(N / 3), '```js\n'.repeat(N / 6), '\n'.repeat(N),
    '<:a:1>'.repeat(N / 6), '@everyone'.repeat(N / 9), '\\<:a:1>'.repeat(N / 7), `${XSS.script}\n`.repeat(N / 40),
  ];
  const msgs = cases.map((c, i) => ({ id: String(1700000000000000000n + BigInt(i)), ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), a: ID.budi, ty: 0, c: c.slice(0, N) }));
  // Plus 30 videos: only the first 24 media of a page get a real player, the rest a play button.
  for (let k = 0; k < 3; k++) {
    msgs.push({ id: String(1700000000000000100n + BigInt(k)), ts: new Date(Date.UTC(2026, 0, 2, 0, k)).toISOString(), a: ID.siti, ty: 0,
      at: Array.from({ length: 10 }, (_, j) => ({ n: `klip-${k}-${j}.webm`, ct: 'video/webm', sz: 1837, p: sample.media.webm, w: 32, h: 24 })) });
  }
  fs.writeFileSync(path.join(dir, 'data', 'c', ID.chOldTalk, '1.js'), `window.SOLO_ARCHIVE.page(${JSON.stringify(ID.chOldTalk)}, 1, ${JSON.stringify(msgs)});\n`);
  await go(`#/c/${ID.chOldTalk}/1`);
  await waitReady(ID.chOldTalk, 1);
  eq(await count('.msgs .msg'), msgs.length, 'all rendered');
  const ms = Number(await ev(() => document.querySelector('.msgs').getAttribute('data-render-ms')));
  ok(ms < 1000, `render took ${ms} ms`);
  const t0 = Date.now();
  await ev(() => void document.getElementById('main').scrollHeight);
  ok(Date.now() - t0 < 2000, 'layout');
  eq([await count('.msgs video'), await count('.msgs .media-placeholder')], [24, 6], 'players + play buttons');
  await scrollToEl('.media-placeholder');
  await page.click('.media-placeholder');
  await page.waitForFunction(() => document.querySelectorAll('.msgs video').length === 25 && document.querySelectorAll('.msgs .media-placeholder').length === 5);
  eq(await evMain(() => typeof window.__xss), 'undefined', 'window.__xss');
  return `${msgs.length} messages, ${ms} ms`;
});

// ------------------------------------------------------------------------------------------------ network + console
// The browser's native <video controls>/<audio controls> draw their own icons from data:image/svg+xml URLs inside the
// user-agent shadow DOM (CDP reports them as initiator "parser" or "other" depending on timing). They are not network
// and not ours: every src the viewer sets is a media/ path (DOM audit above) and CSP img-src 'self' blocks and logs
// any page-made data: image (console check below). So: http/https/ws/blob/ftp = always a failure; data: is accepted
// only as an SVG image that contains none of the archive's strings.
const ARCHIVE_MARKERS = ['__xss', 'SOLO_ARCHIVE', 'Discord', 'Smelter', 'Budi', SEARCH_TOKEN, 'media/'];
function browserIcon(url) {
  const m = /^data:image\/svg\+xml(;base64)?,(.*)$/s.exec(url);
  if (!m) return false;
  let body = m[2];
  try {
    body = m[1] ? Buffer.from(body, 'base64').toString('utf8') : decodeURIComponent(body);
  } catch {
    return false;
  }
  return /<svg[\s>]/.test(body) && !/<script|<foreignObject|\bon[a-z]+=/i.test(body) && !ARCHIVE_MARKERS.some((s) => body.includes(s));
}
await step('zero network: every request is file:// (the only data: URLs are the browser\'s own media-control icons)', async () => {
  const nonFile = requests.filter((r) => !r.url.startsWith('file://'));
  ok(!nonFile.some((r) => /^(https?|wss?|ftp|blob):/i.test(r.url)), `network request: ${nonFile.filter((r) => /^(https?|wss?|ftp|blob):/i.test(r.url)).map((r) => r.url)}`);
  const icons = nonFile.filter((r) => browserIcon(r.url));
  const rest = nonFile.filter((r) => !icons.includes(r));
  eq(rest.map((r) => `${r.initiator}: ${r.url.slice(0, 80)}`), [], 'non-file requests');
  const files = requests.filter((r) => r.url.startsWith('file://') && r.initiator !== 'playwright');
  ok(files.length > 30, 'file requests recorded');
  const outside = files.filter((r) => !r.url.startsWith(archiveUrl));
  eq(outside.map((r) => r.url), [], 'file:// requests outside the archive folder');
  return `${files.length} file:// requests (all inside the archive), ${icons.length} browser media-control icons (data:), 0 network`;
});

await step('zero console errors (only the deliberate missing-chunk 404)', async () => {
  const errors = consoleMsgs.filter((m) => m.level === 'error' || m.level === 'assert' || m.kind === 'exception');
  // CDP log events arrive asynchronously, so the deliberate 404 is recognised by its URL, not by the phase tag.
  const expected = errors.filter((m) => m.kind === 'log' && m.url.endsWith(`/data/c/${forumPostId(3)}/1.js`) && /ERR_FILE_NOT_FOUND/.test(m.text));
  const unexpected = errors.filter((m) => !expected.includes(m));
  eq(unexpected.map((m) => `${m.kind} ${m.level}: ${m.text.slice(0, 160)} ${m.url}`), [], 'unexpected console errors');
  // 1 from opening the post + 1 from the phone search, which scans every chunk (and reports the gap).
  ok(expected.length >= 1, `expected the deliberate missing-chunk error, got ${expected.length}`);
  const warnings = consoleMsgs.filter((m) => m.level === 'warning');
  for (const w of warnings) console.log(`  (warning, informational) ${w.kind}: ${w.text.slice(0, 160)}`);
  return `${consoleMsgs.length} console/log entries, ${warnings.length} warnings`;
});

await step('half-extracted archive (no data/ folder) explains itself instead of a blank page', async () => {
  const bare = path.join(tmpRoot, 'bare');
  fs.mkdirSync(path.join(bare, 'assets'), { recursive: true });
  fs.copyFileSync(path.join(dir, 'index.html'), path.join(bare, 'index.html'));
  for (const f of ['viewer.js', 'viewer.css']) fs.copyFileSync(path.join(dir, 'assets', f), path.join(bare, 'assets', f));
  const p = await context.newPage();
  await p.goto(pathToFileURL(path.join(bare, 'index.html')).href);
  await p.waitForFunction(() => document.getElementById('boot-fallback') && document.getElementById('boot-fallback').classList.contains('boot-now'));
  const msgText = await p.evaluate(() => document.getElementById('boot-msg').textContent);
  ok(msgText.includes('Archive data is missing'), msgText);
  eq(await p.evaluate(() => getComputedStyle(document.getElementById('boot-fallback')).visibility), 'visible', 'message visible');
  await p.close();
  return msgText.slice(0, 60);
});

await step('CSP + Trusted Types are enforced (probe runs last; its violations are expected)', async () => {
  const csp = await ev(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]').content);
  for (const d of ["default-src 'none'", "script-src 'self'", "connect-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "require-trusted-types-for 'script'"]) {
    ok(csp.includes(d), `CSP lacks ${d}`);
  }
  ok(!/unsafe-inline|unsafe-eval|https?:|data:|blob:|\*/.test(csp), 'CSP allows something unsafe');
  // Code evaluated by DevTools (page.evaluate) is exempt from CSP eval checks, so the probe runs in a normal page task
  // scheduled with setTimeout.
  const probe = await evMain(
    () =>
      new Promise((resolve) => {
        setTimeout(() => {
          const r = {};
          try {
            document.createElement('div').innerHTML = '<b>x</b>';
            r.innerHTML = 'assigned';
          } catch (e) {
            r.innerHTML = e.name;
          }
          try {
            // biome-ignore lint/security/noGlobalEval: deliberate probe that the CSP blocks eval
            window.eval('1');
            r.eval = 'ran';
          } catch (e) {
            r.eval = e.name;
          }
          try {
            new Function('return 1')();
            r.fn = 'ran';
          } catch (e) {
            r.fn = e.name;
          }
          try {
            document.createElement('script').src = 'data/c/1/1.js';
            r.scriptSrc = 'assigned';
          } catch (e) {
            r.scriptSrc = e.name;
          }
          const img = new Image();
          img.addEventListener('load', () => resolve({ ...r, remoteImg: 'loaded' }));
          img.addEventListener('error', () => resolve({ ...r, remoteImg: 'blocked' }));
          img.src = 'https://example.invalid/pixel.png';
        }, 0);
      }),
  );
  eq(probe, { innerHTML: 'TypeError', eval: 'EvalError', fn: 'EvalError', scriptSrc: 'TypeError', remoteImg: 'blocked' }, 'probe');
  return JSON.stringify(probe);
});

// ------------------------------------------------------------------------------------------------ done
await phone.context.close();
await context.close();
await browser.close();
if (process.env.VIEWER_E2E_KEEP) console.log(`archive kept at ${dir}`);
else fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
