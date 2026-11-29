// Vendored verbatim from discord-servers @ 6fb48947: src/utils/browser-launch-args.js (see UPSTREAM.md).
// Chromium launch-arg policy shared by DiscordBrowser + SlackBrowser.
//
// `--start-maximized` is purely cosmetic (window sizing) and applies to every
// browser. The four flags below defeat Chrome's background/occlusion throttling
// so a hidden or occluded tab keeps firing timers and painting at full rate.
// That is ONLY needed by a browser that must process events while backgrounded:
//   • the realtime "-session" context (hosts the platform gateway WebSocket +
//     heartbeat timers — throttling it risks gateway disconnects / dropped msgs)
//   • live-view screencast windows (occlusion throttling tanks their frame rate)
// Every other browser (SFM, download, send-DM, join-server, fetchers, login
// probes) does transient request/response work; letting Chrome throttle it when
// backgrounded is free CPU. So the flags are OPT-IN via `keepAliveInBackground`
// (default off) rather than applied to every launch.
export const BASE_LAUNCH_ARGS = ["--start-maximized"];

export const BACKGROUND_KEEPALIVE_ARGS = [
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  "--disable-features=CalculateNativeWinOcclusion",
];

// Patchright inherits Playwright's broad deterministic-test launch policy. That
// policy is useful for automation suites, but it also makes a headed, manually
// controlled Join window behave differently from an ordinary Chrome window.
//
// Keep Patchright's three transport requirements (`--user-data-dir`,
// `--remote-debugging-pipe`, and the initial `about:blank`) plus the two startup
// flags also used by our stock-Chrome runtime. Ignore the remaining test-only
// defaults for explicitly opted-in, stock-like manual contexts.
// `--disable-blink-features=AutomationControlled` remains while CDP is present:
// a real headful probe showed that removing it makes navigator.webdriver true.
//
// Patchright is pinned in package.json. The combined `--disable-features` value
// intentionally mirrors that pinned version because ignoreDefaultArgs matches
// complete arguments, not prefixes.
const PATCHRIGHT_DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "BoundaryEventDispatchTracksNodeRemoval",
  "DestroyProfileOnBrowserClose",
  "DialMediaRouteProvider",
  "GlobalMediaControls",
  "HttpsUpgrades",
  "LensOverlay",
  "MediaRouter",
  "PaintHolding",
  "ThirdPartyStoragePartitioning",
  "Translate",
  "AutoDeElevate",
  "RenderDocument",
  "OptimizationHints",
  "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
].join(",");

export const STOCK_LIKE_IGNORED_DEFAULT_ARGS = [
  "--disable-field-trial-config",
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-breakpad",
  "--disable-dev-shm-usage",
  "--disable-edgeupdater",
  `--disable-features=${PATCHRIGHT_DISABLED_FEATURES}`,
  "--enable-features=CDPScreenshotNewSurface",
  "--disable-hang-monitor",
  "--disable-prompt-on-repost",
  "--disable-renderer-backgrounding",
  "--force-color-profile=srgb",
  "--password-store=basic",
  "--use-mock-keychain",
  "--no-service-autorun",
  "--export-tagged-pdf",
  "--disable-search-engine-choice-screen",
  "--edge-skip-compat-layer-relaunch",
  "--disable-infobars",
  "--disable-sync",
  "--no-sandbox",
];

// Voice/video calls need a working getUserMedia() without a permission prompt.
// `--use-fake-ui-for-media-stream` auto-accepts the mic/cam dialog and
// `--autoplay-policy` lets Discord start remote audio without a user gesture —
// both are safe whether or not real audio is wired. Opt-in via `mediaStream`
// (call window only) to keep this automation tell off scraping / CAPTCHA-join.
export const MEDIA_STREAM_ARGS = ["--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"];

// `--use-fake-device-for-media-stream` feeds a SYNTHETIC audio/video track so a
// call connects with no hardware. Used only in "connect-only" mode (no audio
// bridge). When the PulseAudio bridge is active the call window instead uses
// real virtual devices (PULSE_SINK/PULSE_SOURCE env), so this flag is dropped —
// otherwise Chrome would ignore the virtual mic and transmit the synthetic tone.
export const FAKE_AUDIO_DEVICE_ARG = "--use-fake-device-for-media-stream";

// Resolve the Chromium `args` array for a launch. `keepAliveInBackground` adds
// the anti-throttling flags (realtime gateway + screencast views + live calls);
// `mediaStream` adds the auto-accept/autoplay flags; `fakeAudioDevice` adds the
// synthetic-device flag (connect-only calls, not the real-audio bridge path).
// `windowSize` pins an explicit window size — needed under Xvfb (Docker), where
// there is NO window manager to honor `--start-maximized`, so the window would
// otherwise open at Chrome's small default and collapse Discord's call controls
// (the "Share Your Screen" button disappears below a threshold width). On a real
// desktop the window manager still applies `--start-maximized` first, so this only
// takes effect where nothing else sizes the window.
export function resolveLaunchArgs(
  keepAliveInBackground = false,
  { mediaStream = false, fakeAudioDevice = false, windowSize = null } = {}
) {
  const args = [...BASE_LAUNCH_ARGS];
  if (windowSize?.width > 0 && windowSize?.height > 0) {
    args.push(`--window-size=${windowSize.width},${windowSize.height}`, "--window-position=0,0");
  }
  if (keepAliveInBackground) args.push(...BACKGROUND_KEEPALIVE_ARGS);
  if (mediaStream) args.push(...MEDIA_STREAM_ARGS);
  if (fakeAudioDevice) args.push(FAKE_AUDIO_DEVICE_ARG);
  return args;
}
