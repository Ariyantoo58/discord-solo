// Adapted from discord-servers @ 6fb48947: src/services/discord/screencast-broker.js
//   startScreencast (:429-771, minus privacy blur / crop / multi-viewer audience; one owner here), stopScreencast
//   (:773-848), validateEvents (:850-868), the CDP input dispatcher dispatchInputUnlocked (:870-1237: modifier
//   bitmask, Windows VK map, printable vs command keys, normalized coordinates, replay pacing, drag nudge) and the
//   per-session input queue of dispatchInput (:1239-1282).
import crypto from "node:crypto";
import log from "../log.js";

const slog = log.child("[screencast]");

const MAX_EVENTS_PER_INPUT = 200;
const MAX_INPUT_DURATION_MS = 30_000;
const INPUT_MAX_STEP_MS = 100;
const INPUT_MAX_BATCH_REPLAY_MS = 500;
const DND_PRESS_NUDGE_MS = 4;
const MAX_TEXT_LENGTH = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

export function validateEvents(events) {
  if (!Array.isArray(events) || events.length === 0) throw new Error("events_required");
  if (events.length > MAX_EVENTS_PER_INPUT) throw new Error(`too_many_events:max=${MAX_EVENTS_PER_INPUT}`);
  const t0 = Number(events[0]?.t ?? 0);
  const tN = Number(events[events.length - 1]?.t ?? 0);
  if (tN - t0 > MAX_INPUT_DURATION_MS) throw new Error(`gesture_too_long:max_ms=${MAX_INPUT_DURATION_MS}`);
  for (const ev of events) {
    if (!ev || typeof ev.type !== "string") throw new Error("invalid_event");
    if (!["down", "up", "move", "key", "keyup", "text", "wheel"].includes(ev.type)) {
      throw new Error(`unsupported_event_type:${ev.type}`);
    }
    for (const axis of ["x", "y"]) {
      if (ev[axis] !== undefined && (!Number.isFinite(Number(ev[axis])) || Number(ev[axis]) < -0.05 || Number(ev[axis]) > 1.05)) {
        throw new Error("coordinate_out_of_range");
      }
    }
    if (ev.type === "text" && String(ev.text ?? "").length > MAX_TEXT_LENGTH) throw new Error("text_too_long");
    if ((ev.type === "key" || ev.type === "keyup") && (typeof ev.key !== "string" || ev.key.length > 32)) {
      throw new Error("invalid_key");
    }
  }
}

const MOD_ALT = 1;
const MOD_CTRL = 2;
const MOD_META = 4;
const MOD_SHIFT = 8;
const MODIFIER_KEYS = {
  Alt: MOD_ALT,
  AltLeft: MOD_ALT,
  AltRight: MOD_ALT,
  Control: MOD_CTRL,
  ControlLeft: MOD_CTRL,
  ControlRight: MOD_CTRL,
  Meta: MOD_META,
  MetaLeft: MOD_META,
  MetaRight: MOD_META,
  OS: MOD_META,
  Shift: MOD_SHIFT,
  ShiftLeft: MOD_SHIFT,
  ShiftRight: MOD_SHIFT,
};

function modifiersFromEvent(ev) {
  if (typeof ev.modifiers === "number") return ev.modifiers & 15;
  if (Array.isArray(ev.modifiers)) {
    let m = 0;
    for (const name of ev.modifiers) {
      const n = String(name).toLowerCase();
      if (n === "alt") m |= MOD_ALT;
      else if (n === "ctrl" || n === "control") m |= MOD_CTRL;
      else if (n === "meta" || n === "cmd" || n === "command") m |= MOD_META;
      else if (n === "shift") m |= MOD_SHIFT;
    }
    return m;
  }
  return null;
}

const modifierBitForKey = (ev) => MODIFIER_KEYS[ev.code] || MODIFIER_KEYS[ev.key] || 0;

const VK_MAP = {
  Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, Shift: 16, ShiftLeft: 16, ShiftRight: 16, Control: 17,
  ControlLeft: 17, ControlRight: 17, Alt: 18, AltLeft: 18, AltRight: 18, Pause: 19, CapsLock: 20, Escape: 27,
  Space: 32, " ": 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39,
  ArrowDown: 40, Insert: 45, Delete: 46, Meta: 91, MetaLeft: 91, MetaRight: 92, ContextMenu: 93, Numpad0: 96,
  Numpad1: 97, Numpad2: 98, Numpad3: 99, Numpad4: 100, Numpad5: 101, Numpad6: 102, Numpad7: 103, Numpad8: 104,
  Numpad9: 105, NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
  NumLock: 144, ScrollLock: 145, Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191,
  Backquote: 192, BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
};
const NON_PRINTABLE = new Set([
  "Backspace", "Tab", "Shift", "Control", "Alt", "Pause", "CapsLock", "Escape", "PageUp", "PageDown", "End", "Home",
  "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Insert", "Delete", "Meta", "ContextMenu", "F1", "F2", "F3", "F4",
  "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12", "NumLock", "ScrollLock",
]);

function resolveVirtualKeyCode(ev) {
  if (typeof ev.windowsVirtualKeyCode === "number") return ev.windowsVirtualKeyCode;
  const fromCode = VK_MAP[ev.code];
  if (fromCode) return fromCode;
  const fromKey = VK_MAP[ev.key];
  if (fromKey) return fromKey;
  // Letters and digits only: for other printable characters the upper-cased char code collides with special keys
  // ("." = 46 = Delete, "-" = 45 = Insert, "'" = 39 = ArrowRight, ...) and the character would be eaten. Without a
  // known code they go as text with no virtual key.
  if (typeof ev.key === "string" && /^[A-Za-z0-9]$/.test(ev.key)) return ev.key.toUpperCase().charCodeAt(0);
  return 0;
}

function isPrintableKey(ev) {
  if (NON_PRINTABLE.has(ev.key) || NON_PRINTABLE.has(ev.code)) return false;
  return typeof ev.key === "string" && ev.key.length === 1;
}

function mouseTypeFor(kind) {
  if (kind === "down") return "mousePressed";
  if (kind === "up") return "mouseReleased";
  if (kind === "move") return "mouseMoved";
  return null;
}

/**
 * Start a CDP screencast of `page`; every JPEG frame goes to onFrame(buffer). Returns a session with
 * dispatch(events) (normalized 0..1 coordinates of the frame) and stop().
 */
export async function startScreencast({ context, page, onFrame, quality = 55, maxWidth = 1280, maxHeight = 800, minFrameIntervalMs = 60 }) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Page.enable");
  const session = {
    id: crypto.randomUUID(),
    page,
    cdp,
    deviceWidth: null,
    deviceHeight: null,
    stopped: false,
    lastSentAt: 0,
    lastFrame: null,
    inputQueue: Promise.resolve(),
    fallbackTimer: null,
    lastCdpFrameAt: 0,
  };
  try {
    const metrics = await cdp.send("Page.getLayoutMetrics");
    const vp = metrics?.cssVisualViewport || metrics?.layoutViewport;
    if (vp) {
      session.deviceWidth = vp.clientWidth || vp.width || null;
      session.deviceHeight = vp.clientHeight || vp.height || null;
    }
  } catch {
    // seeded by the first frame's metadata instead
  }

  const publish = (buffer) => {
    if (session.stopped) return;
    const now = Date.now();
    if (now - session.lastSentAt < minFrameIntervalMs) return;
    session.lastSentAt = now;
    session.lastFrame = buffer;
    try {
      onFrame(buffer);
    } catch (error) {
      slog.warn("frame consumer failed", { error });
    }
  };

  session.frameHandler = (params) => {
    cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
    const md = params.metadata || {};
    if (typeof md.deviceWidth === "number") session.deviceWidth = md.deviceWidth;
    if (typeof md.deviceHeight === "number") session.deviceHeight = md.deviceHeight;
    session.lastCdpFrameAt = Date.now();
    publish(Buffer.from(params.data, "base64"));
  };
  cdp.on("Page.screencastFrame", session.frameHandler);
  await cdp.send("Page.startScreencast", { format: "jpeg", quality, maxWidth, maxHeight, everyNthFrame: 1 });

  // A static page produces no screencast frames: a slow screenshot heartbeat keeps the viewer filled (upstream
  // fallbackCaptureIntervalMs).
  session.fallbackTimer = setInterval(async () => {
    if (session.stopped || Date.now() - session.lastCdpFrameAt < 1500) return;
    try {
      const shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality, optimizeForSpeed: true });
      if (shot?.data) publish(Buffer.from(shot.data, "base64"));
    } catch {
      // page navigating
    }
  }, 1000);
  session.fallbackTimer.unref?.();

  session.stop = async () => {
    if (session.stopped) return;
    session.stopped = true;
    clearInterval(session.fallbackTimer);
    cdp.off?.("Page.screencastFrame", session.frameHandler);
    await cdp.send("Page.stopScreencast").catch(() => {});
    await cdp.detach().catch(() => {});
  };

  session.replayLastFrame = () => {
    if (session.lastFrame) onFrame(session.lastFrame);
  };

  session.dispatch = (events) => {
    const run = session.inputQueue.catch(() => {}).then(() => dispatchUnlocked(session, events));
    session.inputQueue = run.catch(() => {});
    return run;
  };

  return session;
}

async function dispatchUnlocked(session, events) {
  if (session.stopped) throw new Error("screencast_stopped");
  validateEvents(events);
  if (!session.deviceWidth || !session.deviceHeight) throw new Error("viewport_not_ready");
  const { cdp } = session;
  const toCssX = (x) => Math.round(Number(x) * session.deviceWidth);
  const toCssY = (y) => Math.round(Number(y) * session.deviceHeight);

  let buttonDown = null;
  let stickyModifiers = 0;
  const firstEventT = Number(events[0]?.t);
  let previousEventT = Number.isFinite(firstEventT) ? firstEventT : 0;
  let replayedMs = 0;
  const pending = [];
  const flushPending = () => Promise.all(pending.splice(0, pending.length));
  let justPressed = false;

  for (const ev of events) {
    const rawEventT = Number(ev.t);
    const eventT = Number.isFinite(rawEventT) ? rawEventT : previousEventT;
    const stepDelay = Math.min(Math.max(0, eventT - previousEventT), INPUT_MAX_STEP_MS);
    const replayDelay = Math.min(stepDelay, Math.max(0, INPUT_MAX_BATCH_REPLAY_MS - replayedMs));
    if (replayDelay > 0) {
      await flushPending();
      await sleep(replayDelay);
      replayedMs += replayDelay;
    }
    previousEventT = eventT;

    const modBit = ev.type === "key" || ev.type === "keyup" ? modifierBitForKey(ev) : 0;
    if (modBit) {
      if (ev.type === "key") stickyModifiers |= modBit;
      else stickyModifiers &= ~modBit;
    }
    const explicitMods = modifiersFromEvent(ev);
    const modifiers = explicitMods == null ? stickyModifiers : explicitMods;

    if (ev.type === "key" || ev.type === "keyup") {
      const isDown = ev.type === "key";
      const vk = resolveVirtualKeyCode(ev);
      const printable = isPrintableKey(ev);
      const hasCommandModifier = (modifiers & (MOD_CTRL | MOD_META | MOD_ALT)) !== 0;
      let text;
      if (isDown && !hasCommandModifier) {
        if (typeof ev.text === "string" && ev.text.length <= 4) text = ev.text;
        else if (printable) text = ev.key;
        else if (ev.key === "Enter") text = "\r";
        else if (ev.key === "Tab") text = "\t";
      }
      const wantsChar = text !== undefined;
      pending.push(
        cdp.send("Input.dispatchKeyEvent", {
          type: isDown ? (wantsChar ? "keyDown" : "rawKeyDown") : "keyUp",
          key: ev.key,
          code: typeof ev.code === "string" ? ev.code.slice(0, 32) : ev.key,
          ...(text === undefined ? {} : { text, unmodifiedText: text }),
          ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
          modifiers,
        })
      );
      continue;
    }
    if (ev.type === "text") {
      pending.push(cdp.send("Input.insertText", { text: String(ev.text ?? "") }));
      continue;
    }
    if (ev.type === "wheel") {
      pending.push(
        cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: toCssX(ev.x ?? 0),
          y: toCssY(ev.y ?? 0),
          deltaX: Math.max(-5000, Math.min(5000, Number(ev.deltaX) || 0)),
          deltaY: Math.max(-5000, Math.min(5000, Number(ev.deltaY) || 0)),
          modifiers,
        })
      );
      continue;
    }
    const type = mouseTypeFor(ev.type);
    if (!type) continue;
    const button = ["left", "middle", "right", "none"].includes(ev.button)
      ? ev.button
      : ev.type === "move"
        ? buttonDown || "none"
        : "left";
    const params = { type, x: toCssX(ev.x ?? 0), y: toCssY(ev.y ?? 0), button, modifiers };
    if (type === "mousePressed" || type === "mouseReleased") {
      params.clickCount = Math.min(3, Math.max(1, Number(ev.clickCount) || 1));
    }
    if (justPressed && ev.type === "move") {
      justPressed = false;
      await flushPending();
      if (replayDelay === 0) await sleep(DND_PRESS_NUDGE_MS);
    }
    pending.push(cdp.send("Input.dispatchMouseEvent", params));
    if (ev.type === "down") {
      buttonDown = button;
      justPressed = true;
    }
    if (ev.type === "up") {
      buttonDown = null;
      justPressed = false;
    }
  }
  await flushPending();
  return { ok: true, events: events.length };
}
