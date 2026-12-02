import { api, errorMessage } from "../api";
import { Icon, SectionHeading } from "../components/Ui";
import { fmtTime, num } from "../format";
import { message, t, text, type LocalizedMessage } from "../i18n";
import type { AiInfo, BigServersInfo, Status } from "../types";
import { socket } from "../ws";
import { useEffect, useRef, useState } from "react";

function PasswordForm() {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [again, setAgain] = useState("");
	const [msg, setMsg] = useState<{ ok: boolean; text: LocalizedMessage } | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (next !== again) return setMsg({ ok: false, text: message("The new passwords do not match.", "Password baru tidak sama.") });
		setBusy(true);
		setMsg(null);
		try {
			await api("/auth/password", { method: "POST", body: { currentPassword: current, newPassword: next } });
			setCurrent("");
			setNext("");
			setAgain("");
			setMsg({ ok: true, text: message("Password changed. Other sessions were signed out.", "Password diganti. Sesi lain sudah ditutup.") });
		} catch (err) {
			setMsg({ ok: false, text: errorMessage(err) });
		} finally {
			setBusy(false);
		}
	};
	return (
		<form onSubmit={submit} className="form" aria-label={t("Change password", "Ganti password")}>
			<label>
				{t("Current password", "Password lama")}
				<input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
			</label>
			<label>
				{t("New password (at least 12 characters)", "Password baru (min 12 karakter)")}
				<input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required minLength={12} />
			</label>
			<label>
				{t("Confirm new password", "Ulangi password baru")}
				<input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required minLength={12} />
			</label>
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`} role={msg.ok ? "status" : "alert"}>{text(msg.text)}</p>}
			<button className="btn primary" type="submit" disabled={busy}>
				{busy ? t("Saving…", "Menyimpan…") : t("Change password", "Ganti password")}
			</button>
		</form>
	);
}

function AiForm({ refresh }: { refresh: () => void }) {
	const [info, setInfo] = useState<AiInfo | null>(null);
	const [claudeAccountId, setClaudeAccountId] = useState("");
	const [msg, setMsg] = useState<{ ok: boolean; text: LocalizedMessage } | null>(null);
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
			setMsg({ ok: true, text: message("Saved.", "Tersimpan.") });
			refresh();
		} catch (err) {
			setMsg({ ok: false, text: errorMessage(err) });
		} finally {
			setBusy(false);
		}
	};
	if (!info) return msg ? <p className="notice bad" role="alert">{text(msg.text)}</p> : <p className="muted" role="status">{t("Loading AI service…", "Memuat layanan AI…")}</p>;
	return (
		<form onSubmit={save} className="form settings-ai-form" aria-label={t("AI settings", "Pengaturan AI")} aria-busy={busy}>
			<div className="row between wrap settings-ai-status">
				<p className="muted">{t("Used by AI Filters and Leads.", "Sumber untuk Filter AI dan Leads.")}</p>
				<span className={`pill ${info.claude.configured ? "ok" : "warn"}`}><span className="dot" />{info.claude.configured ? t("Claude connected", "Claude tersambung") : t("Claude account required", "Perlu akun Claude")}</span>
			</div>
			{info.claude.accounts.length ? (
				<label>
					{t("Active account", "Akun yang dipakai")}
					<select value={claudeAccountId} onChange={(e) => setClaudeAccountId(e.target.value)} required>
						<option value="" disabled>{t("Select a Claude account", "Pilih akun Claude")}</option>
						{info.claude.accounts.map((account) => (
							<option key={account.id} value={account.id}>{account.label || account.email || t("Account {0}", "Akun {0}", account.id.slice(0, 8))}</option>
						))}
					</select>
				</label>
			) : <p className="notice warn">{t("Sign in under ", "Login melalui menu ")}<a href="#/akun-claude">{t("Claude Accounts", "Akun Claude")}</a>{t(" before selecting an account.", " untuk memilih akun.")}</p>}
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`} role={msg.ok ? "status" : "alert"}>{text(msg.text)}</p>}
			<div className="row gap wrap settings-actions">
				<button className="btn primary" type="submit" disabled={busy || !claudeAccountId || claudeAccountId === info.claude.accountId}>
					{busy ? t("Saving…", "Menyimpan…") : t("Save account", "Simpan akun")}
				</button>
				<a className="btn" href="#/akun-claude"><Icon name="account" />{t(" Manage Claude accounts", " Kelola akun Claude")}</a>
			</div>
		</form>
	);
}

function FilterCard() {
	const [info, setInfo] = useState<{ ok: boolean; version?: string; model?: string; effort?: string; textChars?: number; updatedAt?: string | null; firstLine?: string; error?: string } | null>(null);
	const [msg, setMsg] = useState<{ ok: boolean; text: LocalizedMessage } | null>(null);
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
			setMsg({ ok: true, text: message("Filter updated to version {0}.", "Filter diganti: versi {0}.", r.version) });
			await load();
		} catch (err) {
			setMsg({ ok: false, text: errorMessage(err) });
		}
	};
	return (
		<div>
			{info?.ok ? (
				<dl className="kv">
					<dt>{t("Version", "Versi")}</dt>
					<dd data-testid="filter-version">{info.version}</dd>
					<dt>{t("Model / effort", "Model / effort")}</dt>
					<dd>
						{info.model} / {info.effort}
					</dd>
					<dt>{t("Text", "Teks")}</dt>
					<dd>
						{num(info.textChars)}{t(" characters · ", " karakter · ")}{info.firstLine}
					</dd>
					<dt>{t("Updated", "Diganti")}</dt>
					<dd>{info.updatedAt ? fmtTime(info.updatedAt) : t("Default (seed)", "bawaan (seed)")}</dd>
				</dl>
			) : (
				info?.error ? <p className="notice bad" role="alert">{text(errorMessage(info.error))}</p> : !msg && <p className="muted" role="status">{t("Loading the leads filter…", "Memuat filter lead…")}</p>
			)}
			<button className="btn ghost file-btn" type="button" onClick={() => chooser.current?.click()}>{t("Replace the filter from a JSON file", "Ganti filter dari file JSON")}</button>
			<input ref={chooser} type="file" accept="application/json,.json" onChange={(e) => {
				const file = e.target.files?.[0];
				e.target.value = "";
				void upload(file);
			}} hidden />
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`}>{text(msg.text)}</p>}
		</div>
	);
}

/** R1: "Pantau server besar juga" (on by default), with its risk in plain words. */
function MonitorSettings({ refresh }: { refresh: () => void }) {
	const [info, setInfo] = useState<{ storeAll: boolean; bigServers: BigServersInfo | null } | null>(null);
	const [msg, setMsg] = useState<{ ok: boolean; text: LocalizedMessage } | null>(null);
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
	if (!info) return msg ? <p className="notice bad">{text(msg.text)}</p> : <p className="muted">{t("Loading…", "Memuat...")}</p>;
	const big = info.bigServers;
	const toggle = async (on: boolean) => {
		setBusy(true);
		setMsg(null);
		try {
			const next = await api<{ storeAll: boolean; bigServers: BigServersInfo }>("/settings/monitor", { method: "PUT", body: { bigServers: on } });
			setInfo(next);
			setMsg({ ok: true, text: on ? message("Monitoring includes large servers.", "Server besar ikut dipantau.") : message("Monitoring opens large servers only when they have watched channels.", "Server besar tidak dibuka lagi (kecuali yang punya channel dipantau).") });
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
				{info.storeAll ? t("Solo saves all incoming messages and shows them in Live.", "Semua pesan masuk di akun ini disimpan dan tampil di Live.") : t("Solo saves DMs and watched channels only (MONITOR_STORE_ALL=false).", "Hanya DM dan channel yang dipantau yang disimpan (MONITOR_STORE_ALL=false).")}
			</p>
			<label className="choice check-choice">
				<input type="checkbox" checked={Boolean(big?.enabled)} disabled={busy || !big} onChange={(e) => toggle(e.target.checked)} data-testid="big-servers-toggle" />{" "}
				<span><strong>{t("Monitor large servers", "Pantau server besar")}</strong><small>{t("Includes servers with more than ", "Termasuk server dengan lebih dari ")}{num(big?.threshold ?? 75_000)}{t(" members.", " anggota.")}</small></span>
			</label>
			<p className="hint" data-testid="big-servers-risk">{t("Solo opens large servers gradually. Discord may mark opened channels as read. With this setting off, Solo opens large servers only when they have a watched channel.", "Solo membuka server besar secara bertahap. Channel yang dibuka bisa tertandai sudah dibaca di Discord. Jika dimatikan, Solo hanya membuka server besar dengan channel yang kamu pantau.")}</p>
			{big && (
				<p className="muted small" data-testid="big-servers-status">
					{t("Large servers: ", "Server besar: ")}{big.bigServers}{t(" · Currently open: ", " · terbuka sekarang ")}{big.subscribed}{t(" of ", " dari ")}{big.targets}{t(" · Opened: ", " · dibuka ")}{big.opensLastHour}/{big.maxOpensPerHour}{t(" in the last hour", " dalam 1 jam terakhir")}
				</p>
			)}
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`}>{text(msg.text)}</p>}
		</div>
	);
}

export function SettingsPage({ status, onLoggedOut, refresh }: { status: Status | null; onLoggedOut: () => void; refresh: (bg?: boolean) => Promise<void> }) {
	const [me, setMe] = useState<{ username: string; expiresAt: string; idleMinutes: number } | null>(null);
	const [loggingOut, setLoggingOut] = useState(false);
	const [logoutError, setLogoutError] = useState<LocalizedMessage | null>(null);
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
				<SectionHeading icon="settings" title={t("AI service", "Layanan AI")} />
				<AiForm refresh={() => void refresh(false)} />
			</section>
			<section className="card">
				<SectionHeading icon="live" title={t("Discord monitoring", "Pantauan Discord")} />
				<MonitorSettings refresh={() => void refresh(false)} />
			</section>
			<section className="card">
				<SectionHeading icon="lock" title={t("Solo account security", "Keamanan akun Solo")} />
				<div className="row between wrap settings-session">
					{me && <div><strong>{me.username}</strong><div className="small muted">{t("Session expires at ", "Sesi berakhir ")}{fmtTime(me.expiresAt)}{t(" or after ", " atau setelah ")}{me.idleMinutes}{t(" minutes of inactivity.", " menit tanpa aktivitas.")}</div></div>}
					<button className="btn ghost" type="button" onClick={logout} disabled={loggingOut} data-testid="btn-logout"><Icon name="arrow" /> {loggingOut ? t("Signing out…", "Keluar…") : t("Sign out of Solo", "Keluar dari Solo")}</button>
				</div>
				{logoutError && <p className="notice bad" role="alert">{text(logoutError)}</p>}
				<details className="technical-details settings-password">
					<summary>{t("Change password", "Ganti password")}</summary>
					<PasswordForm />
				</details>
			</section>
			<section className="card">
				<SectionHeading icon="filter" title={t("Leads filter", "Filter lead")} />
				<FilterCard />
			</section>
			<section className="card settings-about">
				<SectionHeading icon="account" title={t("About Discord Solo", "Tentang Discord Solo")} />
				<p className="muted small">
					{status?.app.version && <span className="tag">{t("Version ", "Versi ")}{status.app.version}</span>}{t(" Solo reads conversations from one Discord account. The account may appear online while monitoring is running.", " Solo membaca percakapan dari satu akun Discord. Akun bisa terlihat online saat pantauan berjalan.")}
				</p>
			</section>
		</div>
	);
}
