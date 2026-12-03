import { api, errorMessage } from "../api";
import { Icon, SectionHeading } from "../components/Ui";
import { fmtTime, num } from "../format";
import type { AiInfo, BigServersInfo, Status } from "../types";
import { socket } from "../ws";
import { useEffect, useRef, useState } from "react";

function PasswordForm() {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [again, setAgain] = useState("");
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (next !== again) return setMsg({ ok: false, text: "The new passwords do not match." });
		setBusy(true);
		setMsg(null);
		try {
			await api("/auth/password", { method: "POST", body: { currentPassword: current, newPassword: next } });
			setCurrent("");
			setNext("");
			setAgain("");
			setMsg({ ok: true, text: "Password changed. Other sessions were signed out." });
		} catch (err) {
			setMsg({ ok: false, text: errorMessage(err) });
		} finally {
			setBusy(false);
		}
	};
	return (
		<form onSubmit={submit} className="form" aria-label={"Change password"}>
			<label>
				Current password
				<input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
			</label>
			<label>
				New password (at least 12 characters)
				<input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required minLength={12} />
			</label>
			<label>
				Confirm new password
				<input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required minLength={12} />
			</label>
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`} role={msg.ok ? "status" : "alert"}>{msg.text}</p>}
			<button className="btn primary" type="submit" disabled={busy}>
				{busy ? "Saving…" : "Change password"}
			</button>
		</form>
	);
}

function AiForm({ refresh }: { refresh: () => void }) {
	const [info, setInfo] = useState<AiInfo | null>(null);
	const [claudeAccountId, setClaudeAccountId] = useState("");
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		void api<AiInfo>("/settings/ai").then((i) => {
			setInfo(i);
			setClaudeAccountId(i.claude.accounts.find((account) => account.id === i.claude.accountId)?.id || i.claude.accounts[0]?.id || "");
		}).catch((err) => setMsg({ ok: false, text: errorMessage(err) }));
	}, []);
	const save = async (e: React.FormEvent) => {
		e.preventDefault();
		setBusy(true);
		setMsg(null);
		try {
			const i = await api<AiInfo>("/settings/ai", {
				method: "PUT",
				body: { claudeAccountId },
			});
			setInfo(i);
			setMsg({ ok: true, text: "Saved." });
			refresh();
		} catch (err) {
			setMsg({ ok: false, text: errorMessage(err) });
		} finally {
			setBusy(false);
		}
	};
	if (!info) return msg ? <p className="notice bad" role="alert">{msg.text}</p> : <p className="muted" role="status">Loading AI service…</p>;
	return (
		<form onSubmit={save} className="form settings-ai-form" aria-label={"AI settings"} aria-busy={busy}>
			<div className="row between wrap settings-ai-status">
				<p className="muted">Used by AI Filters and Leads.</p>
				<span className={`pill ${info.claude.configured ? "ok" : "warn"}`}><span className="dot" />{info.claude.configured ? "Claude connected" : "Claude account required"}</span>
			</div>
			{info.claude.accounts.length ? (
				<label>
					Active account
					<select value={claudeAccountId} onChange={(e) => setClaudeAccountId(e.target.value)} required>
						<option value="" disabled>Select a Claude account</option>
						{info.claude.accounts.map((account) => (
							<option key={account.id} value={account.id}>{account.label || account.email || `Account ${account.id.slice(0, 8)}`}</option>
						))}
					</select>
				</label>
			) : <p className="notice warn">{"Sign in under "}<a href="#/claude-accounts">Claude Accounts</a>{" before selecting an account."}</p>}
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`} role={msg.ok ? "status" : "alert"}>{msg.text}</p>}
			<div className="row gap wrap settings-actions">
				<button className="btn primary" type="submit" disabled={busy || !claudeAccountId || claudeAccountId === info.claude.accountId}>
					{busy ? "Saving…" : "Save account"}
				</button>
				<a className="btn" href="#/claude-accounts"><Icon name="account" />{" Manage Claude accounts"}</a>
			</div>
		</form>
	);
}

function FilterCard() {
	const [info, setInfo] = useState<{ ok: boolean; version?: string; model?: string; effort?: string; textChars?: number; updatedAt?: string | null; firstLine?: string; error?: string } | null>(null);
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const chooser = useRef<HTMLInputElement>(null);
	const load = () => api<typeof info>("/settings/filter").then(setInfo);
	useEffect(() => {
		void load().catch((err) => setMsg({ ok: false, text: errorMessage(err) }));
	}, []);
	const upload = async (file: File | undefined) => {
		if (!file) return;
		try {
			const text = await file.text();
			const r = await api<{ version: string }>("/settings/filter", { method: "PUT", body: { seed: text } });
			setMsg({ ok: true, text: `Filter updated to version ${r.version}.` });
			await load();
		} catch (err) {
			setMsg({ ok: false, text: errorMessage(err) });
		}
	};
	return (
		<div>
			{info?.ok ? (
				<dl className="kv">
					<dt>Version</dt>
					<dd data-testid="filter-version">{info.version}</dd>
					<dt>Model / effort</dt>
					<dd>
						{info.model} / {info.effort}
					</dd>
					<dt>Text</dt>
					<dd>
						{num(info.textChars)}{" characters · "}{info.firstLine}
					</dd>
					<dt>Updated</dt>
					<dd>{info.updatedAt ? fmtTime(info.updatedAt) : "Default (seed)"}</dd>
				</dl>
			) : (
				info?.error ? <p className="notice bad" role="alert">{errorMessage(info.error)}</p> : !msg && <p className="muted" role="status">Loading the leads filter…</p>
			)}
			<button className="btn ghost file-btn" type="button" onClick={() => chooser.current?.click()}>Replace the filter from a JSON file</button>
			<input ref={chooser} type="file" accept="application/json,.json" onChange={(e) => {
				const file = e.target.files?.[0];
				e.target.value = "";
				void upload(file);
			}} hidden />
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`}>{msg.text}</p>}
		</div>
	);
}

/** R1: "Monitor large servers too" (on by default), with its risk in plain words. */
function MonitorSettings({ refresh }: { refresh: () => void }) {
	const [info, setInfo] = useState<{ storeAll: boolean; bigServers: BigServersInfo | null } | null>(null);
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		api<{ storeAll: boolean; bigServers: BigServersInfo | null }>("/settings/monitor")
			.then(setInfo)
			.catch((err) => setMsg({ ok: false, text: errorMessage(err) }));
		// the numbers move while the page is open (each server opened is pushed)
		return socket.on("bigservers", (b: BigServersInfo | null) => {
			if (b) setInfo((prev) => (prev ? { ...prev, bigServers: b } : prev));
		});
	}, []);
	if (!info) return msg ? <p className="notice bad">{msg.text}</p> : <p className="muted">Loading…</p>;
	const big = info.bigServers;
	const toggle = async (on: boolean) => {
		setBusy(true);
		setMsg(null);
		try {
			const next = await api<{ storeAll: boolean; bigServers: BigServersInfo }>("/settings/monitor", { method: "PUT", body: { bigServers: on } });
			setInfo(next);
			setMsg({ ok: true, text: on ? "Monitoring includes large servers." : "Monitoring opens large servers only when they have watched channels." });
			refresh();
		} catch (err) {
			setMsg({ ok: false, text: errorMessage(err) });
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="form" data-testid="monitor-settings">
			<p className="small">
				{info.storeAll ? "Solo saves all incoming messages and shows them in Live." : "Solo saves DMs and watched channels only (MONITOR_STORE_ALL=false)."}
			</p>
			<label className="choice check-choice">
				<input type="checkbox" checked={Boolean(big?.enabled)} disabled={busy || !big} onChange={(e) => toggle(e.target.checked)} data-testid="big-servers-toggle" />{" "}
				<span><strong>Monitor large servers</strong><small>{"Includes servers with more than "}{num(big?.threshold ?? 75_000)}{" members."}</small></span>
			</label>
			<p className="hint" data-testid="big-servers-risk">Solo opens large servers gradually. Discord may mark opened channels as read. With this setting off, Solo opens large servers only when they have a watched channel.</p>
			{big && (
				<p className="muted small" data-testid="big-servers-status">
					{"Large servers: "}{big.bigServers}{" · Currently open: "}{big.subscribed}{" of "}{big.targets}{" · Opened: "}{big.opensLastHour}/{big.maxOpensPerHour}{" in the last hour"}
				</p>
			)}
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`}>{msg.text}</p>}
		</div>
	);
}

export function SettingsPage({ status, onLoggedOut, refresh }: { status: Status | null; onLoggedOut: () => void; refresh: (bg?: boolean) => Promise<void> }) {
	const [me, setMe] = useState<{ username: string; expiresAt: string; idleMinutes: number } | null>(null);
	const [loggingOut, setLoggingOut] = useState(false);
	const [logoutError, setLogoutError] = useState<string | null>(null);
	useEffect(() => {
		void api<typeof me>("/auth/me").then(setMe).catch(() => {});
	}, []);
	const logout = async () => {
		setLoggingOut(true);
		setLogoutError(null);
		try {
			await api("/auth/logout", { method: "POST" });
			socket.close();
			onLoggedOut();
		} catch (error) {
			setLogoutError(errorMessage(error));
		} finally {
			setLoggingOut(false);
		}
	};
	return (
		<div className="grid settings-grid">
			<section className="card">
				<SectionHeading icon="settings" title={"AI service"} />
				<AiForm refresh={() => void refresh(false)} />
			</section>
			<section className="card">
				<SectionHeading icon="live" title={"Discord monitoring"} />
				<MonitorSettings refresh={() => void refresh(false)} />
			</section>
			<section className="card">
				<SectionHeading icon="lock" title={"Solo account security"} />
				<div className="row between wrap settings-session">
					{me && <div><strong>{me.username}</strong><div className="small muted">{"Session expires at "}{fmtTime(me.expiresAt)}{" or after "}{me.idleMinutes}{" minutes of inactivity."}</div></div>}
					<button className="btn ghost" type="button" onClick={logout} disabled={loggingOut} data-testid="btn-logout"><Icon name="arrow" /> {loggingOut ? "Signing out…" : "Sign out of Solo"}</button>
				</div>
				{logoutError && <p className="notice bad" role="alert">{logoutError}</p>}
				<details className="technical-details settings-password">
					<summary>Change password</summary>
					<PasswordForm />
				</details>
			</section>
			<section className="card">
				<SectionHeading icon="filter" title={"Leads filter"} />
				<FilterCard />
			</section>
			<section className="card settings-about">
				<SectionHeading icon="account" title={"About Discord Solo"} />
				<p className="muted small">
					{status?.app.version && <span className="tag">{"Version "}{status.app.version}</span>}{" Solo reads conversations from one Discord account. The account may appear online while monitoring is running."}
				</p>
			</section>
		</div>
	);
}
