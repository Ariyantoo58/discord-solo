import { useEffect, useRef, useState } from "react";
import { api, errorText } from "../api";
import { Icon, SectionHeading } from "../components/Ui";
import { fmtTime } from "../format";
import type { AiInfo, BigServersInfo, Status } from "../types";
import { socket } from "../ws";

function PasswordForm() {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [again, setAgain] = useState("");
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (next !== again) return setMsg({ ok: false, text: "Password baru tidak sama." });
		setBusy(true);
		setMsg(null);
		try {
			await api("/auth/password", { method: "POST", body: { currentPassword: current, newPassword: next } });
			setCurrent("");
			setNext("");
			setAgain("");
			setMsg({ ok: true, text: "Password diganti. Sesi lain sudah ditutup." });
		} catch (err) {
			setMsg({ ok: false, text: errorText(err) });
		} finally {
			setBusy(false);
		}
	};
	return (
		<form onSubmit={submit} className="form" aria-label="Ganti password">
			<label>
				Password lama
				<input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
			</label>
			<label>
				Password baru (min 12 karakter)
				<input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required minLength={12} />
			</label>
			<label>
				Ulangi password baru
				<input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required minLength={12} />
			</label>
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`} role={msg.ok ? "status" : "alert"}>{msg.text}</p>}
			<button className="btn primary" type="submit" disabled={busy}>
				{busy ? "Menyimpan…" : "Ganti password"}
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
		}).catch((err) => setMsg({ ok: false, text: errorText(err) }));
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
			setMsg({ ok: true, text: "Tersimpan." });
			refresh();
		} catch (err) {
			setMsg({ ok: false, text: errorText(err) });
		} finally {
			setBusy(false);
		}
	};
	if (!info) return msg ? <p className="notice bad" role="alert">{msg.text}</p> : <p className="muted" role="status">Memuat layanan AI…</p>;
	return (
		<form onSubmit={save} className="form settings-ai-form" aria-label="Pengaturan AI" aria-busy={busy}>
			<div className="row between wrap settings-ai-status">
				<p className="muted">Sumber untuk Filter AI dan Leads.</p>
				<span className={`pill ${info.claude.configured ? "ok" : "warn"}`}><span className="dot" />{info.claude.configured ? "Claude tersambung" : "Perlu akun Claude"}</span>
			</div>
			{info.claude.accounts.length ? (
				<label>
					Akun yang dipakai
					<select value={claudeAccountId} onChange={(e) => setClaudeAccountId(e.target.value)} required>
						<option value="" disabled>Pilih akun Claude</option>
						{info.claude.accounts.map((account) => (
							<option key={account.id} value={account.id}>{account.label || account.email || `Akun ${account.id.slice(0, 8)}`}</option>
						))}
					</select>
				</label>
			) : <p className="notice warn">Login melalui menu <a href="#/akun-claude">Akun Claude</a> untuk memilih akun.</p>}
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`} role={msg.ok ? "status" : "alert"}>{msg.text}</p>}
			<div className="row gap wrap settings-actions">
				<button className="btn primary" type="submit" disabled={busy || !claudeAccountId || claudeAccountId === info.claude.accountId}>
					{busy ? "Menyimpan…" : "Simpan akun"}
				</button>
				<a className="btn" href="#/akun-claude"><Icon name="account" /> Kelola akun Claude</a>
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
		void load().catch((err) => setMsg({ ok: false, text: errorText(err) }));
	}, []);
	const upload = async (file: File | undefined) => {
		if (!file) return;
		try {
			const text = await file.text();
			const r = await api<{ version: string }>("/settings/filter", { method: "PUT", body: { seed: text } });
			setMsg({ ok: true, text: `Filter diganti: versi ${r.version}.` });
			await load();
		} catch (err) {
			setMsg({ ok: false, text: errorText(err) });
		}
	};
	return (
		<div>
			{info?.ok ? (
				<dl className="kv">
					<dt>Versi</dt>
					<dd data-testid="filter-version">{info.version}</dd>
					<dt>Model / effort</dt>
					<dd>
						{info.model} / {info.effort}
					</dd>
					<dt>Teks</dt>
					<dd>
						{info.textChars?.toLocaleString("id-ID")} karakter · {info.firstLine}
					</dd>
					<dt>Diganti</dt>
					<dd>{info.updatedAt ? fmtTime(info.updatedAt) : "bawaan (seed)"}</dd>
				</dl>
			) : (
				info?.error ? <p className="notice bad" role="alert">{info.error}</p> : !msg && <p className="muted" role="status">Memuat filter lead…</p>
			)}
			<button className="btn ghost file-btn" type="button" onClick={() => chooser.current?.click()}>Ganti filter dari file JSON</button>
			<input ref={chooser} type="file" accept="application/json,.json" onChange={(e) => {
				const file = e.target.files?.[0];
				e.target.value = "";
				void upload(file);
			}} hidden />
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`}>{msg.text}</p>}
		</div>
	);
}

/** R1: "Pantau server besar juga" (on by default), with its risk in plain words. */
function MonitorSettings({ refresh }: { refresh: () => void }) {
	const [info, setInfo] = useState<{ storeAll: boolean; bigServers: BigServersInfo | null } | null>(null);
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		api<{ storeAll: boolean; bigServers: BigServersInfo | null }>("/settings/monitor")
			.then(setInfo)
			.catch((err) => setMsg({ ok: false, text: errorText(err) }));
		// the numbers move while the page is open (each server opened is pushed)
		return socket.on("bigservers", (b: BigServersInfo | null) => {
			if (b) setInfo((prev) => (prev ? { ...prev, bigServers: b } : prev));
		});
	}, []);
	if (!info) return msg ? <p className="notice bad">{msg.text}</p> : <p className="muted">Memuat...</p>;
	const big = info.bigServers;
	const toggle = async (on: boolean) => {
		setBusy(true);
		setMsg(null);
		try {
			const next = await api<{ storeAll: boolean; bigServers: BigServersInfo }>("/settings/monitor", { method: "PUT", body: { bigServers: on } });
			setInfo(next);
			setMsg({ ok: true, text: on ? "Server besar ikut dipantau." : "Server besar tidak dibuka lagi (kecuali yang punya channel dipantau)." });
			refresh();
		} catch (err) {
			setMsg({ ok: false, text: errorText(err) });
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="form" data-testid="monitor-settings">
			<p className="small">
				{info.storeAll ? "Semua pesan masuk di akun ini disimpan dan tampil di Live." : "Hanya DM dan channel yang dipantau yang disimpan (MONITOR_STORE_ALL=false)."}
			</p>
			<label className="choice check-choice">
				<input type="checkbox" checked={Boolean(big?.enabled)} disabled={busy || !big} onChange={(e) => toggle(e.target.checked)} data-testid="big-servers-toggle" />{" "}
				<span><strong>Pantau server besar</strong><small>Termasuk server dengan lebih dari {big?.threshold.toLocaleString("id-ID") ?? "75.000"} anggota.</small></span>
			</label>
			<p className="hint" data-testid="big-servers-risk">Solo membuka server besar secara bertahap. Channel yang dibuka bisa tertandai sudah dibaca di Discord. Jika dimatikan, Solo hanya membuka server besar dengan channel yang kamu pantau.</p>
			{big && (
				<p className="muted small" data-testid="big-servers-status">
					Server besar: {big.bigServers} · terbuka sekarang {big.subscribed} dari {big.targets} · dibuka {big.opensLastHour}/{big.maxOpensPerHour} dalam 1 jam terakhir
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
			setLogoutError(errorText(error));
		} finally {
			setLoggingOut(false);
		}
	};
	return (
		<div className="grid settings-grid">
			<section className="card">
				<SectionHeading icon="settings" title="Layanan AI" />
				<AiForm refresh={() => void refresh(false)} />
			</section>
			<section className="card">
				<SectionHeading icon="live" title="Pantauan Discord" />
				<MonitorSettings refresh={() => void refresh(false)} />
			</section>
			<section className="card">
				<SectionHeading icon="lock" title="Keamanan akun Solo" />
				<div className="row between wrap settings-session">
					{me && <div><strong>{me.username}</strong><div className="small muted">Sesi berakhir {fmtTime(me.expiresAt)} atau setelah {me.idleMinutes} menit tanpa aktivitas.</div></div>}
					<button className="btn ghost" type="button" onClick={logout} disabled={loggingOut} data-testid="btn-logout"><Icon name="arrow" /> {loggingOut ? "Keluar…" : "Keluar dari Solo"}</button>
				</div>
				{logoutError && <p className="notice bad" role="alert">{logoutError}</p>}
				<details className="technical-details settings-password">
					<summary>Ganti password</summary>
					<PasswordForm />
				</details>
			</section>
			<section className="card">
				<SectionHeading icon="filter" title="Filter lead" />
				<FilterCard />
			</section>
			<section className="card settings-about">
				<SectionHeading icon="account" title="Tentang Discord Solo" />
				<p className="muted small">
					{status?.app.version && <span className="tag">Versi {status.app.version}</span>} Solo membaca percakapan dari satu akun Discord. Akun bisa terlihat online saat pantauan berjalan.
				</p>
			</section>
		</div>
	);
}
