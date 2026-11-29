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
	const [mode, setMode] = useState<"office" | "own">("office");
	const [baseUrl, setBaseUrl] = useState("");
	const [model, setModel] = useState("");
	const [apiKey, setApiKey] = useState("");
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		void api<AiInfo>("/settings/ai").then((i) => {
			setInfo(i);
			setMode(i.mode);
			setBaseUrl(i.own.baseUrl || "");
			setModel(i.own.model || "");
		}).catch((err) => setMsg({ ok: false, text: errorText(err) }));
	}, []);
	const save = async (e: React.FormEvent) => {
		e.preventDefault();
		setBusy(true);
		setMsg(null);
		try {
			const i = await api<AiInfo>("/settings/ai", { method: "PUT", body: { mode, own: { baseUrl, model, ...(apiKey ? { apiKey } : {}) } } });
			setInfo(i);
			setApiKey("");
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
		<form onSubmit={save} className="form" aria-label="Pengaturan AI">
			<label className="choice">
				<input type="radio" name="aimode" checked={mode === "office"} onChange={() => setMode("office")} />
				<span><strong>Gateway kantor</strong>
					<small>{info.office.configured ? `${info.office.host} · ${info.office.reachable === false ? "Tidak terjangkau" : "Tersambung"}` : "Belum dikonfigurasi di server."}</small>
				</span>
			</label>
			<label className="choice">
				<input type="radio" name="aimode" checked={mode === "own"} onChange={() => setMode("own")} />
				<span><strong>Kunci API sendiri</strong><small>Layanan yang kompatibel dengan OpenAI.</small></span>
			</label>
			{mode === "own" && (
				<>
					<label>
						Base URL
						<input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.openai.com/v1" />
					</label>
					<label>
						Model
						<input value={model} onChange={(e) => setModel(e.target.value)} placeholder="gpt-..." />
					</label>
					<label>
						API key {info.own.keyLast4 ? <span className="muted small">(tersimpan, akhiran …{info.own.keyLast4})</span> : null}
						<input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={info.own.keyLast4 ? "biarkan kosong untuk tetap" : ""} />
					</label>
					{!info.secretKeyConfigured && <p className="notice warn small">SOLO_SECRET_KEY belum diisi di server: kunci tidak bisa disimpan.</p>}
				</>
			)}
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`} role={msg.ok ? "status" : "alert"}>{msg.text}</p>}
			<button className="btn primary" type="submit" disabled={busy}>
				{busy ? "Menyimpan…" : "Simpan pengaturan AI"}
			</button>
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
	useEffect(() => {
		void api<typeof me>("/auth/me").then(setMe).catch(() => {});
	}, []);
	const logout = async () => {
		await api("/auth/logout", { method: "POST" }).catch(() => {});
		socket.close();
		onLoggedOut();
	};
	return (
		<div className="grid settings-grid">
			<section className="card">
				<SectionHeading icon="lock" title="Keamanan akun Solo" />
				<div className="row between wrap settings-session">
					{me && <div><strong>{me.username}</strong><div className="small muted">Sesi berakhir {fmtTime(me.expiresAt)} atau setelah {me.idleMinutes} menit tanpa aktivitas.</div></div>}
					<button className="btn ghost" type="button" onClick={logout} data-testid="btn-logout"><Icon name="arrow" /> Keluar dari Solo</button>
				</div>
				<h3>Ganti password</h3>
				<PasswordForm />
			</section>
			<section className="card">
				<SectionHeading icon="live" title="Pantauan Discord" />
				<MonitorSettings refresh={() => void refresh(false)} />
			</section>
			<section className="card">
				<SectionHeading icon="settings" title="Layanan AI" />
				<AiForm refresh={() => void refresh(false)} />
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
