import { useCallback, useEffect, useRef, useState } from "react";
import { api, onUnauthorized } from "./api";
import { BrandMark, Icon, type IconName } from "./components/Ui";
import { connectionLabel, STATE_TONE } from "./format";
import { AccountPage } from "./pages/Account";
import { ExportPage } from "./pages/Export";
import { FiltersPage } from "./pages/Filters";
import { LeadsPage } from "./pages/Leads";
import { LivePage } from "./pages/Live";
import { LoginPage } from "./pages/Login";
import { SettingsPage } from "./pages/Settings";
import type { Snapshot, Status } from "./types";
import { socket } from "./ws";

const TABS = [
	{ id: "akun", label: "Akun", title: "Akun Discord", icon: "account", description: "Kelola koneksi Discord dan lihat kondisi pantauan." },
	{ id: "live", label: "Live", title: "Pantauan live", icon: "live", description: "Lihat pesan masuk dan pilih percakapan yang ingin dipantau." },
	{ id: "export", label: "Export", title: "Export percakapan", icon: "export", description: "Simpan DM dan channel Discord sebagai arsip ZIP yang bisa dibuka offline." },
	{ id: "leads", label: "Leads", title: "Leads", icon: "leads", description: "Tinjau peluang yang ditemukan dari percakapan yang kamu pantau." },
	{ id: "filter", label: "Filter AI", title: "Filter AI", icon: "filter", description: "Buat aturan untuk menemukan pesan yang penting bagimu." },
	{ id: "pengaturan", label: "Pengaturan", title: "Pengaturan", icon: "settings", description: "Atur akses, pantauan Discord, dan layanan AI." },
] as const satisfies readonly { id: string; label: string; title: string; icon: IconName; description: string }[];
type TabId = (typeof TABS)[number]["id"];

const tabFromHash = (): TabId => {
	const id = location.hash.replace(/^#\/?/, "");
	return (TABS.find((t) => t.id === id)?.id || "akun") as TabId;
};

export function App() {
	const [authed, setAuthed] = useState<boolean | null>(null);
	const [tab, setTab] = useState<TabId>(tabFromHash());
	const [status, setStatus] = useState<Status | null>(null);
	const [wsUp, setWsUp] = useState(false);
	const content = useRef<HTMLElement>(null);
	const activeTab = TABS.find((item) => item.id === tab) ?? TABS[0];

	const refreshStatus = useCallback(async (background = true) => {
		try {
			setStatus(await api<Status>("/status", { background }));
		} catch {
			// 401 handled globally
		}
	}, []);

	useEffect(() => {
		api("/auth/me", { background: true })
			.then(() => setAuthed(true))
			.catch(() => setAuthed(false));
		const off = onUnauthorized(() => setAuthed(false));
		const onHash = () => {
			setTab(tabFromHash());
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
	const connectionText = serverOffline ? "Server aplikasi offline" : status ? connectionLabel(status.connection) : "Memeriksa koneksi";
	return (
		<div className="shell">
			<aside className="sidebar">
				<a className="brand" href="#/akun"><BrandMark /><span>Discord <strong>Solo</strong></span></a>
				<nav className="tabs" aria-label="Menu">
					{TABS.map((t) => (
						<a key={t.id} href={`#/${t.id}`} className={t.id === tab ? "active" : ""} aria-current={t.id === tab ? "page" : undefined}>
							<Icon name={t.icon} /><span>{t.label}</span>
						</a>
					))}
				</nav>
				{status?.app.testMode && <span className="tag warn workspace-test">Mode uji</span>}
			</aside>
			<main className="content" id="content" ref={content} tabIndex={-1}>
				<header className="page-heading">
					<div>
						<h1>{activeTab.title}</h1>
						<p>{activeTab.description}</p>
					</div>
					<a href="#/akun" className={`pill connection-indicator ${serverOffline ? "warn" : STATE_TONE[state] || "idle"}`} aria-label={`Status koneksi: ${connectionText}`} data-testid="conn-pill" data-state={state}>
						<span className="dot" />
						{connectionText}
					</a>
				</header>
				{tab === "akun" && <AccountPage status={status} refresh={refreshStatus} />}
				{tab === "live" && <LivePage status={status} />}
				{tab === "export" && <ExportPage status={status} />}
				{tab === "leads" && <LeadsPage status={status} refresh={refreshStatus} />}
				{tab === "filter" && <FiltersPage status={status} />}
				{tab === "pengaturan" && <SettingsPage status={status} onLoggedOut={() => setAuthed(false)} refresh={refreshStatus} />}
			</main>
		</div>
	);
}
