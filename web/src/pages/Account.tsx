import { api, errorMessage } from "../api";
import { LoginScreencast } from "../components/LoginScreencast";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { ago, bytes, clock, connectionLabel, fmtTime, num, STATE_LABEL, STATE_TONE } from "../format";
import { t, text, type LocalizedMessage } from "../i18n";
import type { Status } from "../types";
import { useEffect, useState } from "react";

interface HealthEvent {
	id: string;
	at: string;
	kind: string;
	detail: Record<string, unknown> | null;
}

/** B6: why Discord stopped the reads, in plain words. */
export function readerBlockText(block: { code: string; kind: string | null; discordCode: number | null } | null): string {
	if (!block) return "";
	if (block.code === "captcha_required") return t("Discord requested a CAPTCHA before allowing reads.", "Discord minta captcha untuk pembacaan data (tanda akun dicurigai).");
	if (block.code === "ip_rate_limited") return t("Discord or Cloudflare temporarily blocked the server's IP address after too many requests.", "Cloudflare / Discord memblokir sementara alamat internet server ini (terlalu banyak permintaan).");
	if (block.kind === "discord_40002") return t("Discord requested account verification (code 40002).", "Discord minta verifikasi akun (kode 40002).");
	if (block.kind === "discord_40001") return t("Discord refused account access (code 40001).", "Discord menolak akses akun (kode 40001).");
	if (block.kind === "discord_40003") return t("Discord restricted the account after DMs were opened too quickly (code 40003).", "Discord membatasi akun: membuka DM terlalu cepat (kode 40003).");
	if (block.kind === "non_json_403") return t("Discord or Cloudflare returned a block page.", "Discord / Cloudflare menolak akses (halaman blokir, bukan jawaban Discord biasa).");
	if (block.kind === "consecutive_403") return t("Discord refused access to several channels in a row.", "Discord menolak beberapa channel berturut-turut (tanda akun dibatasi).");
	return t("Discord refused account access ({0}).", "Discord menolak akses akun ({0}).", block.kind || block.code);
}

const EVENT_TEXT: Record<string, (d: Record<string, any>) => string> = {
	state: (d) => t("Status: {0}", "Status: {0}", text(STATE_LABEL[d.state]) || d.state),
	guild_lost: (d) => t("Server lost: {0} ({1})", "Server hilang: {0} ({1})", d.name || d.guildId, d.reason === "removed" ? t("left or removed", "dikeluarkan / keluar") : t("missing from the server list", "tidak ada lagi di daftar")),
	guild_unavailable: (d) => t("Server temporarily unavailable due to a Discord outage: {0}", "Server sementara tidak tersedia (gangguan Discord): {0}", d.guildId),
	account_restricted: (d) => t("Reads paused: {0}", "Pembacaan dihentikan: {0}", readerBlockText(d as never)),
	reader_unblocked: () => t("The owner resumed reads.", "Pembacaan diizinkan lagi oleh pemilik."),
	storage: (d) =>
		d.state === "ok"
			? t("Storage recovered. All incoming messages are being saved.", "Penyimpanan normal lagi: semua pesan disimpan.")
			: d.state === "stop"
				? t("Disk space is critically low. Storage is paused.", "Disk hampir penuh: pesan baru tidak disimpan.")
				: t("Storage paused for unwatched channels ({0}).", "Penyimpanan dijeda ({0}): pesan channel yang tidak dipantau tidak disimpan.", d.reason === "db_cap" ? t("database limit reached", "database melewati batas") : t("low disk space", "disk menipis")),
};

/** R1: storage use + the storage guard (store-all must never fill the disk silently). */
function StorageCard({ status }: { status: Status }) {
	const s = status.storage;
	const m = status.monitor;
	if (!s) return null;
	return (
		<section className="card" data-testid="storage-card">
			<SectionHeading icon="storage" title={t("Storage", "Penyimpanan")} />
			{s.state !== "ok" && (
				<p className="notice bad" data-testid="storage-state">
					{s.state === "stop"
						? t("Server disk space is critically low. New messages still appear in Live. Free up disk space to resume saving them.", "Disk server hampir penuh: pesan baru TIDAK disimpan (masih tampil di Live). Kosongkan disk (hapus export lama) supaya penyimpanan jalan lagi.")
						: s.reason === "db_cap"
							? t("The database exceeded {0}. Solo is saving DMs and watched channels only.", "Database melewati batas {0}: pesan dari channel server yang tidak dipantau tidak disimpan dulu. DM dan channel dipantau tetap disimpan.", bytes(s.limits.maxDbBytes))
							: t("Only {0} of disk space remains. Solo is saving DMs and watched channels only.", "Ruang disk tinggal {0}: pesan dari channel server yang tidak dipantau tidak disimpan dulu. DM dan channel dipantau tetap disimpan.", bytes(s.freeBytes))}
					{s.skipped ? t(" Messages waiting to be saved: {0}.", " {0} pesan belum tersimpan sejak itu.", num(s.skipped)) : ""}
				</p>
			)}
			<dl className="kv" data-testid="storage">
				<dt>{t("Mode", "Mode")}</dt>
				<dd>{m?.storeAll !== false ? t("Save all incoming messages", "semua pesan masuk disimpan") : t("Save DMs and watched channels", "hanya DM + channel dipantau")}</dd>
				<dt>Database</dt>
				<dd data-testid="storage-db">
					{bytes(s.dbBytes)}
					{s.limits.maxDbBytes ? t(" (limit: {0})", " (batas {0})", bytes(s.limits.maxDbBytes)) : ""}
				</dd>
				<dt>{t("Messages", "Pesan")}</dt>
				<dd>
					{num(s.messages)} ({bytes(s.messageBytes)})
				</dd>
				<dt>{t("Files and images", "File & gambar")}</dt>
				<dd>
					{num(s.mediaFiles)}{t(" files (", " file (")}{bytes(s.mediaBytes)})
				</dd>
				<dt>{t("Export files", "File export")}</dt>
				<dd>{bytes(s.exportBytes)}</dd>
				<dt>{t("Server disk", "Disk server")}</dt>
				<dd data-testid="storage-free">
					{bytes(s.freeBytes)}{t(" free", " kosong")}{s.totalBytes ? t(" of {0}", " dari {0}", bytes(s.totalBytes)) : ""}{t(" · pause below ", " · dijeda di bawah ")}{bytes(s.limits.pauseFreeBytes)}{t(", stop below", ", berhenti di bawah")}{" "}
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
			<SectionHeading icon="live" title={t("Monitoring status", "Status pantauan")} />
			<dl className="kv">
				<dt>{t("Large servers", "Server besar")}</dt>
				<dd data-testid="big-servers">
					{big
						? big.enabled
							? t("{0} of {1} open · {2}/{3} opened per hour", "{0} dari {1} terbuka · dibuka {2}/{3} per jam", big.subscribed, big.targets, big.opensLastHour, big.maxOpensPerHour)
							: t("Off (servers with watched channels only: {0} of {1})", "mati (hanya yang punya channel dipantau: {0} dari {1})", big.subscribed, big.targets)
						: "-"}
				</dd>
				<dt>{t("Catch-up", "Penyusulan")}</dt>
				<dd data-testid="catchup">
					{c
						? `${c.pending ? t("Channels waiting: {0}", "{0} channel menunggu", num(c.pending)) : t("Up to date", "tidak ada yang tertinggal")}${c.fetched_24h ? t(" · Messages recovered in 24 hours: {0}", " · {0} pesan tersusul (24 jam)", num(c.fetched_24h)) : ""}${
								c.pausedUntil ? t(" · read limit pause until {0}", " · jeda batas baca sampai {0}", clock(c.pausedUntil)) : ""
							}${
								c.pending && c.waitingFor === "storage"
									? t(" · waiting for disk space", " · menunggu ruang penyimpanan")
									: c.pending && c.waitingFor === "low_share"
										? t(" · unwatched channels are waiting for reads", " · channel yang tidak dipantau menunggu jatah baca")
										: ""
							}`
						: "-"}
				</dd>
				<dt>{t("New threads", "Thread baru")}</dt>
				<dd>{m.threads ? t("Identified: {0}{1}", "{0} dikenali{1}", num(m.threads.resolved), m.threads.pending ? t(", pending: {0}", ", {0} menunggu", m.threads.pending) : "") : "-"}</dd>
				<dt>{t("Discord read limits", "Batas baca Discord")}</dt>
				<dd data-testid="read-budget">
					{budget
						? t("{0}/{1} per hour · {2}/{3} per 24 hours{4}", "{0}/{1} per jam · {2}/{3} per 24 jam{4}", num(budget.hour), num(budget.perHour), num(budget.day), num(budget.perDay), budget.monitor ? t(" (monitoring: {0}/{1} per hour)", " (pantauan {0}/{1} per jam)", num(budget.monitor.hour), num(budget.monitor.perHour)) : "")
						: "-"}
				</dd>
			</dl>
		</section>
	);
}

export function AccountPage({ status, refresh }: { status: Status | null; refresh: (bg?: boolean) => Promise<void> }) {
	const [showLogin, setShowLogin] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<LocalizedMessage | null>(null);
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
			setError(errorMessage(e));
		} finally {
			setBusy(false);
		}
	};

	if (!status) return <p className="muted" role="status">{t("Loading account status…", "Memuat status akun…")}</p>;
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
				<section className="card account-alert" data-testid="reader-block" aria-label={t("Discord reads paused", "Pembacaan Discord dijeda")}>
					<span className="icon-tile"><Icon name="alert" /></span>
					<div>
						<h2>{t("Discord reads paused", "Pembacaan Discord dijeda")}</h2>
						<p>{readerBlockText(block)}{t(" Exports and catch-up are waiting. Live monitoring is still running.", " Export dan penyusulan pesan akan menunggu. Pantauan live tetap berjalan.")}</p>
						<p className="small">{t("Complete the verification Discord asks for before resuming.", "Selesaikan verifikasi yang diminta di Discord sebelum melanjutkan.")}</p>
						<button className="btn" type="button" disabled={busy} onClick={() => act("/discord/reader/unblock")} data-testid="btn-unblock">
							{t("I've checked, resume reads", "Sudah saya cek, lanjutkan pembacaan")}
						</button>
					</div>
				</section>
			)}
			<section className="card account-primary">
				<SectionHeading icon="account" title={t("Account connection", "Koneksi akun")} />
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
					<p className="muted">{t("No Discord account connected.", "Belum ada akun Discord yang tersambung.")}</p>
				)}
				<div className="row gap wrap account-status">
					<span className={`pill ${STATE_TONE[c.state] || "idle"}`} data-testid="account-state" data-state={c.state}>
						<span className="dot" />{connectionLabel(c)}
					</span>
					{acc.lastLoginAt && <span className="muted small">{t("Last sign-in ", "Login terakhir ")}{fmtTime(acc.lastLoginAt)}</span>}
				</div>
				{c.state === "login_required" && <p className="notice bad">{t("Your Discord session expired. Select Sign in again.", "Sesi Discord habis. Klik Login ulang.")}</p>}
				{c.state === "wrong_account" && c.wrongAccount && (
					<p className="notice bad">
						{t("Chrome signed in with a different account (ID ", "Browser login sebagai akun lain (id ")}{c.wrongAccount.actual}{t("). This Solo instance is linked to ID ", "); app ini milik id ")}{c.wrongAccount.expected}{t(". Sign in again with the linked account.", ". Login ulang dengan akun yang sama.")}
					</p>
				)}
				{c.state === "offline" && (
					<p className="notice warn" data-testid="offline-notice">
						{t("This server cannot reach Discord (network or Discord outage", "Discord tidak terjangkau dari server ini (internet atau Discord sedang putus")}
						{g?.offlineSince ? t(" since {0}", " sejak {0}", clock(g.offlineSince)) : ""}{t("). Monitoring retries automatically", "). Pantauan mencoba lagi sendiri")}
						{g?.nextProbeAt ? t(", next at {0}", ", berikutnya {0}", clock(g.nextProbeAt)) : ""}{t(". Solo catches up on missed messages once connected.", "; begitu tersambung, pesan yang terlewat disusul.")}
					</p>
				)}
				{c.state === "error" && (
					<p className="notice bad" data-testid="error-notice">
						{t("Monitoring failed", "Pantauan gagal")}{c.lastError ? ` (${c.lastError})` : ""}.
						{wantsRunning && c.retry
							? t(" Retrying at {0} (attempt {1}). You can also select Retry now.", " Dicoba lagi otomatis pukul {0} (percobaan ke-{1}), atau klik Coba sekarang.", clock(c.retry.at), c.retry.attempt)
							: wantsRunning
								? t(" Select Retry now to try again.", " Klik Coba sekarang untuk mencoba lagi.")
								: t(" Select Start monitoring to try again.", " Klik Mulai pantau untuk mencoba lagi.")}
					</p>
				)}
				{error && <p className="notice bad" role="alert">{text(error)}</p>}
				<div className="row gap wrap account-actions">
					{connected && <a className="btn primary" href="#/live"><Icon name="live" />{t(" Open live feed ", " Buka pantauan ")}<Icon name="arrow" /></a>}
					<button className={`btn ${needsLogin ? "primary" : ""}`} type="button" onClick={() => setShowLogin(true)} disabled={busy || c.state === "logging_in"} data-testid="btn-login">
						{acc.discordUserId ? t("Sign in again", "Login ulang") : t("Connect Discord account", "Hubungkan akun Discord")}
					</button>
					{acc.discordUserId && !wantsRunning && (
						<button className={`btn ${needsLogin ? "" : "primary"}`} type="button" onClick={() => act("/discord/realtime/start")} disabled={busy} data-testid="btn-start">
							{t("Start monitoring", "Mulai pantau")}
						</button>
					)}
					{acc.discordUserId && waiting && (
						<button className="btn" type="button" onClick={() => act("/discord/realtime/retry")} disabled={busy} data-testid="btn-retry">
							{t("Retry now", "Coba sekarang")}
						</button>
					)}
					{wantsRunning && (
						<button className="btn ghost" type="button" onClick={() => act("/discord/realtime/stop")} disabled={busy} data-testid="btn-stop">
							{t("Stop monitoring", "Hentikan pantauan")}
						</button>
					)}
				</div>
			</section>

			<section className="card account-overview">
				<SectionHeading icon="chat" title={t("Data summary", "Ringkasan data")} />
				<dl className="account-metrics">
					<div><dt>{t("Saved messages", "Pesan tersimpan")}</dt><dd>{num(status.counts.messages)}</dd></div>
					<div><dt>{t("Servers", "Server")}</dt><dd data-testid="guild-count">{num(status.counts.guilds)}{status.counts.guilds_lost ? <small>{num(status.counts.guilds_lost)}{t(" lost", " hilang")}</small> : null}</dd></div>
					<div><dt>{t("Channels", "Channel")}</dt><dd>{num(status.counts.channels)}</dd></div>
					<div><dt>{t("DM conversations", "Percakapan DM")}</dt><dd>{num(status.counts.dms)}{status.counts.dm_requests ? <small>{num(status.counts.dm_requests)}{t(" message requests", " permintaan pesan")}</small> : null}</dd></div>
				</dl>
			</section>

			<section className="card">
				<SectionHeading icon="check" title={t("Connection health", "Kondisi koneksi")} />
				<dl className="kv" data-testid="health">
					<dt>{t("Discord connection", "Koneksi Discord")}</dt>
					<dd>{g ? (g.healthy ? t("Healthy", "sehat") : g.phase === "offline" ? t("Offline", "terputus") : g.phase) : "-"}</dd>
					<dt>{t("Connected since", "Tersambung sejak")}</dt>
					<dd>{g?.lastConnectedAt ? fmtTime(g.lastConnectedAt) : "-"}</dd>
					<dt>{t("Last activity", "Aktivitas terakhir")}</dt>
					<dd data-testid="last-event">{status.lastEventAt ? ago(status.lastEventAt) : g?.lastDispatchAt ? ago(g.lastDispatchAt) : "-"}</dd>
					<dt>{t("Friends", "Teman")}</dt>
					<dd>{status.counts.friends}</dd>
					<dt>{t("Messages recovered", "Pesan yang disusul")}</dt>
					<dd>
						{status.backfill.runs ? t("Recovered: {0} ({1})", "{0} pesan tersusul ({1})", status.backfill.stored, ago(status.backfill.lastAt)) : "-"}
					</dd>
				</dl>
				{g && <details className="technical-details">
					<summary>{t("Technical connection details", "Detail teknis koneksi")}</summary>
					<dl className="kv">
						<dt>READY / RESUMED</dt>
						<dd>{g.readies} / {g.resumes}{g.lastReadyAt ? ` (READY ${ago(g.lastReadyAt)})` : ""}</dd>
						<dt>{t("Disconnects / reloads / recreates", "Putus / muat ulang / buat ulang")}</dt>
						<dd>{g.disconnects} / {g.reloads} / {g.recreates}</dd>
						<dt>{t("Internet outages", "Internet putus")}</dt>
						<dd>{g.outages || 0}{t(" times", " kali")}</dd>
					</dl>
				</details>}
				{connected && g && !g.hasClientHeaders && <p className="notice warn small">{t("History reads are waiting for Discord client headers.", "Header klien belum tertangkap (pembacaan riwayat menunggu).")}</p>}
			</section>

			<StorageCard status={status} />
			<MonitorCard status={status} />

			<section className="card">
				<SectionHeading icon="server" title={t("Lost servers", "Server yang hilang")} />
				{status.lostGuilds.length === 0 ? (
					<p className="muted">{t("All servers are still available.", "Semua server masih terdaftar.")}</p>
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
				<SectionHeading icon="clock" title={t("Connection history", "Riwayat koneksi")} />
				{events.length === 0 && <EmptyState icon="clock" title={t("No connection activity yet", "Belum ada aktivitas koneksi")} />}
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
