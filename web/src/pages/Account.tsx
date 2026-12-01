import { useEffect, useState } from "react";
import { api, errorText } from "../api";
import { LoginScreencast } from "../components/LoginScreencast";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { ago, bytes, clock, connectionLabel, fmtTime, num, STATE_LABEL, STATE_TONE } from "../format";
import type { Status } from "../types";

interface HealthEvent {
	id: string;
	at: string;
	kind: string;
	detail: Record<string, unknown> | null;
}

/** B6: why Discord stopped the reads, in plain words. */
export function readerBlockText(block: { code: string; kind: string | null; discordCode: number | null } | null): string {
	if (!block) return "";
	if (block.code === "captcha_required") return "Discord minta captcha untuk pembacaan data (tanda akun dicurigai).";
	if (block.code === "ip_rate_limited") return "Cloudflare / Discord memblokir sementara alamat internet server ini (terlalu banyak permintaan).";
	if (block.kind === "discord_40002") return "Discord minta verifikasi akun (kode 40002).";
	if (block.kind === "discord_40001") return "Discord menolak akses akun (kode 40001).";
	if (block.kind === "discord_40003") return "Discord membatasi akun: membuka DM terlalu cepat (kode 40003).";
	if (block.kind === "non_json_403") return "Discord / Cloudflare menolak akses (halaman blokir, bukan jawaban Discord biasa).";
	if (block.kind === "consecutive_403") return "Discord menolak beberapa channel berturut-turut (tanda akun dibatasi).";
	return `Discord menolak akses akun (${block.kind || block.code}).`;
}

const EVENT_TEXT: Record<string, (d: Record<string, any>) => string> = {
	state: (d) => `Status: ${STATE_LABEL[d.state] || d.state}`,
	guild_lost: (d) => `Server hilang: ${d.name || d.guildId} (${d.reason === "removed" ? "dikeluarkan / keluar" : "tidak ada lagi di daftar"})`,
	guild_unavailable: (d) => `Server sementara tidak tersedia (gangguan Discord): ${d.guildId}`,
	account_restricted: (d) => `Pembacaan dihentikan: ${readerBlockText(d as never)}`,
	reader_unblocked: () => "Pembacaan diizinkan lagi oleh pemilik.",
	storage: (d) =>
		d.state === "ok"
			? "Penyimpanan normal lagi: semua pesan disimpan."
			: d.state === "stop"
				? "Disk hampir penuh: pesan baru tidak disimpan."
				: `Penyimpanan dijeda (${d.reason === "db_cap" ? "database melewati batas" : "disk menipis"}): pesan channel yang tidak dipantau tidak disimpan.`,
};

/** R1: storage use + the storage guard (store-all must never fill the disk silently). */
function StorageCard({ status }: { status: Status }) {
	const s = status.storage;
	const m = status.monitor;
	if (!s) return null;
	return (
		<section className="card" data-testid="storage-card">
			<SectionHeading icon="storage" title="Penyimpanan" />
			{s.state !== "ok" && (
				<p className="notice bad" data-testid="storage-state">
					{s.state === "stop"
						? "Disk server hampir penuh: pesan baru TIDAK disimpan (masih tampil di Live). Kosongkan disk (hapus export lama) supaya penyimpanan jalan lagi."
						: s.reason === "db_cap"
							? `Database melewati batas ${bytes(s.limits.maxDbBytes)}: pesan dari channel server yang tidak dipantau tidak disimpan dulu. DM dan channel dipantau tetap disimpan.`
							: `Ruang disk tinggal ${bytes(s.freeBytes)}: pesan dari channel server yang tidak dipantau tidak disimpan dulu. DM dan channel dipantau tetap disimpan.`}
					{s.skipped ? ` ${num(s.skipped)} pesan belum tersimpan sejak itu.` : ""}
				</p>
			)}
			<dl className="kv" data-testid="storage">
				<dt>Mode</dt>
				<dd>{m?.storeAll !== false ? "semua pesan masuk disimpan" : "hanya DM + channel dipantau"}</dd>
				<dt>Database</dt>
				<dd data-testid="storage-db">
					{bytes(s.dbBytes)}
					{s.limits.maxDbBytes ? ` (batas ${bytes(s.limits.maxDbBytes)})` : ""}
				</dd>
				<dt>Pesan</dt>
				<dd>
					{num(s.messages)} ({bytes(s.messageBytes)})
				</dd>
				<dt>File & gambar</dt>
				<dd>
					{num(s.mediaFiles)} file ({bytes(s.mediaBytes)})
				</dd>
				<dt>File export</dt>
				<dd>{bytes(s.exportBytes)}</dd>
				<dt>Disk server</dt>
				<dd data-testid="storage-free">
					{bytes(s.freeBytes)} kosong{s.totalBytes ? ` dari ${bytes(s.totalBytes)}` : ""} · dijeda di bawah {bytes(s.limits.pauseFreeBytes)}, berhenti di bawah{" "}
					{bytes(s.limits.stopFreeBytes)}
				</dd>
			</dl>
		</section>
	);
}

/** R1: what the live monitor is doing (big servers, catch-up, unknown threads, the read caps). */
function MonitorCard({ status }: { status: Status }) {
	const m = status.monitor;
	if (!m) return null;
	const big = m.bigServers;
	const c = m.catchup;
	const budget = status.readBudget;
	return (
		<section className="card" data-testid="monitor-card">
			<SectionHeading icon="live" title="Status pantauan" />
			<dl className="kv">
				<dt>Server besar</dt>
				<dd data-testid="big-servers">
					{big
						? big.enabled
							? `${big.subscribed} dari ${big.targets} terbuka · dibuka ${big.opensLastHour}/${big.maxOpensPerHour} per jam`
							: `mati (hanya yang punya channel dipantau: ${big.subscribed} dari ${big.targets})`
						: "-"}
				</dd>
				<dt>Penyusulan</dt>
				<dd data-testid="catchup">
					{c
						? `${c.pending ? `${num(c.pending)} channel menunggu` : "tidak ada yang tertinggal"}${c.fetched_24h ? ` · ${num(c.fetched_24h)} pesan tersusul (24 jam)` : ""}${
								c.pausedUntil ? ` · jeda batas baca sampai ${clock(c.pausedUntil)}` : ""
							}${
								c.pending && c.waitingFor === "storage"
									? " · menunggu ruang penyimpanan"
									: c.pending && c.waitingFor === "low_share"
										? " · channel yang tidak dipantau menunggu jatah baca"
										: ""
							}`
						: "-"}
				</dd>
				<dt>Thread baru</dt>
				<dd>{m.threads ? `${num(m.threads.resolved)} dikenali${m.threads.pending ? `, ${m.threads.pending} menunggu` : ""}` : "-"}</dd>
				<dt>Batas baca Discord</dt>
				<dd data-testid="read-budget">
					{budget
						? `${num(budget.hour)}/${num(budget.perHour)} per jam · ${num(budget.day)}/${num(budget.perDay)} per 24 jam${
								budget.monitor ? ` (pantauan ${num(budget.monitor.hour)}/${num(budget.monitor.perHour)} per jam)` : ""
							}`
						: "-"}
				</dd>
			</dl>
		</section>
	);
}

export function AccountPage({ status, refresh }: { status: Status | null; refresh: (bg?: boolean) => Promise<void> }) {
	const [showLogin, setShowLogin] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [events, setEvents] = useState<HealthEvent[]>([]);

	const loadEvents = (background = true) =>
		api<HealthEvent[]>("/health/events?limit=30", { background })
			.then(setEvents)
			.catch(() => {});

	useEffect(() => {
		void loadEvents(false);
	}, []);
	useEffect(() => {
		void loadEvents();
	}, [status?.connection.state, status?.readerBlock?.at]);

	const act = async (path: string) => {
		setBusy(true);
		setError(null);
		try {
			await api(path, { method: "POST" });
			await refresh(false);
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};

	if (!status) return <p className="muted" role="status">Memuat status akun…</p>;
	const c = status.connection;
	const g = c.gateway;
	const acc = status.account;
	const connected = c.state === "connected";
	const wantsRunning = c.desired === "running";
	const waiting = wantsRunning && (c.state === "offline" || c.state === "error");
	const needsLogin = !acc.discordUserId || c.state === "login_required" || c.state === "wrong_account";
	const block = status.readerBlock;

	return (
		<div className="grid account-grid">
			{block && (
				<section className="card account-alert" data-testid="reader-block" aria-label="Pembacaan Discord dijeda">
					<span className="icon-tile"><Icon name="alert" /></span>
					<div>
						<h2>Pembacaan Discord dijeda</h2>
						<p>{readerBlockText(block)} Export dan penyusulan pesan akan menunggu. Pantauan live tetap berjalan.</p>
						<p className="small">Selesaikan verifikasi yang diminta di Discord sebelum melanjutkan.</p>
						<button className="btn" type="button" disabled={busy} onClick={() => act("/discord/reader/unblock")} data-testid="btn-unblock">
							Sudah saya cek, lanjutkan pembacaan
						</button>
					</div>
				</section>
			)}
			<section className="card account-primary">
				<SectionHeading icon="account" title="Koneksi akun" />
				{acc.discordUserId ? (
					<div className="account-row">
						<div className="avatar-fallback" aria-hidden="true">
							{(acc.globalName || acc.username || "?").slice(0, 1).toUpperCase()}
						</div>
						<div>
							<div className="account-name" data-testid="account-name">
								{acc.globalName || acc.username}
							</div>
							<div className="muted small">@{acc.username} · ID {acc.discordUserId}</div>
						</div>
					</div>
				) : (
					<p className="muted">Belum ada akun Discord yang tersambung.</p>
				)}
				<div className="row gap wrap account-status">
					<span className={`pill ${STATE_TONE[c.state] || "idle"}`} data-testid="account-state" data-state={c.state}>
						<span className="dot" />{connectionLabel(c)}
					</span>
					{acc.lastLoginAt && <span className="muted small">Login terakhir {fmtTime(acc.lastLoginAt)}</span>}
				</div>
				{c.state === "login_required" && <p className="notice bad">Sesi Discord habis. Klik Login ulang.</p>}
				{c.state === "wrong_account" && c.wrongAccount && (
					<p className="notice bad">
						Browser login sebagai akun lain (id {c.wrongAccount.actual}); app ini milik id {c.wrongAccount.expected}. Login ulang dengan akun yang sama.
					</p>
				)}
				{c.state === "offline" && (
					<p className="notice warn" data-testid="offline-notice">
						Discord tidak terjangkau dari server ini (internet atau Discord sedang putus
						{g?.offlineSince ? ` sejak ${clock(g.offlineSince)}` : ""}). Pantauan mencoba lagi sendiri
						{g?.nextProbeAt ? `, berikutnya ${clock(g.nextProbeAt)}` : ""}; begitu tersambung, pesan yang terlewat disusul.
					</p>
				)}
				{c.state === "error" && (
					<p className="notice bad" data-testid="error-notice">
						Pantauan gagal{c.lastError ? ` (${c.lastError})` : ""}.
						{wantsRunning && c.retry
							? ` Dicoba lagi otomatis pukul ${clock(c.retry.at)} (percobaan ke-${c.retry.attempt}), atau klik Coba sekarang.`
							: wantsRunning
								? " Klik Coba sekarang untuk mencoba lagi."
								: " Klik Mulai pantau untuk mencoba lagi."}
					</p>
				)}
				{error && <p className="notice bad" role="alert">{error}</p>}
				<div className="row gap wrap account-actions">
					{connected && <a className="btn primary" href="#/live"><Icon name="live" /> Buka pantauan <Icon name="arrow" /></a>}
					<button className={`btn ${needsLogin ? "primary" : ""}`} type="button" onClick={() => setShowLogin(true)} disabled={busy || c.state === "logging_in"} data-testid="btn-login">
						{acc.discordUserId ? "Login ulang" : "Hubungkan akun Discord"}
					</button>
					{acc.discordUserId && !wantsRunning && (
						<button className={`btn ${needsLogin ? "" : "primary"}`} type="button" onClick={() => act("/discord/realtime/start")} disabled={busy} data-testid="btn-start">
							Mulai pantau
						</button>
					)}
					{acc.discordUserId && waiting && (
						<button className="btn" type="button" onClick={() => act("/discord/realtime/retry")} disabled={busy} data-testid="btn-retry">
							Coba sekarang
						</button>
					)}
					{wantsRunning && (
						<button className="btn ghost" type="button" onClick={() => act("/discord/realtime/stop")} disabled={busy} data-testid="btn-stop">
							Hentikan pantauan
						</button>
					)}
				</div>
			</section>

			<section className="card account-overview">
				<SectionHeading icon="chat" title="Ringkasan data" />
				<dl className="account-metrics">
					<div><dt>Pesan tersimpan</dt><dd>{num(status.counts.messages)}</dd></div>
					<div><dt>Server</dt><dd data-testid="guild-count">{num(status.counts.guilds)}{status.counts.guilds_lost ? <small>{num(status.counts.guilds_lost)} hilang</small> : null}</dd></div>
					<div><dt>Channel</dt><dd>{num(status.counts.channels)}</dd></div>
					<div><dt>Percakapan DM</dt><dd>{num(status.counts.dms)}{status.counts.dm_requests ? <small>{num(status.counts.dm_requests)} permintaan pesan</small> : null}</dd></div>
				</dl>
			</section>

			<section className="card">
				<SectionHeading icon="check" title="Kondisi koneksi" />
				<dl className="kv" data-testid="health">
					<dt>Koneksi Discord</dt>
					<dd>{g ? (g.healthy ? "sehat" : g.phase === "offline" ? "terputus" : g.phase) : "-"}</dd>
					<dt>Tersambung sejak</dt>
					<dd>{g?.lastConnectedAt ? fmtTime(g.lastConnectedAt) : "-"}</dd>
					<dt>Aktivitas terakhir</dt>
					<dd data-testid="last-event">{status.lastEventAt ? ago(status.lastEventAt) : g?.lastDispatchAt ? ago(g.lastDispatchAt) : "-"}</dd>
					<dt>Teman</dt>
					<dd>{status.counts.friends}</dd>
					<dt>Pesan yang disusul</dt>
					<dd>
						{status.backfill.runs ? `${status.backfill.stored} pesan tersusul (${ago(status.backfill.lastAt)})` : "-"}
					</dd>
				</dl>
				{g && <details className="technical-details">
					<summary>Detail teknis koneksi</summary>
					<dl className="kv">
						<dt>READY / RESUMED</dt>
						<dd>{g.readies} / {g.resumes}{g.lastReadyAt ? ` (READY ${ago(g.lastReadyAt)})` : ""}</dd>
						<dt>Putus / muat ulang / buat ulang</dt>
						<dd>{g.disconnects} / {g.reloads} / {g.recreates}</dd>
						<dt>Internet putus</dt>
						<dd>{g.outages || 0} kali</dd>
					</dl>
				</details>}
				{connected && g && !g.hasClientHeaders && <p className="notice warn small">Header klien belum tertangkap (pembacaan riwayat menunggu).</p>}
			</section>

			<StorageCard status={status} />
			<MonitorCard status={status} />

			<section className="card">
				<SectionHeading icon="server" title="Server yang hilang" />
				{status.lostGuilds.length === 0 ? (
					<p className="muted">Semua server masih terdaftar.</p>
				) : (
					<ul className="list" data-testid="lost-guilds">
						{status.lostGuilds.map((g) => (
							<li key={g.id}>
								<span className="strong">{g.name || g.id}</span> <span className="muted small">{fmtTime(g.lost_at)}</span>
							</li>
						))}
					</ul>
				)}
			</section>

			<section className="card account-history">
				<SectionHeading icon="clock" title="Riwayat koneksi" />
				{events.length === 0 && <EmptyState icon="clock" title="Belum ada aktivitas koneksi" />}
				<ul className="list health-events small" data-testid="health-events">
					{events.map((ev) => (
						<li key={ev.id}>
							<span className="muted">{fmtTime(ev.at)}</span> {EVENT_TEXT[ev.kind]?.(ev.detail || {}) || ev.kind}
						</li>
					))}
				</ul>
			</section>

			{showLogin && (
				<LoginScreencast
					onClose={() => {
						setShowLogin(false);
						void refresh(false);
					}}
				/>
			)}
		</div>
	);
}
