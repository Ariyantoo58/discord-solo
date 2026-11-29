import { useEffect, useState } from "react";
import { api, errorText } from "../api";
import { fmtTime } from "../format";
import type { AiInfo, BigServersInfo, Status } from "../types";
import { socket } from "../ws";

function PasswordForm() {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [again, setAgain] = useState("");
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (next !== again) return setMsg({ ok: false, text: "Password baru tidak sama." });
		try {
			await api("/auth/password", { method: "POST", body: { currentPassword: current, newPassword: next } });
			setCurrent("");
			setNext("");
			setAgain("");
			setMsg({ ok: true, text: "Password diganti. Sesi lain sudah ditutup." });
		} catch (err) {
			setMsg({ ok: false, text: errorText(err) });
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
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`}>{msg.text}</p>}
			<button className="btn" type="submit">
				Ganti password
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
	useEffect(() => {
		api<AiInfo>("/settings/ai").then((i) => {
			setInfo(i);
			setMode(i.mode);
			setBaseUrl(i.own.baseUrl || "");
			setModel(i.own.model || "");
		});
	}, []);
	const save = async (e: React.FormEvent) => {
		e.preventDefault();
		try {
			const i = await api<AiInfo>("/settings/ai", { method: "PUT", body: { mode, own: { baseUrl, model, ...(apiKey ? { apiKey } : {}) } } });
			setInfo(i);
			setApiKey("");
			setMsg({ ok: true, text: "Tersimpan." });
			refresh();
		} catch (err) {
			setMsg({ ok: false, text: errorText(err) });
		}
	};
	if (!info) return <p className="muted">Memuat...</p>;
	return (
		<form onSubmit={save} className="form" aria-label="Pengaturan AI">
			<label>
				<input type="radio" name="aimode" checked={mode === "office"} onChange={() => setMode("office")} /> Gateway kantor{" "}
				<span className="muted small">
					{info.office.configured
						? `(${info.office.host}${info.office.reachable === false ? ", sekarang tidak terjangkau" : ", tersambung"})`
						: "(belum diisi di server: AI_BASE_URL / AI_API_KEY)"}
				</span>
			</label>
			<label>
				<input type="radio" name="aimode" checked={mode === "own"} onChange={() => setMode("own")} /> Kunci API sendiri (OpenAI-compatible){" "}
				<span className="tag">beta</span>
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
			{msg && <p className={`notice ${msg.ok ? "ok" : "bad"}`}>{msg.text}</p>}
			<button className="btn" type="submit">
				Simpan AI
			</button>
		</form>
	);
}

function FilterCard() {
	const [info, setInfo] = useState<{ ok: boolean; version?: string; model?: string; effort?: string; textChars?: number; updatedAt?: string | null; firstLine?: string; error?: string } | null>(null);
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const load = () => api<typeof info>("/settings/filter").then(setInfo);
	useEffect(() => {
		void load();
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
				<p className="notice bad">{info?.error || "Memuat..."}</p>
			)}
			<label className="btn ghost file-btn">
				Ganti dengan file seed (JSON)…
				<input type="file" accept="application/json,.json" onChange={(e) => upload(e.target.files?.[0])} hidden />
			</label>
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
			<label>
				<input type="checkbox" checked={Boolean(big?.enabled)} disabled={busy || !big} onChange={(e) => toggle(e.target.checked)} data-testid="big-servers-toggle" />{" "}
				<span className="strong">Pantau server besar juga</span>
			</label>
			<p className="hint small" data-testid="big-servers-risk">
				Discord hanya mengirim pesan server besar (lebih dari {big ? big.threshold.toLocaleString("id-ID") : "75.000"} anggota) ke sesi yang membuka server itu. Jadi Solo
				membuka server besar satu per satu di tab Discord-nya, pelan-pelan seperti orang (jeda acak, paling banyak {big?.maxOpensPerHour ?? 30} kali per jam), lalu langsung
				kembali ke halaman DM. Risikonya: channel yang terbuka sebentar itu bisa ikut tertandai "sudah dibaca" di HP / PC lain, dan Discord melihat akun ini membuka
				server-server itu. Kalau dimatikan, Solo hanya membuka server besar yang punya channel dipantau (seperti versi 0.2.0); pesan server besar lainnya tidak masuk.
			</p>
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
		api<typeof me>("/auth/me").then(setMe);
	}, []);
	const logout = async () => {
		await api("/auth/logout", { method: "POST" }).catch(() => {});
		socket.close();
		onLoggedOut();
	};
	return (
		<div className="grid">
			<section className="card">
				<h2>Login app</h2>
				<p>
					Masuk sebagai <span className="strong">{me?.username}</span>. Sesi berakhir {fmtTime(me?.expiresAt)} atau setelah {me?.idleMinutes} menit tanpa aktivitas.
				</p>
				<button className="btn ghost" type="button" onClick={logout} data-testid="btn-logout">
					Keluar
				</button>
				<h3>Ganti password</h3>
				<PasswordForm />
			</section>
			<section className="card">
				<h2>Pantauan</h2>
				<MonitorSettings refresh={() => void refresh(false)} />
			</section>
			<section className="card">
				<h2>AI untuk leads</h2>
				<AiForm refresh={() => void refresh(false)} />
			</section>
			<section className="card">
				<h2>Filter lead</h2>
				<FilterCard />
			</section>
			<section className="card">
				<h2>Tentang</h2>
				<p className="muted small">
					{status?.app.name} {status?.app.version}. Satu akun Discord, satu pemilik. Hanya membaca: tidak ada fitur kirim (tab Discord-nya tetap klien Discord biasa: akun terlihat online, channel yang dibuka ditandai dibaca). Kirim ke Truck: segera (belum aktif).
				</p>
			</section>
		</div>
	);
}
