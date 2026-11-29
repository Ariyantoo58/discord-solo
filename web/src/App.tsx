import { useCallback, useEffect, useState } from "react";
import { api, onUnauthorized } from "./api";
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
	{ id: "akun", label: "Akun" },
	{ id: "live", label: "Live" },
	{ id: "export", label: "Export" },
	{ id: "leads", label: "Leads" },
	{ id: "filter", label: "Filter AI" },
	{ id: "pengaturan", label: "Pengaturan" },
] as const;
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
		const onHash = () => setTab(tabFromHash());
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

	if (authed === null) return <div className="boot">Memuat...</div>;
	if (!authed) return <LoginPage onDone={() => setAuthed(true)} />;

	const state = status?.connection.state || "stopped";
	return (
		<div className="shell">
			<header className="topbar">
				<div className="brand">
					<span className="logo" aria-hidden="true">
						◆
					</span>
					<span>Discord Solo</span>
					{status?.app.testMode && <span className="tag warn">TEST</span>}
				</div>
				<nav className="tabs" aria-label="Menu">
					{TABS.map((t) => (
						<a key={t.id} href={`#/${t.id}`} className={t.id === tab ? "active" : ""} aria-current={t.id === tab ? "page" : undefined}>
							{t.label}
						</a>
					))}
				</nav>
				<div className={`pill ${STATE_TONE[state] || "idle"}`} data-testid="conn-pill" data-state={state} title={wsUp ? "" : "Koneksi ke server terputus"}>
					<span className="dot" />
					{connectionLabel(status?.connection)}
					{!wsUp && " · offline"}
				</div>
			</header>
			<main className="content">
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
