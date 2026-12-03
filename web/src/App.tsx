import { api, errorMessage, onUnauthorized } from "./api";
import { BrandMark, Icon, type IconName } from "./components/Ui";
import { connectionLabel, STATE_TONE } from "./format";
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
	{ id: "account", group: "Discord", label: "Account", title: "Discord account", icon: "account", description: "Manage your Discord connection and check monitoring status." },
	{ id: "live", group: "Discord", label: "Live", title: "Live monitoring", icon: "live", description: "Read recent messages and choose conversations to watch." },
	{ id: "export", group: "Discord", label: "Export", title: "Export conversations", icon: "export", description: "Save Discord conversations as a ZIP archive you can open offline." },
	{ id: "leads", group: "AI", label: "Leads", title: "Leads", icon: "leads", description: "Review opportunities from watched channels and DMs." },
	{ id: "filter", group: "AI", label: "AI Filters", title: "AI Filters", icon: "filter", description: "Flag messages that match rules you create." },
	{ id: "claude-accounts", group: "AI", label: "Claude Accounts", title: "Claude Accounts", icon: "lock", description: "Connect Claude accounts and check which profiles are available for AI." },
	{ id: "settings", group: "", label: "Settings", title: "Settings", icon: "settings", description: "Manage AI, Discord monitoring, and your Solo session." },
	{ id: "guide", group: "", label: "Guide", title: "User guide", icon: "guide", description: "" },
] as const satisfies readonly { id: string; group: string; label: string; title: string; icon: IconName; description: string }[];
type TabId = (typeof TABS)[number]["id"];

const routeFromHash = (): { tab: TabId; watch: boolean } => {
	const [id, query] = location.hash.replace(/^#\/?/, "").split("?");
	const tab = id === "claude" ? "claude-accounts" : TABS.find((t) => t.id === id)?.id ?? "account";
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

	if (authed === null) return <div className="boot" role="status"><BrandMark />Loading Discord Solo…</div>;
	if (!authed) return <LoginPage onDone={() => setAuthed(true)} />;

	const state = status?.connection.state || "stopped";
	const serverOffline = Boolean(!wsUp && status);
	const connectionText = serverOffline ? "Live connection offline" : status ? connectionLabel(status.connection) : "Checking connection";
	return (
		<div className="shell">
			<a className="skip-link" href="#content" onClick={(event) => { event.preventDefault(); content.current?.focus(); }}>Skip to content</a>
			<aside className="sidebar" onKeyDown={(event) => {
				if (event.key === "Escape" && menuOpen) {
					setMenuOpen(false);
					menuButton.current?.focus();
				}
			}}>
				<div className="sidebar-top">
					<a className="brand" href="#/account"><BrandMark /><span>Discord <strong>Solo</strong></span></a>
					<div className="sidebar-controls">
						{status?.app.testMode && <span className="tag warn workspace-test">Test mode</span>}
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
						{activeTab.description && <p>{activeTab.description}</p>}
					</div>
					<a href="#/account" className={`pill connection-indicator ${serverOffline ? "warn" : STATE_TONE[state] || "idle"}`} aria-label={`Connection status: ${connectionText}`} data-testid="conn-pill" data-state={state}>
						<span className="dot" />
						{!serverOffline && <span className="connection-service">Discord</span>}
						{connectionText}
					</a>
				</header>
				{statusError && <p className="notice bad" role="alert">
					{"Could not load Solo status. "}{statusError} <button className="text-button" type="button" onClick={() => void refreshStatus(false)}>Try again</button>
				</p>}
				{tab === "account" && <AccountPage status={status} refresh={refreshStatus} />}
				{tab === "live" && <LivePage status={status} openWatch={route.watch} />}
				{tab === "export" && <ExportPage status={status} />}
				{tab === "leads" && <LeadsPage status={status} refresh={refreshStatus} />}
				{tab === "filter" && <FiltersPage status={status} />}
				{tab === "claude-accounts" && <ClaudeAccountsPage selectedAccountId={status?.ai.claude.accountId} />}
				{tab === "settings" && <SettingsPage status={status} onLoggedOut={() => setAuthed(false)} refresh={refreshStatus} />}
				{tab === "guide" && <GuidePage />}
			</main>
		</div>
	);
}
