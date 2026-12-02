import { api, errorMessage, onUnauthorized } from "./api";
import { BrandMark, Icon, type IconName, LanguagePicker } from "./components/Ui";
import { connectionLabel, STATE_TONE } from "./format";
import { message, t, text, type LocalizedMessage, type UiText, useLanguage } from "./i18n";
import { AccountPage } from "./pages/Account";
import { ClaudeAccountsPage } from "./pages/ClaudeAccounts";
import { ExportPage } from "./pages/Export";
import { FiltersPage } from "./pages/Filters";
import { GuidePage } from "./pages/Guide";
import { LeadsPage } from "./pages/Leads";
import { LivePage } from "./pages/Live";
import { LoginPage } from "./pages/Login";
import { SettingsPage } from "./pages/Settings";
import type { Snapshot, Status } from "./types";
import { socket } from "./ws";
import { useCallback, useEffect, useRef, useState } from "react";

const TABS = [
	{ id: "akun", group: "Discord", label: message("Account", "Akun"), title: message("Discord account", "Akun Discord"), icon: "account", description: message("Manage your Discord connection and check monitoring status.", "Kelola koneksi Discord dan periksa kondisi pantauan.") },
	{ id: "live", group: "Discord", label: message("Live", "Live"), title: message("Live monitoring", "Pantauan live"), icon: "live", description: message("Read recent messages and choose conversations to watch.", "Baca pesan terbaru dan pilih percakapan yang ingin dipantau.") },
	{ id: "export", group: "Discord", label: message("Export", "Export"), title: message("Export conversations", "Export percakapan"), icon: "export", description: message("Save Discord conversations as a ZIP archive you can open offline.", "Simpan percakapan Discord sebagai arsip ZIP yang bisa dibuka offline.") },
	{ id: "leads", group: "AI", label: message("Leads", "Leads"), title: message("Leads", "Leads"), icon: "leads", description: message("Review opportunities from watched channels and DMs.", "Tinjau peluang dari channel dan DM yang dipantau.") },
	{ id: "filter", group: "AI", label: message("AI Filters", "Filter AI"), title: message("AI Filters", "Filter AI"), icon: "filter", description: message("Flag messages that match rules you create.", "Tandai pesan yang sesuai dengan aturan yang kamu buat.") },
	{ id: "akun-claude", group: "AI", label: message("Claude Accounts", "Akun Claude"), title: message("Claude Accounts", "Akun Claude"), icon: "lock", description: message("Connect Claude accounts and check which profiles are available for AI.", "Hubungkan akun Claude dan periksa profil yang dipakai untuk penilaian AI.") },
	{ id: "pengaturan", group: "", label: message("Settings", "Pengaturan"), title: message("Settings", "Pengaturan"), icon: "settings", description: message("Manage AI, Discord monitoring, and your Solo session.", "Atur layanan AI, pantauan Discord, dan sesi pemilik Solo.") },
	{ id: "panduan", group: "", label: message("Guide", "Panduan"), title: message("User guide", "Panduan pengguna"), icon: "guide", description: "" },
] as const satisfies readonly { id: string; group: string; label: UiText; title: UiText; icon: IconName; description: UiText }[];
type TabId = (typeof TABS)[number]["id"];

const routeFromHash = (): { tab: TabId; watch: boolean } => {
	const [id, query] = location.hash.replace(/^#\/?/, "").split("?");
	const tab = id === "claude" ? "akun-claude" : TABS.find((t) => t.id === id)?.id ?? "akun";
	return { tab, watch: tab === "live" && new URLSearchParams(query).get("watch") === "1" };
};

export function App() {
	const language = useLanguage();
	const [authed, setAuthed] = useState<boolean | null>(null);
	const [route, setRoute] = useState(routeFromHash);
	const [menuOpen, setMenuOpen] = useState(false);
	const { tab } = route;
	const [status, setStatus] = useState<Status | null>(null);
	const [statusError, setStatusError] = useState<LocalizedMessage | null>(null);
	const [wsUp, setWsUp] = useState(false);
	const content = useRef<HTMLElement>(null);
	const menuButton = useRef<HTMLButtonElement>(null);
	const activeTab = TABS.find((item) => item.id === tab) ?? TABS[0];

	const refreshStatus = useCallback(async (background = true) => {
		try {
			setStatus(await api<Status>("/status", { background }));
			setStatusError(null);
		} catch (error) {
			setStatusError(errorMessage(error));
		}
	}, []);

	useEffect(() => {
		api("/auth/me", { background: true })
			.then(() => setAuthed(true))
			.catch(() => setAuthed(false));
		const off = onUnauthorized(() => setAuthed(false));
		const onHash = () => {
			setRoute(routeFromHash());
			setMenuOpen(false);
			window.scrollTo(0, 0);
			content.current?.focus({ preventScroll: true });
		};
		window.addEventListener("hashchange", onHash);
		return () => {
			off();
			window.removeEventListener("hashchange", onHash);
		};
	}, []);

	useEffect(() => {
		document.documentElement.lang = language;
		document.title = authed ? `${text(activeTab.title)} · Discord Solo` : "Discord Solo";
	}, [activeTab.title, authed, language]);

	useEffect(() => {
		if (!authed) {
			socket.close();
			return;
		}
		socket.onAuthLost = () => setAuthed(false);
		socket.onConnection = setWsUp;
		socket.connect();
		void refreshStatus(false);
		const offs = [
			socket.on("status.connection", (snap: Snapshot) => {
				setStatus((s) => (s ? { ...s, connection: snap } : s));
			}),
			socket.on("guild.lost", () => void refreshStatus()),
			socket.on("reader.blocked", () => void refreshStatus()),
			socket.on("storage", () => void refreshStatus()),
			socket.on("bigservers", () => void refreshStatus()),
			socket.on("__open", () => void refreshStatus()),
			socket.on("login.status", (s: { state: string }) => {
				if (s.state === "connected" || s.state === "failed") void refreshStatus();
			}),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [authed, refreshStatus]);

	if (authed === null) return <div className="boot" role="status"><BrandMark />{t("Loading Discord Solo…", "Memuat Discord Solo…")}</div>;
	if (!authed) return <LoginPage onDone={() => setAuthed(true)} />;

	const state = status?.connection.state || "stopped";
	const serverOffline = Boolean(!wsUp && status);
	const connectionText = serverOffline ? t("Live connection offline", "Koneksi live offline") : status ? connectionLabel(status.connection) : t("Checking connection", "Memeriksa koneksi");
	return (
		<div className="shell">
			<a className="skip-link" href="#content" onClick={(event) => { event.preventDefault(); content.current?.focus(); }}>{t("Skip to content", "Langsung ke konten")}</a>
			<aside className="sidebar" onKeyDown={(event) => {
				if (event.key === "Escape" && menuOpen) {
					setMenuOpen(false);
					menuButton.current?.focus();
				}
			}}>
				<div className="sidebar-top">
					<a className="brand" href="#/akun"><BrandMark /><span>Discord <strong>Solo</strong></span></a>
					<div className="sidebar-controls">
						{status?.app.testMode && <span className="tag warn workspace-test">{t("Test mode", "Mode uji")}</span>}
						<button className="nav-toggle" ref={menuButton} type="button" aria-expanded={menuOpen} aria-controls="workspace-menu" onClick={() => setMenuOpen((open) => !open)}>
							<Icon name={menuOpen ? "close" : "menu"} /> Menu
						</button>
					</div>
				</div>
				<nav className={`tabs ${menuOpen ? "open" : ""}`} id="workspace-menu" aria-label="Menu">
					{["Discord", "AI", ""].map((group) => (
						<div className={`tab-group ${group ? "" : "tab-settings"}`} key={group}>
							{group && <p className="tab-group-label">{group}</p>}
							{TABS.filter((t) => t.group === group).map((t) => (
								<a key={t.id} href={`#/${t.id}`} className={t.id === tab ? "active" : ""} aria-current={t.id === tab ? "page" : undefined}
									onClick={() => {
										setMenuOpen(false);
										if (t.id === tab) content.current?.focus({ preventScroll: true });
									}}>
									<Icon name={t.icon} /><span>{text(t.label)}</span>
								</a>
							))}
							{!group && <LanguagePicker />}
						</div>
					))}
				</nav>
			</aside>
			<main className="content" id="content" ref={content} tabIndex={-1}>
				<header className="page-heading">
					<div>
						<h1>{text(activeTab.title)}</h1>
						{activeTab.description && <p>{text(activeTab.description)}</p>}
					</div>
					<a href="#/akun" className={`pill connection-indicator ${serverOffline ? "warn" : STATE_TONE[state] || "idle"}`} aria-label={t("Connection status: {0}", "Status koneksi: {0}", connectionText)} data-testid="conn-pill" data-state={state}>
						<span className="dot" />
						{!serverOffline && <span className="connection-service">Discord</span>}
						{connectionText}
					</a>
				</header>
				{statusError && <p className="notice bad" role="alert">
					{t("Could not load Solo status. ", "Status Solo gagal dimuat. ")}{text(statusError)} <button className="text-button" type="button" onClick={() => void refreshStatus(false)}>{t("Try again", "Coba lagi")}</button>
				</p>}
				{tab === "akun" && <AccountPage status={status} refresh={refreshStatus} />}
				{tab === "live" && <LivePage status={status} openWatch={route.watch} />}
				{tab === "export" && <ExportPage status={status} />}
				{tab === "leads" && <LeadsPage status={status} refresh={refreshStatus} />}
				{tab === "filter" && <FiltersPage status={status} />}
				{tab === "akun-claude" && <ClaudeAccountsPage selectedAccountId={status?.ai.claude.accountId} />}
				{tab === "pengaturan" && <SettingsPage status={status} onLoggedOut={() => setAuthed(false)} refresh={refreshStatus} />}
				{tab === "panduan" && <GuidePage />}
			</main>
		</div>
	);
}
