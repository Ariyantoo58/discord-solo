import { ApiError, api, errorMessage } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { bytes, clock, duration, fmtTime, num } from "../format";
import { locale, message, t, text, type LocalizedMessage } from "../i18n";
import type { ExportEstimate, ExportJob, Status, Structure } from "../types";
import { socket } from "../ws";
import { readerBlockText } from "./Account";
import { useCallback, useEffect, useRef, useState } from "react";

const PHASE_TEXT: Record<string, LocalizedMessage> = {
	snapshot: message("Preparing the channel list", "Menyiapkan daftar channel"),
	threads: message("Finding threads and forum posts", "Mencari thread & post forum"),
	messages: message("Reading messages", "Mengambil pesan"),
	media: message("Downloading files and images", "Mengunduh file & gambar"),
	build: message("Building the ZIP", "Menyusun ZIP"),
	done: message("Complete", "Selesai"),
	failed: message("Failed", "Gagal"),
	cancelled: message("Canceled", "Dibatalkan"),
};

const STATUS_TEXT: Record<string, LocalizedMessage> = {
	queued: message("Queued", "Antri"),
	running: message("Running", "Berjalan"),
	done: message("Complete", "Selesai"),
	failed: message("Failed", "Gagal"),
	cancelled: message("Canceled", "Dibatalkan"),
};

const ERROR_TEXT: Record<string, LocalizedMessage> = {
	account_not_connected: message("No Discord account connected.", "Belum ada akun Discord yang tersambung."),
	discord_not_connected: message("Discord is disconnected. Sign in to Discord and try again.", "Discord tidak tersambung (login ulang lalu jalankan lagi)."),
	disk_full: message("The server is low on disk space.", "Ruang disk server kurang."),
	unauthorized: message("Your Discord session expired. Sign in again under Account, then select Resume.", "Sesi Discord habis. Login ulang di tab Akun, lalu klik Lanjutkan."),
	history_incomplete: message("Some conversation histories are incomplete. Select Resume to try again.", "Riwayat beberapa percakapan belum lengkap. Klik Lanjutkan untuk mencoba lagi."),
	threads_incomplete: message("Some thread lists are incomplete. Select Resume to check the remaining lists.", "Pencarian beberapa daftar thread belum lengkap. Klik Lanjutkan untuk memeriksa daftar yang tersisa."),
	account_restricted: message("Discord refused account access, so Solo stopped the export.", "Discord menolak akses akun, export dihentikan supaya akun tidak makin dicurigai."),
	captcha_required: message("Discord requested a CAPTCHA, so Solo stopped the export.", "Discord minta captcha, export dihentikan."),
	ip_rate_limited: message("Discord or Cloudflare temporarily blocked this server's IP address, so Solo stopped the export.", "Alamat internet server ini diblokir sementara oleh Discord / Cloudflare, export dihentikan."),
};

// B6: above this many Discord calls (at least), or a window longer than this many days / with no start, the owner
// confirms the export explicitly (the server asks the same above 1000 calls / 90 days).
const CONFIRM_ABOVE_CALLS = 300;
const CONFIRM_ABOVE_DAYS = 90;
const formatDate = (date: string) => new Date(`${date}T00:00:00`).toLocaleDateString(locale(), { dateStyle: "medium" });

const SCOPES = [
	{ id: "latest", name: message("Latest 50 messages", "50 pesan terakhir"), detail: message("Up to 50 recent messages per conversation.", "Hingga 50 pesan terbaru per percakapan.") },
	{ id: "recent", name: message("Recent days", "Beberapa hari terakhir"), detail: message("Choose how many days to include.", "Atur jumlah hari yang ingin disimpan.") },
	{ id: "range", name: message("Date range", "Rentang tanggal"), detail: message("Enter a start date, an end date, or both.", "Isi tanggal mulai, akhir, atau keduanya.") },
	{ id: "all", name: message("Full history", "Semua riwayat"), detail: message("Starts at the beginning, subject to the limit for server text channels.", "Dari awal, sesuai batas per channel teks server.") },
] as const;

function percent(job: ExportJob) {
	const p = job.progress || {};
	if (job.status === "done") return 100;
	const phase = p.phase || job.phase || "snapshot";
	if (phase === "snapshot") return 2;
	if (phase === "threads") return 5 + 10 * ((p.threadParentsDone || 0) / Math.max(1, p.threadParents || 1));
	if (phase === "messages") return 15 + 60 * ((p.channelsDone || 0) / Math.max(1, p.channelsTotal || 1));
	if (phase === "media") {
		const media = p.media;
		const settled = media ? media.done + media.failed + media.tooLarge + media.blocked : 0;
		return 80 + (media?.pending === undefined ? 0 : 5 * settled / Math.max(1, settled + media.pending));
	}
	if (phase === "build") return 85 + 14 * ((p.build?.chunksDone || 0) / Math.max(1, p.build?.chunksTotal || 1));
	return 0;
}

function describeOptions(o: ExportJob["options"]) {
	if (o.preset === "everything") return t("Export all{0}{1}", "Export semua{0}{1}", o.includeRequests ? t(" (includes message requests and spam)", " (termasuk permintaan pesan & spam)") : "", o.includeMedia === false ? t(" · no media", " · tanpa media") : "");
	const range =
		o.scope === "latest"
			? t("Latest 50 messages per conversation", "50 pesan terbaru per percakapan")
			: o.scope === "all"
			? t("full history", "semua riwayat")
			: o.scope === "recent" || (o.days && !o.to)
				? t("Last {0} days", "{0} hari terakhir", o.days || "?")
				: o.from || o.to
					? t("{0} to {1}", "rentang {0} s/d {1}", o.from?.slice(0, 10) || t("beginning", "awal"), o.to?.slice(0, 10) || t("now", "sekarang"))
					: t("full history", "semua riwayat");
	const servers =
		o.servers === "all" || (!o.servers && !Array.isArray(o.guildIds))
			? t("all servers", "semua server")
			: Array.isArray(o.guildIds) && o.guildIds.length
				? t("Servers: {0}", "{0} server", o.guildIds.length)
				: t("no servers", "tanpa server");
	return `${range} · ${o.includeDms === false ? t("no DMs", "tanpa DM") : "DM"}${o.includeRequests ? t(" + message requests", " + permintaan pesan") : ""} · ${servers}${o.includeMedia === false ? t(" · no media", " · tanpa media") : ""}`;
}

/** R2: the honest estimate, in plain words (what is certain, what is likely, what is unknown, how long). */
function EstimateText({ estimate }: { estimate: ExportEstimate }) {
	const calls = estimate.calls;
	const caps = estimate.caps;
	const unknown = estimate.unknownChannels || 0;
	const unknownHistory = unknown > 0 && !estimate.messageLimit;
	const willDiscoverThreads = estimate.threadParents > 0;
	const basis = estimate.duration?.basis;
	const minimumOnly = basis === "minimum" || (basis === undefined && (unknownHistory || willDiscoverThreads));
	const likelyMs = estimate.duration?.likelyMs ?? estimate.minMinutes * 60_000;
	const minMs = estimate.duration?.minMs ?? likelyMs;
	const likelyDuration = duration(likelyMs);
	const minimumDuration = duration(minMs, { roundDown: true });
	return (
		<div className="estimate">
			<div className="estimate-grid">
				<div data-testid="estimate-calls">
					<strong>≈ {num(calls?.likely ?? estimate.minCalls)}</strong>
					<span>{t("Discord read requests", "permintaan baca ke Discord")}</span>
					<small>{t("Minimum: ", "Minimal ")}{num(calls?.min ?? estimate.minCalls)}</small>
				</div>
				<div data-testid="estimate-duration">
					<strong>{minimumOnly ? minimumDuration : `≈ ${likelyDuration}`}</strong>
					<span>{minimumOnly ? t("Minimum Discord read time", "Perkiraan minimum baca Discord") : t("Estimated Discord read time", "Perkiraan durasi baca Discord")}</span>
					{!minimumOnly && minMs >= 60_000 && minMs < likelyMs && minimumDuration !== likelyDuration && (
						<small>{t("Minimum: ", "Minimal ")}{minimumDuration}</small>
					)}
					{caps && <small>{t("Limit: ", "Batas ")}{num(caps.perHour)}{t(" per hour · ", " per jam · ")}{num(caps.perDay)}{t(" per day", " per hari")}</small>}
				</div>
				{estimate.duration?.mediaMs !== undefined && <div><strong>{duration(estimate.duration.mediaMs)}</strong><span>{t("Estimated media download time", "Perkiraan tahap media")}</span></div>}
				{estimate.duration?.buildMs !== undefined && <div><strong>{duration(estimate.duration.buildMs)}</strong><span>{t("Estimated ZIP build time", "Perkiraan penyusunan ZIP")}</span></div>}
			</div>
			<p>{num(estimate.channels)}{t(" conversations", " percakapan")}{estimate.servers ? t(" · Servers: {0}", " · {0} server", num(estimate.servers)) : ""}{estimate.dms ? ` · ${num(estimate.dms)} DM` : ""}.
				{estimate.messageLimit ? t(" Target: up to {0} recent messages per conversation.", " Target {0} pesan terbaru per percakapan.", num(estimate.messageLimit))
					: estimate.messages ? t(" About {0} messages based on available data.", " Sekitar {0} pesan dari data yang diketahui.", num(estimate.messages.likely)) : ""}
			</p>
			{estimate.serverChannelLimit && <p>{t("Up to ", "Maksimal ")}{num(estimate.serverChannelLimit)}{t(" recent messages per server text channel.", " pesan terbaru per channel teks server.")}</p>}
			{estimate.media && (
				<p data-testid="estimate-media">
					{estimate.media.pending === undefined ? t("About {0} file and image downloads", "Sekitar {0} unduhan file & gambar", num(estimate.media.likely)) :
						t("{0} known media references · {1} cached · {2} to download · {3} skipped", "{0} referensi media diketahui · {1} di cache · {2} perlu diunduh · {3} dilewati", num(estimate.media.known), num(estimate.media.cached ?? 0), num(estimate.media.pending), num(estimate.media.skipped ?? 0))}
					{estimate.media.pending ? t(" · {0} in known downloads", " · {0} ukuran unduhan yang diketahui", bytes(estimate.media.knownDownloadBytes || 0)) : ""}
					{calls?.mediaRefresh ? t(" · {0} read requests to refresh file links", " · {0} permintaan baca untuk memperbarui tautan file", num(calls.mediaRefresh)) : ""}.
					{estimate.media.lowerBound && t(" Estimates may increase as Solo reads history or learns file sizes.", " Angka dari data lokal dapat bertambah setelah riwayat dimuat atau ukuran file diketahui.")}
				</p>
			)}
			{minimumOnly && (
				<p className="small muted" data-testid="estimate-unknown">
					{unknownHistory && t("History is unknown for {0} conversations. ", "Riwayat {0} percakapan belum terpetakan. ", num(unknown))}
					{willDiscoverThreads && t("The export may discover more threads and forum posts. ", "Export bisa menemukan thread dan post forum tambahan. ")}
					{t("The export may take longer than estimated.", "Durasi aktual bisa lebih lama.")}
				</p>
			)}
		</div>
	);
}

function JobCard({ job, onChange }: { job: ExportJob; onChange: () => void }) {
	const p = job.progress || {};
	const active = job.status === "queued" || job.status === "running";
	const phase = p.phase || job.phase || "snapshot";
	const scanningThreads = (active && phase === "threads") || job.error === "threads_incomplete";
	const messages = job.status === "done" ? p.counts?.messages ?? p.messages : p.messages;
	const limited = p.counts?.limitedChannels ?? p.limitedChannels ?? 0;
	const partial = p.counts?.partialChannels ?? ((p.partialChannels ?? 0) + (p.incompleteChannels ?? 0));
	const failedThreadLists = p.counts?.failedThreadLists ?? p.threadDiscovery?.failed ?? 0;
	const skippedMedia = p.counts?.mediaSkipped ?? 0;
	const archiveReady = Boolean(job.zip_name);
	const partialArchive = archiveReady && partial + failedThreadLists + skippedMedia > 0;
	const resumable = !p.mediaRetry && (job.status === "failed" || job.status === "cancelled" || (job.status === "done" && partial + failedThreadLists > 0));
	const channelProgress = scanningThreads
		? p.threadParents === undefined
			? t("Preparing the list of channels to check…", "Menyiapkan daftar channel untuk diperiksa…")
			: t("{0}/{1} channels checked", "{0}/{1} channel diperiksa", num(p.threadParentsDone ?? 0), num(p.threadParents))
		: p.channelsTotal ? t("{0}/{1} conversations complete", "{0}/{1} percakapan selesai", num(p.channelsDone ?? 0), num(p.channelsTotal)) : "";
	const [err, setErr] = useState<LocalizedMessage | null>(null);
	const call = async (fn: () => Promise<unknown>) => {
		setErr(null);
		try {
			await fn();
		} catch (e) {
			setErr(errorMessage(e));
		}
		onChange();
	};
	const cancel = () => call(() => api(`/export/${job.id}/cancel`, { method: "POST" }));
	const remove = async () => {
		if (!confirm(t("Delete this export file from the server?", "Hapus file export ini dari server?"))) return;
		await call(() => api(`/export/${job.id}`, { method: "DELETE" }));
	};
	const flagged = job.status === "failed" && ["account_restricted", "captcha_required", "ip_rate_limited"].includes(job.error || "");
	return (
		<li className="job" data-testid="export-job" data-status={job.status} data-id={job.id} data-error={job.error || ""}>
			<div className="row between">
				<div className="job-identity">
					<span className="icon-tile"><Icon name="archive" /></span>
					<div>
						<div className="row gap wrap">
							<span className="strong">{job.status === "done" ? t("Conversation archive", "Arsip percakapan") : text(PHASE_TEXT[phase] || STATUS_TEXT[job.status])}</span>
							<span className={`tag ${job.status === "done" ? (partialArchive ? "accent" : "ok") : job.status === "failed" ? "bad" : active ? "accent" : ""}`}>
								{job.status === "done" && partialArchive ? t("Partial archive", "Selesai parsial") : text(STATUS_TEXT[job.status])}
							</span>
						</div>
						<div className="muted small">{fmtTime(job.created_at)} · {describeOptions(job.options)}</div>
					</div>
				</div>
				<div className="row gap wrap job-actions">
					{active && (
						<button className="btn ghost" type="button" onClick={cancel}>
							{t("Cancel", "Batalkan")}
						</button>
					)}
					{archiveReady && (
						<a className="btn primary" href={`/api/export/${job.id}/download`} data-testid="export-download">
							<Icon name="export" /> {partialArchive ? t("Download partial ZIP", "Unduh ZIP parsial") : t("Download ZIP", "Unduh ZIP")} ({bytes(job.zip_bytes)})
						</a>
					)}
					{resumable && (
						<button className="btn" type="button" data-testid="export-resume" onClick={() => call(() => api(`/export/${job.id}/resume`, { method: "POST" }))}>
							{t("Resume", "Lanjutkan")}
						</button>
					)}
					{!active && job.canRetryMedia && (
						<button className="btn" type="button" data-testid="export-retry-media" onClick={() => call(() => api(`/export/${job.id}/resume`, {
							method: "POST", body: { mode: "media" },
						}))}>{t("Retry media", "Coba lagi media")}</button>
					)}
					{!active && (
						<button className="btn ghost" type="button" onClick={remove}>
							{t("Delete", "Hapus")}
						</button>
					)}
				</div>
			</div>
			{active && (
				<div className="progress" role="progressbar" aria-label={t("Export progress", "Progres export")} aria-valuenow={Math.round(percent(job))} aria-valuemin={0} aria-valuemax={100}
					aria-valuetext={scanningThreads ? channelProgress : undefined}>
					<div style={{ width: `${percent(job)}%` }} />
				</div>
			)}
			<div className="muted small" data-testid="export-counts">
				{channelProgress}
				{scanningThreads && p.channelsTotal ? t(" · {0} conversations listed", " · {0} percakapan dalam daftar", num(p.channelsTotal)) : ""}
				{messages ? t(" · {0} messages", " · {0} pesan", num(messages)) : ""}
				{p.media ? <span data-testid="export-media-counts"> · Media {num(p.media.done)}{t(" complete", " selesai")}{p.media.pending !== undefined ? t(", {0} remaining", ", {0} tersisa", num(p.media.pending)) : ""}
					{t(", {0} failed, {1} too large, {2} blocked", ", {0} gagal, {1} terlalu besar, {2} diblokir", num(p.media.failed), num(p.media.tooLarge), num(p.media.blocked))}</span> : ""}
				{scanningThreads && !!p.threadDiscovery?.failed && t(" · {0} thread lists failed", " · {0} daftar thread gagal", num(p.threadDiscovery.failed))}
				{!!p.threadDiscovery?.noAccess && t(" · {0} thread lists inaccessible", " · {0} daftar thread tanpa akses", num(p.threadDiscovery.noAccess))}
				{active && p.current?.name && (phase === "messages"
					? t(" · {0} ({1} messages read)", " · {0} ({1} pesan diambil)", p.current.name, num(p.current.fetched ?? 0))
					: scanningThreads ? ` · ${p.current.name} (${p.current.step === "archived" ? t("archived", "arsip") : t("active", "aktif")}${p.current.pages ? t(", {0} pages checked", ", {0} halaman diperiksa", num(p.current.pages)) : ""})` : "")}
				{job.status === "done" && job.zip_sha256 ? ` · sha256 ${job.zip_sha256.slice(0, 12)}…` : ""}
			</div>
			{job.status === "done" && p.mediaRetryResult === "unchanged" && <p className="notice warn small">{t("The previous ZIP is still available. This attempt recovered no additional files.", "ZIP sebelumnya tetap tersedia. Percobaan ini belum menghasilkan arsip yang lebih lengkap.")}</p>}
			{(limited > 0 || partial > 0 || failedThreadLists > 0 || skippedMedia > 0) && (
				<p className="notice warn small" data-testid="export-history-limits">
					{[limited > 0 && t("{0} channels hit the 1,000-message limit", "{0} channel mencapai batas 1.000 pesan", num(limited)), partial > 0 && t("Partial histories: {0}", "{0} riwayat parsial", num(partial)),
						failedThreadLists > 0 && t("Thread lists failed: {0}", "{0} daftar thread gagal", num(failedThreadLists)), skippedMedia > 0 && t("Media files skipped: {0}", "{0} file media dilewati", num(skippedMedia))].filter(Boolean).join(" · ")}
				</p>
			)}
			{job.status === "failed" && (
				<p className="notice bad small" data-testid="export-error">
					{text(ERROR_TEXT[job.error || ""]) || job.error}
					{Boolean(p.incompleteChannels) && t(" Conversations affected: {0}{1}.", " {0} percakapan{1}.", num(p.incompleteChannels || 0), p.incompleteNames?.length ? ` (${p.incompleteNames.join(", ")})` : "")}
					{flagged && p.flag ? ` ${readerBlockText({ code: job.error || "", kind: p.flag.kind, discordCode: p.flag.discordCode })}` : ""}
					{flagged ? t(" Check the Account tab, then select Resume to continue from the last checkpoint.", " Cek akunnya dulu (lihat tab Akun), lalu klik Lanjutkan: export melanjutkan dari titik terakhir.") : ""}
				</p>
			)}
			{job.status === "queued" && p.pausedFor === "read_budget" && p.retryAt && (
				<p className="notice warn small" data-testid="export-paused">
					{t("The export reached its hourly or daily Discord read limit. It will resume at about ", "Jeda: batas baca Discord untuk export tercapai (per jam / per 24 jam, supaya tidak membaca nonstop). Lanjut otomatis sekitar ")}{clock(p.retryAt)}.
				</p>
			)}
			{job.status === "queued" && p.pausedFor === "browser_rate_limited" && p.retryAt && (
				<p className="notice warn small" data-testid="export-paused">
					{t("Discord requested a pause. The export will resume at about ", "Discord meminta jeda. Export lanjut otomatis sekitar ")}{clock(p.retryAt)}.
				</p>
			)}
			{job.status === "queued" && p.retryAt && p.pausedFor !== "read_budget" && p.pausedFor !== "browser_rate_limited" && (
				<p className="notice warn small" data-testid="export-paused">
					{t("Discord reads were interrupted. The export will resume at about ", "Pembacaan Discord terputus. Export lanjut otomatis sekitar ")}{clock(p.retryAt)}.
				</p>
			)}
			{err && <p className="notice bad small">{text(err)}</p>}
		</li>
	);
}

export function ExportPage({ status }: { status: Status | null }) {
	const defaultDays = status?.exportDefaults?.days ?? 7;
	const [jobs, setJobs] = useState<ExportJob[]>([]);
	const [scope, setScope] = useState<"latest" | "recent" | "range" | "all">("latest");
	const [customDays, setDays] = useState<string | null>(null);
	const daysInput = customDays ?? String(defaultDays);
	const days = Number(daysInput);
	const [from, setFrom] = useState("");
	const [to, setTo] = useState("");
	const [includeMedia, setIncludeMedia] = useState(true);
	const [includeDms, setIncludeDms] = useState(true);
	const [includeRequests, setIncludeRequests] = useState(false);
	const [allPending, setAllPending] = useState<{ body: Record<string, unknown>; estimate: ExportEstimate } | null>(null);
	const [servers, setServers] = useState<"none" | "selected" | "all">("none");
	const [structure, setStructure] = useState<Structure | null>(null);
	const [structureError, setStructureError] = useState<LocalizedMessage | null>(null);
	const [serverSearch, setServerSearch] = useState("");
	const [guildIds, setGuildIds] = useState<Set<string>>(new Set());
	const [busy, setBusy] = useState<"custom" | "everything" | null>(null);
	const [error, setError] = useState<LocalizedMessage | null>(null);
	const [allError, setAllError] = useState<LocalizedMessage | null>(null);
	const [pending, setPending] = useState<{ body: Record<string, unknown>; estimate: ExportEstimate } | null>(null);
	const [understood, setUnderstood] = useState(false);
	const [jobsLoading, setJobsLoading] = useState(true);
	const [jobsError, setJobsError] = useState<LocalizedMessage | null>(null);
	const history = useRef<HTMLElement>(null);
	const confirmation = useRef<HTMLDivElement>(null);
	// The confirm box always describes exactly what will be sent: any change of an option closes it (review 2026-11-24).
	const closeConfirm = () => {
		setPending(null);
		setUnderstood(false);
	};
	useEffect(closeConfirm, [scope, daysInput, from, to, includeMedia, includeDms, includeRequests, servers, guildIds]);
	useEffect(() => setAllPending(null), [includeRequests]);
	useEffect(() => {
		if (pending || allPending) confirmation.current?.focus();
	}, [pending, allPending]);

	const load = useCallback(async (background = false) => {
		try {
			setJobs(await api<ExportJob[]>("/export", { background }));
			setJobsError(null);
		} catch (e) {
			setJobsError(errorMessage(e));
		} finally {
			setJobsLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
		const offs = [
			socket.on("export.progress", (u: { id: string; status: ExportJob["status"]; progress: ExportJob["progress"]; zipName?: ExportJob["zip_name"]; zipBytes?: ExportJob["zip_bytes"] }) => {
				setJobs((prev) => {
					const found = prev.some((j) => j.id === u.id);
					if (!found || u.status !== prev.find((j) => j.id === u.id)?.status) void load(true);
					return prev.map((j) => (j.id === u.id ? {
						...j,
						status: u.status,
						progress: u.progress,
						phase: u.progress?.phase || j.phase,
						zip_name: u.zipName ?? j.zip_name,
						zip_bytes: u.zipBytes ?? j.zip_bytes,
					} : j));
				});
			}),
			socket.on("__open", () => void load(true)),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [load]);

	const loadServers = useCallback(() => {
		setStructureError(null);
		void api<Structure>("/structure").then(setStructure).catch((e) => setStructureError(errorMessage(e)));
	}, []);
	useEffect(() => {
		if (servers === "selected" && !structure) loadServers();
	}, [servers, structure, loadServers]);

	const body = () => ({
		scope,
		...(scope === "recent" ? { days } : {}),
		from: scope === "range" && from ? new Date(`${from}T00:00:00`).toISOString() : null,
		to: scope === "range" && to ? new Date(`${to}T23:59:59.999`).toISOString() : null,
		includeMedia,
		includeDms,
		includeRequests,
		servers,
		...(servers === "selected" ? { guildIds: [...guildIds] } : {}),
	});

	// R2: "Export semua" = everything (all history, all servers incl. threads and forum posts, every DM and group DM of
	// the Direct Messages panel, files and images), behind ONE plain confirm with the honest estimate.
	const everything = () => ({ preset: "everything", scope: "all", servers: "all", includeDms: true, includeMedia: true, includeRequests });
	const showHistory = () => {
		history.current?.focus({ preventScroll: true });
		history.current?.scrollIntoView({ block: "start" });
	};
	const startAll = async () => {
		setBusy("everything");
		setError(null);
		setAllError(null);
		try {
			const b = everything();
			setAllPending({ body: b, estimate: await api<ExportEstimate>("/export/estimate", { method: "POST", body: b }) });
		} catch (e) {
			setAllError(errorMessage(e));
		} finally {
			setBusy(null);
		}
	};
	const confirmAll = async () => {
		if (!allPending) return;
		setBusy("everything");
		setAllError(null);
		try {
			await api("/export", { method: "POST", body: { ...allPending.body, confirm: true } });
			setAllPending(null);
			await load();
			showHistory();
		} catch (e) {
			setAllError(errorMessage(e));
		} finally {
			setBusy(null);
		}
	};

	const create = async (b: Record<string, unknown>) => {
		await api("/export", { method: "POST", body: b });
		setPending(null);
		setUnderstood(false);
		await load();
		showHistory();
	};

	const start = async () => {
		setBusy("custom");
		setError(null);
		setAllError(null);
		try {
			const b = body();
			const estimate = await api<ExportEstimate>("/export/estimate", { method: "POST", body: b });
			const longWindow =
				(scope === "recent" && days > CONFIRM_ABOVE_DAYS) ||
				(scope === "range" && (!from || (to ? Date.parse(to) : Date.now()) - Date.parse(from) > CONFIRM_ABOVE_DAYS * 86_400_000));
			const big = scope === "all" || servers === "all" || longWindow || estimate.fullHistory || estimate.minCalls > CONFIRM_ABOVE_CALLS;
			if (big) {
				setPending({ body: b, estimate });
				return;
			}
			await create(b);
		} catch (e) {
			setError(e instanceof ApiError && e.code === "confirm_required" ? message("Confirm this large export to continue.", "Export ini besar: konfirmasi dulu.") : errorMessage(e));
		} finally {
			setBusy(null);
		}
	};

	const confirmBig = async () => {
		if (!pending) return;
		setBusy("custom");
		setError(null);
		try {
			await create({ ...pending.body, confirm: true });
		} catch (e) {
			setError(errorMessage(e));
		} finally {
			setBusy(null);
		}
	};

	const active = jobs.some((j) => j.status === "queued" || j.status === "running");
	const connected = status?.connection.state === "connected";
	const blocked = Boolean(status?.readerBlock);
	const inReview = Boolean(pending || allPending);
	const unavailable = Boolean(busy || active || !connected || blocked);
	const dateAllowed = (date: string) => !date || (date >= "2015-01-01" && date <= "2100-12-31");
	const validDays = Number.isInteger(days) && days >= 1 && days <= 3650;
	const recentLabel = validDays ? t("Last {0} days", "{0} hari terakhir", num(days)) : t("Recent days", "Beberapa hari terakhir");
	const inputIssue =
		scope === "recent" && !validDays ? t("Enter a number of days from 1 to 3,650.", "Masukkan jumlah hari antara 1 dan 3.650.")
		: scope === "range" && !from && !to ? t("Enter at least one date.", "Isi setidaknya satu tanggal.")
		: scope === "range" && (!dateAllowed(from) || !dateAllowed(to)) ? t("Choose dates between 2015 and 2100.", "Pilih tanggal antara 2015 dan 2100.")
		: scope === "range" && from && to && from > to ? t("The end date must be on or after the start date.", "Tanggal akhir harus sama dengan atau setelah tanggal mulai.")
		: servers === "selected" && !guildIds.size ? t("Select at least one server.", "Pilih minimal satu server.")
		: !includeDms && servers === "none" ? t("Choose DMs or servers to export.", "Pilih DM atau server untuk di-export.")
		: null;
	const rangeLabel = scope === "recent" ? recentLabel
		: scope === "latest" ? t("Latest 50 messages per conversation", "50 pesan terbaru per percakapan")
		: scope === "range" && !inputIssue ? `${from ? formatDate(from) : t("Beginning of history", "Awal riwayat")} – ${to ? formatDate(to) : t("Now", "Sekarang")}`
		: text(SCOPES.find((item) => item.id === scope)?.name);
	const sourceLabel = [
		includeDms && (includeRequests ? t("DMs, group DMs, and message requests", "DM, grup DM & permintaan pesan") : t("DMs and group DMs", "DM & grup DM")),
		servers === "all" && t("All servers", "Semua server"),
		servers === "selected" && guildIds.size > 0 && t("Servers: {0}", "{0} server", num(guildIds.size)),
	].filter(Boolean).join(" + ") || t("No sources selected", "Belum dipilih");
	const search = serverSearch.trim().toLowerCase();
	const presentGuilds = structure?.guilds.filter((g) => g.present);
	const matchingGuilds = presentGuilds?.filter((g) => (g.name || g.id).toLowerCase().includes(search));

	return (
		<div className="stack">
			<div className="export-layout">
				<section className="card export-editor">
					<div className="row between wrap section-toolbar">
						<SectionHeading icon="archive" title={t("Prepare an archive", "Siapkan arsip")} />
						{jobs.length > 0 && <button className="btn small" type="button" onClick={showHistory}><Icon name="clock" />{t(" View history", " Lihat riwayat")}</button>}
					</div>
					<fieldset className="export-fieldset" disabled={inReview || Boolean(busy)}>
						<legend>{t("Message history", "Riwayat pesan")}</legend>
						<div className="export-scope">
							{SCOPES.map((item) => (
								<label className="choice" key={item.id}>
									<input type="radio" name="scope" checked={scope === item.id} onChange={() => setScope(item.id)} data-testid={`scope-${item.id}`} />
									<span><strong>{item.id === "recent" ? recentLabel : text(item.name)}</strong><small>{text(item.detail)}</small></span>
								</label>
							))}
						</div>
						{scope === "recent" && (
							<label className="export-inline-field">
								<span>{t("Number of days", "Jumlah hari")}</span>
								<input type="number" min={1} max={3650} step={1} value={daysInput} onChange={(e) => setDays(e.target.value)} />
							</label>
						)}
						{scope === "range" && (
							<div className="export-dates form">
								<label>{t("Start date", "Tanggal mulai")}<input type="date" value={from} min="2015-01-01" max={to || "2100-12-31"} onChange={(e) => setFrom(e.target.value)} /></label>
								<label>{t("End date", "Tanggal akhir")}<input type="date" value={to} min={from || "2015-01-01"} max="2100-12-31" onChange={(e) => setTo(e.target.value)} /></label>
							</div>
						)}
					</fieldset>
					<fieldset className="export-fieldset" disabled={inReview || Boolean(busy)}>
						<legend>{t("Conversation sources", "Sumber percakapan")}</legend>
						<label className="choice check-choice">
							<input type="checkbox" checked={includeDms} onChange={(e) => setIncludeDms(e.target.checked)} data-testid="include-dms" />
							<span><strong>{t("DMs and group DMs", "DM & grup DM")}</strong></span>
						</label>
						<div className="export-server-options" role="group" aria-label={t("Servers", "Server")}>
							<label><input type="radio" name="servers" checked={servers === "none"} onChange={() => setServers("none")} data-testid="servers-none" />{t(" No servers", " Tanpa server")}</label>
							<label><input type="radio" name="servers" checked={servers === "selected"} onChange={() => setServers("selected")} data-testid="servers-selected" />{t(" Select servers", " Pilih server")}</label>
							<label><input type="radio" name="servers" checked={servers === "all"} onChange={() => setServers("all")} data-testid="servers-all" />{t(" All servers", " Semua server")}</label>
						</div>
						{servers === "selected" && (
							<div className="guild-pick">
								{structureError ? (
									<div className="row gap wrap">
										<span className="small" role="alert">{text(structureError)}</span>
										<button className="btn small" type="button" onClick={loadServers}>{t("Try again", "Coba lagi")}</button>
									</div>
								) : !presentGuilds ? <p className="muted small" role="status">{t("Loading servers…", "Memuat daftar server…")}</p>
								: presentGuilds.length === 0 ? <p className="muted small">{t("No servers available.", "Belum ada server yang tersedia.")}</p>
								: (
									<>
										<div className="row gap wrap between">
											<input type="search" aria-label={t("Search servers", "Cari server")} placeholder={t("Search servers…", "Cari server…")} value={serverSearch} onChange={(e) => setServerSearch(e.target.value)} />
											<span className="small muted">{num(guildIds.size)}{t(" selected", " dipilih")}</span>
										</div>
										<div className="guild-options">
											{matchingGuilds?.map((g) => (
												<label key={g.id}>
													<input type="checkbox" checked={guildIds.has(g.id)} onChange={(e) => {
														const next = new Set(guildIds);
														if (e.target.checked) next.add(g.id);
														else next.delete(g.id);
														setGuildIds(next);
													}} />{g.name || g.id}
												</label>
											))}
											{matchingGuilds?.length === 0 && <p className="muted small">{t("No matching servers.", "Tidak ada server yang cocok.")}</p>}
										</div>
									</>
								)}
							</div>
						)}
					</fieldset>
					<fieldset className="export-fieldset" disabled={inReview || Boolean(busy)}>
						<legend>{t("Archive contents", "Isi arsip")}</legend>
						<label className="choice check-choice">
							<input type="checkbox" checked={includeMedia} onChange={(e) => setIncludeMedia(e.target.checked)} />
							<span><strong>{t("Include files and images", "Sertakan file & gambar")}</strong><small>{t("Available attachments are included in the ZIP.", "Lampiran yang tersedia ikut masuk ke ZIP.")}</small></span>
						</label>
						<label className="choice check-choice">
							<input type="checkbox" checked={includeRequests} onChange={(e) => setIncludeRequests(e.target.checked)} data-testid="include-requests" />
							<span><strong>{t("Include message requests and spam", "Sertakan permintaan pesan & spam")}</strong><small>{t("Applies to DMs, including when you choose Export all.", "Untuk DM, termasuk saat memilih Export semua.")}</small></span>
						</label>
					</fieldset>
				</section>
				<div className="stack export-aside">
					<section className="card export-summary">
						<SectionHeading icon="export" title={t("Archive summary", "Ringkasan arsip")} />
						<dl className="summary-list">
							<div><dt>{t("History", "Riwayat")}</dt><dd>{rangeLabel}</dd></div>
							<div><dt>{t("Source", "Sumber")}</dt><dd>{sourceLabel}</dd></div>
							<div><dt>{t("Attachments", "Lampiran")}</dt><dd>{includeMedia ? t("Included", "Disertakan") : t("Excluded", "Tidak disertakan")}</dd></div>
							<div><dt>{t("Format", "Format")}</dt><dd>{t("ZIP · offline HTML and JSON", "ZIP · HTML offline & JSON")}</dd></div>
						</dl>
						{error && <p className="notice bad" role="alert">{text(error)}</p>}
						{blocked ? (
							<p className="notice bad small" data-testid="export-blocked">{t("Discord has paused reads. ", "Pembacaan dijeda oleh Discord. ")}<a href="#/akun">{t("Check your account", "Periksa akun")}</a>{t(" to continue.", " untuk melanjutkan.")}</p>
						) : !connected ? (
							<p className="notice warn small"><a href="#/akun">{t("Connect a Discord account", "Sambungkan akun Discord")}</a>{t(" to start exporting.", " untuk memulai export.")}</p>
						) : active ? (
							<p className="notice small">{t("An export is running. ", "Export sedang berjalan. ")}<button className="text-button" type="button" onClick={showHistory}>{t("View progress", "Lihat progres")}</button></p>
						) : inputIssue ? <p className="notice small">{inputIssue}</p> : null}
						{pending && (
							<div className="confirm-box" data-testid="export-confirm" tabIndex={-1} ref={confirmation}>
								<p className="strong">{t("Confirm large export", "Konfirmasi export besar")}</p>
								<EstimateText estimate={pending.estimate} />
								<p>{t("Discord may request verification or restrict the account. You can resume after checking the account.", "Discord bisa meminta verifikasi atau membatasi akun. Export bisa dilanjutkan setelah akun diperiksa.")}</p>
								<label>
									<input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} data-testid="export-understood" />{t(" I understand the risk", " Saya paham risikonya")}
								</label>
								<div className="row gap wrap">
									<button className="btn primary" type="button" disabled={!understood || unavailable} onClick={confirmBig} data-testid="export-confirm-go">{t("Start large export", "Mulai export besar")}</button>
									<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={closeConfirm} data-testid="export-confirm-cancel">{t("Cancel", "Batal")}</button>
								</div>
							</div>
						)}
						<button className="btn primary export-submit" type="button" onClick={start} disabled={unavailable || inReview || Boolean(inputIssue)} data-testid="btn-export">
							<Icon name="export" />{busy === "custom" && !inReview ? t("Preparing…", "Menyiapkan…") : t("Start export", "Mulai export")}
						</button>
						<p className="hint" data-testid="export-hint">{t("Discord Web may mark conversations as read when Solo opens them. The export runs in the background, and Discord may restrict the account.", "Percakapan yang dibuka di Discord Web bisa tertandai sudah dibaca. Export berjalan di latar belakang dan tetap memiliki risiko pembatasan dari Discord.")}</p>
					</section>
					<section className="card" data-testid="export-all-card">
						<SectionHeading icon="server" title={t("Export all", "Export semua")}>{t("Full history of text, announcement, forum and media channels, plus DMs, threads, and attachments.", "Seluruh riwayat channel teks, pengumuman, forum, media, dan DM, termasuk thread dan lampiran.")}</SectionHeading>
						{allError && <p className="notice bad" role="alert">{text(allError)}</p>}
						{allPending ? (
							<div className="confirm-box" data-testid="export-all-confirm" tabIndex={-1} ref={confirmation}>
								<p className="strong">{t("Confirm export all", "Konfirmasi export semua")}</p>
								<EstimateText estimate={allPending.estimate} />
								<p>{t("Discord may request verification or restrict the account. You can resume after checking the account.", "Discord bisa meminta verifikasi atau membatasi akun. Export bisa dilanjutkan setelah akun diperiksa.")}</p>
								<div className="row gap wrap">
									<button className="btn primary" type="button" disabled={unavailable} onClick={confirmAll} data-testid="export-all-go">{t("Yes, export all", "Ya, export semua")}</button>
									<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => { setAllPending(null); setAllError(null); }} data-testid="export-all-cancel">{t("Cancel", "Batal")}</button>
								</div>
							</div>
						) : (
							<button className="btn" type="button" onClick={startAll} disabled={unavailable || inReview} data-testid="btn-export-all">
								{busy === "everything" ? t("Estimating…", "Menghitung…") : t("View estimate", "Lihat perkiraan")} <Icon name="arrow" />
							</button>
						)}
					</section>
				</div>
			</div>
			<section className="card export-history" tabIndex={-1} ref={history} aria-label={t("Export history", "Riwayat export")}>
				<SectionHeading icon="clock" title={t("Export history", "Riwayat export")} />
				{jobsError && <p className="notice bad" role="alert">{text(jobsError)} <button className="text-button" type="button" onClick={() => void load()}>{t("Reload", "Muat ulang")}</button></p>}
				{jobs.length > 0 ? (
					<ul className="jobs">
						{jobs.map((j) => <JobCard key={j.id} job={j} onChange={() => load()} />)}
					</ul>
				) : jobsLoading ? <p className="muted" role="status">{t("Loading history…", "Memuat riwayat…")}</p>
				: !jobsError && <EmptyState icon="archive" title={t("No archives yet", "Belum ada arsip")}>{t("Export progress and download links will appear here.", "Progres dan tautan unduhan akan muncul di sini.")}</EmptyState>}
			</section>
		</div>
	);
}
