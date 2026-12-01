import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText, onUnauthorized } from "./api";
import { BrandMark, Icon, type IconName } from "./components/Ui";
import { connectionLabel, STATE_TONE } from "./format";
import { AccountPage } from "./pages/Account";
import { ClaudeAccountsPage } from "./pages/ClaudeAccounts";
import { ExportPage } from "./pages/Export";
import { FiltersPage } from "./pages/Filters";
import { LeadsPage } from "./pages/Leads";
import { LivePage } from "./pages/Live";
import { LoginPage } from "./pages/Login";
import { SettingsPage } from "./pages/Settings";
import type { Snapshot, Status } from "./types";
import { socket } from "./ws";

const TABS = [
	{ id: "akun", group: "Discord", label: "Akun", title: "Akun Discord", icon: "account", description: "Kelola koneksi Discord dan periksa kondisi pantauan." },
	{ id: "live", group: "Discord", label: "Live", title: "Pantauan live", icon: "live", description: "Baca pesan terbaru dan pilih percakapan yang ingin dipantau." },
	{ id: "export", group: "Discord", label: "Export", title: "Export percakapan", icon: "export", description: "Simpan percakapan Discord sebagai arsip ZIP yang bisa dibuka offline." },
	{ id: "leads", group: "AI", label: "Leads", title: "Leads", icon: "leads", description: "Tinjau peluang dari channel dan DM yang dipantau." },
	{ id: "filter", group: "AI", label: "Filter AI", title: "Filter AI", icon: "filter", description: "Tandai pesan yang sesuai dengan aturan yang kamu buat." },
	{ id: "akun-claude", group: "AI", label: "Akun Claude", title: "Akun Claude", icon: "lock", description: "Hubungkan akun Claude dan periksa profil yang dipakai untuk penilaian AI." },
	{ id: "pengaturan", group: "", label: "Pengaturan", title: "Pengaturan", icon: "settings", description: "Atur layanan AI, pantauan Discord, dan sesi pemilik Solo." },
] as const satisfies readonly { id: string; group: string; label: string; title: string; icon: IconName; description: string }[];
type TabId = (typeof TABS)[number]["id"];

const routeFromHash = (): { tab: TabId; watch: boolean } => {
	const [id, query] = location.hash.replace(/^#\/?/, "").split("?");
	const tab = id === "claude" ? "akun-claude" : TABS.find((t) => t.id === id)?.id ?? "akun";
	return { tab, watch: tab === "live" && new URLSearchParams(query).get("watch") === "1" };
};

export function App() {
	const [authed, setAuthed] = useState<boolean | null>(null);
	const [route, setRoute] = useState(routeFromHash);
	const [menuOpen, setMenuOpen] = useState(false);
	const { tab } = route;
	const [status, setStatus] = useState<Status | null>(null);
	const [statusError, setStatusError] = useState<string | null>(null);
	const [wsUp, setWsUp] = useState(false);
	const content = useRef<HTMLElement>(null);
	const menuButton = useRef<HTMLButtonElement>(null);
	const activeTab = TABS.find((item) => item.id === tab) ?? TABS[0];

	const refreshStatus = useCallback(async (background = true) => {
		try {
			setStatus(await api<Status>("/status", { background }));
			setStatusError(null);
		} catch (error) {
			setStatusError(errorText(error));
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
		document.title = authed ? `${activeTab.title} · Discord Solo` : "Discord Solo";
	}, [activeTab.title, authed]);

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

	if (authed === null) return <div className="boot" role="status"><BrandMark />Memuat Discord Solo…</div>;
	if (!authed) return <LoginPage onDone={() => setAuthed(true)} />;

	const state = status?.connection.state || "stopped";
	const serverOffline = Boolean(!wsUp && status);
	const connectionText = serverOffline ? "Koneksi live offline" : status ? connectionLabel(status.connection) : "Memeriksa koneksi";
	return (
		<div className="shell">
			<a className="skip-link" href="#content" onClick={(event) => { event.preventDefault(); content.current?.focus(); }}>Langsung ke konten</a>
			<aside className="sidebar" onKeyDown={(event) => {
				if (event.key === "Escape" && menuOpen) {
					setMenuOpen(false);
					menuButton.current?.focus();
				}
			}}>
				<div className="sidebar-top">
					<a className="brand" href="#/akun"><BrandMark /><span>Discord <strong>Solo</strong></span></a>
					<div className="sidebar-controls">
						{status?.app.testMode && <span className="tag warn workspace-test">Mode uji</span>}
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
									<Icon name={t.icon} /><span>{t.label}</span>
								</a>
							))}
						</div>
					))}
				</nav>
			</aside>
			<main className="content" id="content" ref={content} tabIndex={-1}>
				<header className="page-heading">
					<div>
						<h1>{activeTab.title}</h1>
						<p>{activeTab.description}</p>
					</div>
					<a href="#/akun" className={`pill connection-indicator ${serverOffline ? "warn" : STATE_TONE[state] || "idle"}`} aria-label={`Status koneksi: ${connectionText}`} data-testid="conn-pill" data-state={state}>
						<span className="dot" />
						{!serverOffline && <span className="connection-service">Discord</span>}
						{connectionText}
					</a>
				</header>
				{statusError && <p className="notice bad" role="alert">
					Status Solo gagal dimuat. {statusError} <button className="text-button" type="button" onClick={() => void refreshStatus(false)}>Coba lagi</button>
				</p>}
				{tab === "akun" && <AccountPage status={status} refresh={refreshStatus} />}
				{tab === "live" && <LivePage status={status} openWatch={route.watch} />}
				{tab === "export" && <ExportPage status={status} />}
				{tab === "leads" && <LeadsPage status={status} refresh={refreshStatus} />}
				{tab === "filter" && <FiltersPage status={status} />}
				{tab === "akun-claude" && <ClaudeAccountsPage selectedAccountId={status?.ai.claude.accountId} />}
				{tab === "pengaturan" && <SettingsPage status={status} onLoggedOut={() => setAuthed(false)} refresh={refreshStatus} />}
			</main>
		</div>
	);
}
