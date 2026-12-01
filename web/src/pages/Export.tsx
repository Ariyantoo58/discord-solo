import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, errorText } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { bytes, clock, duration, fmtTime, num } from "../format";
import type { ExportEstimate, ExportJob, Status, Structure } from "../types";
import { socket } from "../ws";
import { readerBlockText } from "./Account";

const PHASE_TEXT: Record<string, string> = {
	snapshot: "Menyiapkan daftar channel",
	threads: "Mencari thread & post forum",
	messages: "Mengambil pesan",
	media: "Mengunduh file & gambar",
	build: "Menyusun ZIP",
	done: "Selesai",
	failed: "Gagal",
	cancelled: "Dibatalkan",
};

const STATUS_TEXT: Record<string, string> = {
	queued: "Antri",
	running: "Berjalan",
	done: "Selesai",
	failed: "Gagal",
	cancelled: "Dibatalkan",
};

const ERROR_TEXT: Record<string, string> = {
	account_not_connected: "Belum ada akun Discord yang tersambung.",
	discord_not_connected: "Discord tidak tersambung (login ulang lalu jalankan lagi).",
	disk_full: "Ruang disk server kurang.",
	unauthorized: "Sesi Discord habis. Login ulang di tab Akun, lalu klik Lanjutkan.",
	history_incomplete: "Riwayat beberapa percakapan belum lengkap. Klik Lanjutkan untuk mencoba lagi.",
	threads_incomplete: "Pencarian beberapa daftar thread belum lengkap. Klik Lanjutkan untuk memeriksa daftar yang tersisa.",
	account_restricted: "Discord menolak akses akun, export dihentikan supaya akun tidak makin dicurigai.",
	captcha_required: "Discord minta captcha, export dihentikan.",
	ip_rate_limited: "Alamat internet server ini diblokir sementara oleh Discord / Cloudflare, export dihentikan.",
};

// B6: above this many Discord calls (at least), or a window longer than this many days / with no start, the owner
// confirms the export explicitly (the server asks the same above 1000 calls / 90 days).
const CONFIRM_ABOVE_CALLS = 300;
const CONFIRM_ABOVE_DAYS = 90;
const dateLabel = new Intl.DateTimeFormat("id-ID", { dateStyle: "medium" });

const SCOPES = [
	{ id: "latest", name: "50 pesan terakhir", detail: "Pilihan default yang biasanya jauh lebih cepat. Mengambil 50 pesan terbaru per percakapan, atau seluruh pesan jika jumlahnya kurang dari 50." },
	{ id: "recent", name: "Beberapa hari terakhir", detail: "Rentang 7 hari atau lebih biasanya lebih lama. Solo menggulir chat untuk memuat pesan lama bila perlu." },
	{ id: "range", name: "Rentang tanggal", detail: "Pilih tanggal mulai atau akhir. Rentang yang lebih panjang biasanya memerlukan lebih banyak waktu." },
	{ id: "all", name: "Semua riwayat", detail: "Biasanya paling lama. Mencakup semua tanggal sesuai batas per channel teks server." },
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
	if (o.preset === "everything") return `Export semua${o.includeRequests ? " (termasuk permintaan pesan & spam)" : ""}${o.includeMedia === false ? " · tanpa media" : ""}`;
	const range =
		o.scope === "latest"
			? "50 pesan terbaru per percakapan"
			: o.scope === "all"
			? "semua riwayat"
			: o.scope === "recent" || (o.days && !o.to)
				? `${o.days || "?"} hari terakhir`
				: o.from || o.to
					? `rentang ${o.from?.slice(0, 10) || "awal"} s/d ${o.to?.slice(0, 10) || "sekarang"}`
					: "semua riwayat";
	const servers =
		o.servers === "all" || (!o.servers && !Array.isArray(o.guildIds))
			? "semua server"
			: Array.isArray(o.guildIds) && o.guildIds.length
				? `${o.guildIds.length} server`
				: "tanpa server";
	return `${range} · ${o.includeDms === false ? "tanpa DM" : "DM"}${o.includeRequests ? " + permintaan pesan" : ""} · ${servers}${o.includeMedia === false ? " · tanpa media" : ""}`;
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
					<span>permintaan baca ke Discord</span>
					<small>Minimal {num(calls?.min ?? estimate.minCalls)}</small>
				</div>
				<div data-testid="estimate-duration">
					<strong>{minimumOnly ? minimumDuration : `≈ ${likelyDuration}`}</strong>
					<span>{minimumOnly ? "Perkiraan minimum baca Discord" : "Perkiraan durasi baca Discord"}</span>
					{!minimumOnly && minMs >= 60_000 && minMs < likelyMs && minimumDuration !== likelyDuration && (
						<small>Minimal {minimumDuration}</small>
					)}
					{caps && <small>Batas {num(caps.perHour)} per jam · {num(caps.perDay)} per hari</small>}
				</div>
				{estimate.duration?.mediaMs !== undefined && <div><strong>{duration(estimate.duration.mediaMs)}</strong><span>Perkiraan tahap media</span></div>}
				{estimate.duration?.buildMs !== undefined && <div><strong>{duration(estimate.duration.buildMs)}</strong><span>Perkiraan penyusunan ZIP</span></div>}
			</div>
			<p>{num(estimate.channels)} percakapan{estimate.servers ? ` · ${num(estimate.servers)} server` : ""}{estimate.dms ? ` · ${num(estimate.dms)} DM` : ""}.
				{estimate.messageLimit ? ` Target ${num(estimate.messageLimit)} pesan terbaru per percakapan.`
					: estimate.messages ? ` Sekitar ${num(estimate.messages.likely)} pesan dari data yang diketahui.` : ""}
			</p>
			{estimate.serverChannelLimit && <p>Maksimal {num(estimate.serverChannelLimit)} pesan terbaru per channel teks server.</p>}
			{estimate.media && (
				<p data-testid="estimate-media">
					{estimate.media.pending === undefined ? `Sekitar ${num(estimate.media.likely)} unduhan file & gambar` :
						`${num(estimate.media.known)} referensi media diketahui · ${num(estimate.media.cached ?? 0)} di cache · ${num(estimate.media.pending)} perlu diunduh · ${num(estimate.media.skipped ?? 0)} dilewati`}
					{estimate.media.pending ? ` · ${bytes(estimate.media.knownDownloadBytes || 0)} ukuran unduhan yang diketahui` : ""}
					{calls?.mediaRefresh ? ` · ${num(calls.mediaRefresh)} permintaan baca untuk memperbarui tautan file` : ""}.
					{estimate.media.lowerBound && " Angka dari data lokal dapat bertambah setelah riwayat dimuat atau ukuran file diketahui."}
				</p>
			)}
			{minimumOnly && (
				<p className="small muted" data-testid="estimate-unknown">
					{unknownHistory && `Riwayat ${num(unknown)} percakapan belum terpetakan. `}
					{willDiscoverThreads && "Export bisa menemukan thread dan post forum tambahan. "}
					Durasi aktual bisa lebih lama.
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
			? "Menyiapkan daftar channel untuk diperiksa…"
			: `${num(p.threadParentsDone ?? 0)}/${num(p.threadParents)} channel diperiksa`
		: p.channelsTotal ? `${num(p.channelsDone ?? 0)}/${num(p.channelsTotal)} percakapan selesai` : "";
	const [err, setErr] = useState<string | null>(null);
	const call = async (fn: () => Promise<unknown>) => {
		setErr(null);
		try {
			await fn();
		} catch (e) {
			setErr(errorText(e));
		}
		onChange();
	};
	const cancel = () => call(() => api(`/export/${job.id}/cancel`, { method: "POST" }));
	const remove = async () => {
		if (!confirm("Hapus file export ini dari server?")) return;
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
							<span className="strong">{job.status === "done" ? "Arsip percakapan" : PHASE_TEXT[phase] || STATUS_TEXT[job.status]}</span>
							<span className={`tag ${job.status === "done" ? (partialArchive ? "accent" : "ok") : job.status === "failed" ? "bad" : active ? "accent" : ""}`}>
								{job.status === "done" && partialArchive ? "Selesai parsial" : STATUS_TEXT[job.status]}
							</span>
						</div>
						<div className="muted small">{fmtTime(job.created_at)} · {describeOptions(job.options)}</div>
					</div>
				</div>
				<div className="row gap wrap job-actions">
					{active && (
						<button className="btn ghost" type="button" onClick={cancel}>
							Batalkan
						</button>
					)}
					{archiveReady && (
						<a className="btn primary" href={`/api/export/${job.id}/download`} data-testid="export-download">
							<Icon name="export" /> {partialArchive ? "Unduh ZIP parsial" : "Unduh ZIP"} ({bytes(job.zip_bytes)})
						</a>
					)}
					{resumable && (
						<button className="btn" type="button" data-testid="export-resume" onClick={() => call(() => api(`/export/${job.id}/resume`, { method: "POST" }))}>
							Lanjutkan
						</button>
					)}
					{!active && job.canRetryMedia && (
						<button className="btn" type="button" data-testid="export-retry-media" onClick={() => call(() => api(`/export/${job.id}/resume`, {
							method: "POST", body: { mode: "media" },
						}))}>Coba lagi media</button>
					)}
					{!active && (
						<button className="btn ghost" type="button" onClick={remove}>
							Hapus
						</button>
					)}
				</div>
			</div>
			{active && (
				<div className="progress" role="progressbar" aria-label="Progres export" aria-valuenow={Math.round(percent(job))} aria-valuemin={0} aria-valuemax={100}
					aria-valuetext={scanningThreads ? channelProgress : undefined}>
					<div style={{ width: `${percent(job)}%` }} />
				</div>
			)}
			<div className="muted small" data-testid="export-counts">
				{channelProgress}
				{scanningThreads && p.channelsTotal ? ` · ${num(p.channelsTotal)} percakapan dalam daftar` : ""}
				{messages ? ` · ${num(messages)} pesan` : ""}
				{p.media ? <span data-testid="export-media-counts"> · Media {num(p.media.done)} selesai{p.media.pending !== undefined ? `, ${num(p.media.pending)} tersisa` : ""}
					{`, ${num(p.media.failed)} gagal, ${num(p.media.tooLarge)} terlalu besar, ${num(p.media.blocked)} diblokir`}</span> : ""}
				{scanningThreads && !!p.threadDiscovery?.failed && ` · ${num(p.threadDiscovery.failed)} daftar thread gagal`}
				{!!p.threadDiscovery?.noAccess && ` · ${num(p.threadDiscovery.noAccess)} daftar thread tanpa akses`}
				{active && p.current?.name && (phase === "messages"
					? ` · ${p.current.name} (${num(p.current.fetched ?? 0)} pesan diambil)`
					: scanningThreads ? ` · ${p.current.name} (${p.current.step === "archived" ? "arsip" : "aktif"}${p.current.pages ? `, ${num(p.current.pages)} halaman diperiksa` : ""})` : "")}
				{job.status === "done" && job.zip_sha256 ? ` · sha256 ${job.zip_sha256.slice(0, 12)}…` : ""}
			</div>
			{job.status === "done" && p.mediaRetryResult === "unchanged" && <p className="notice warn small">ZIP sebelumnya tetap tersedia. Percobaan ini belum menghasilkan arsip yang lebih lengkap.</p>}
			{(limited > 0 || partial > 0 || failedThreadLists > 0 || skippedMedia > 0) && (
				<p className="notice warn small" data-testid="export-history-limits">
					{[limited > 0 && `${num(limited)} channel mencapai batas 1.000 pesan`, partial > 0 && `${num(partial)} riwayat parsial`,
						failedThreadLists > 0 && `${num(failedThreadLists)} daftar thread gagal`, skippedMedia > 0 && `${num(skippedMedia)} file media dilewati`].filter(Boolean).join(" · ")}
				</p>
			)}
			{job.status === "failed" && (
				<p className="notice bad small" data-testid="export-error">
					{ERROR_TEXT[job.error || ""] || job.error}
					{Boolean(p.incompleteChannels) && ` ${num(p.incompleteChannels || 0)} percakapan${p.incompleteNames?.length ? ` (${p.incompleteNames.join(", ")})` : ""}.`}
					{flagged && p.flag ? ` ${readerBlockText({ code: job.error || "", kind: p.flag.kind, discordCode: p.flag.discordCode })}` : ""}
					{flagged ? " Cek akunnya dulu (lihat tab Akun), lalu klik Lanjutkan: export melanjutkan dari titik terakhir." : ""}
				</p>
			)}
			{job.status === "queued" && p.pausedFor === "read_budget" && p.retryAt && (
				<p className="notice warn small" data-testid="export-paused">
					Jeda: batas baca Discord untuk export tercapai (per jam / per 24 jam, supaya tidak membaca nonstop). Lanjut otomatis sekitar {clock(p.retryAt)}.
				</p>
			)}
			{job.status === "queued" && p.pausedFor === "browser_rate_limited" && p.retryAt && (
				<p className="notice warn small" data-testid="export-paused">
					Discord meminta jeda. Export lanjut otomatis sekitar {clock(p.retryAt)}.
				</p>
			)}
			{job.status === "queued" && p.retryAt && p.pausedFor !== "read_budget" && p.pausedFor !== "browser_rate_limited" && (
				<p className="notice warn small" data-testid="export-paused">
					Pembacaan Discord terputus. Export lanjut otomatis sekitar {clock(p.retryAt)}.
				</p>
			)}
			{err && <p className="notice bad small">{err}</p>}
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
	const [structureError, setStructureError] = useState<string | null>(null);
	const [serverSearch, setServerSearch] = useState("");
	const [guildIds, setGuildIds] = useState<Set<string>>(new Set());
	const [busy, setBusy] = useState<"custom" | "everything" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [allError, setAllError] = useState<string | null>(null);
	const [pending, setPending] = useState<{ body: Record<string, unknown>; estimate: ExportEstimate } | null>(null);
	const [understood, setUnderstood] = useState(false);
	const [jobsLoading, setJobsLoading] = useState(true);
	const [jobsError, setJobsError] = useState<string | null>(null);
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
			setJobsError(errorText(e));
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
		void api<Structure>("/structure").then(setStructure).catch((e) => setStructureError(errorText(e)));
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
			setAllError(errorText(e));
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
			setAllError(errorText(e));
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
			setError(e instanceof ApiError && e.code === "confirm_required" ? "Export ini besar: konfirmasi dulu." : errorText(e));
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
			setError(errorText(e));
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
	const recentLabel = validDays ? `${num(days)} hari terakhir` : "Beberapa hari terakhir";
	const inputIssue =
		scope === "recent" && !validDays ? "Masukkan jumlah hari antara 1 dan 3.650."
		: scope === "range" && !from && !to ? "Isi setidaknya satu tanggal."
		: scope === "range" && (!dateAllowed(from) || !dateAllowed(to)) ? "Pilih tanggal antara 2015 dan 2100."
		: scope === "range" && from && to && from > to ? "Tanggal akhir harus sama dengan atau setelah tanggal mulai."
		: servers === "selected" && !guildIds.size ? "Pilih minimal satu server."
		: !includeDms && servers === "none" ? "Pilih DM atau server untuk di-export."
		: null;
	const rangeLabel = scope === "recent" ? recentLabel
		: scope === "latest" ? "50 pesan terbaru per percakapan"
		: scope === "range" && !inputIssue ? `${from ? dateLabel.format(new Date(`${from}T00:00:00`)) : "Awal riwayat"} – ${to ? dateLabel.format(new Date(`${to}T00:00:00`)) : "Sekarang"}`
		: SCOPES.find((item) => item.id === scope)?.name;
	const sourceLabel = [
		includeDms && (includeRequests ? "DM, grup DM & permintaan pesan" : "DM & grup DM"),
		servers === "all" && "Semua server",
		servers === "selected" && guildIds.size > 0 && `${num(guildIds.size)} server`,
	].filter(Boolean).join(" + ") || "Belum dipilih";
	const search = serverSearch.trim().toLowerCase();
	const presentGuilds = structure?.guilds.filter((g) => g.present);
	const matchingGuilds = presentGuilds?.filter((g) => (g.name || g.id).toLowerCase().includes(search));

	return (
		<div className="stack">
			<div className="export-layout">
				<section className="card export-editor">
					<SectionHeading icon="archive" title="Siapkan arsip" />
					<fieldset className="export-fieldset" disabled={inReview || Boolean(busy)}>
						<legend>Riwayat pesan</legend>
						<div className="export-scope">
							{SCOPES.map((item) => (
								<label className="choice" key={item.id}>
									<input type="radio" name="scope" checked={scope === item.id} onChange={() => setScope(item.id)} data-testid={`scope-${item.id}`} />
									<span><strong>{item.id === "recent" ? recentLabel : item.name}</strong><small>{item.detail}</small></span>
								</label>
							))}
						</div>
						{scope === "recent" && (
							<label className="export-inline-field">
								<span>Jumlah hari</span>
								<input type="number" min={1} max={3650} step={1} value={daysInput} onChange={(e) => setDays(e.target.value)} />
							</label>
						)}
						{scope === "range" && (
							<div className="export-dates form">
								<label>Tanggal mulai<input type="date" value={from} min="2015-01-01" max={to || "2100-12-31"} onChange={(e) => setFrom(e.target.value)} /></label>
								<label>Tanggal akhir<input type="date" value={to} min={from || "2015-01-01"} max="2100-12-31" onChange={(e) => setTo(e.target.value)} /></label>
							</div>
						)}
					</fieldset>
					<fieldset className="export-fieldset" disabled={inReview || Boolean(busy)}>
						<legend>Sumber percakapan</legend>
						<label className="choice check-choice">
							<input type="checkbox" checked={includeDms} onChange={(e) => setIncludeDms(e.target.checked)} data-testid="include-dms" />
							<span><strong>DM & grup DM</strong></span>
						</label>
						<div className="export-server-options" role="group" aria-label="Server">
							<label><input type="radio" name="servers" checked={servers === "none"} onChange={() => setServers("none")} data-testid="servers-none" /> Tanpa server</label>
							<label><input type="radio" name="servers" checked={servers === "selected"} onChange={() => setServers("selected")} data-testid="servers-selected" /> Pilih server</label>
							<label><input type="radio" name="servers" checked={servers === "all"} onChange={() => setServers("all")} data-testid="servers-all" /> Semua server</label>
						</div>
						{servers === "selected" && (
							<div className="guild-pick">
								{structureError ? (
									<div className="row gap wrap">
										<span className="small" role="alert">{structureError}</span>
										<button className="btn small" type="button" onClick={loadServers}>Coba lagi</button>
									</div>
								) : !presentGuilds ? <p className="muted small" role="status">Memuat daftar server…</p>
								: presentGuilds.length === 0 ? <p className="muted small">Belum ada server yang tersedia.</p>
								: (
									<>
										<div className="row gap wrap between">
											<input type="search" aria-label="Cari server" placeholder="Cari server…" value={serverSearch} onChange={(e) => setServerSearch(e.target.value)} />
											<span className="small muted">{num(guildIds.size)} dipilih</span>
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
											{matchingGuilds?.length === 0 && <p className="muted small">Tidak ada server yang cocok.</p>}
										</div>
									</>
								)}
							</div>
						)}
					</fieldset>
					<fieldset className="export-fieldset" disabled={inReview || Boolean(busy)}>
						<legend>Isi arsip</legend>
						<label className="choice check-choice">
							<input type="checkbox" checked={includeMedia} onChange={(e) => setIncludeMedia(e.target.checked)} />
							<span><strong>Sertakan file & gambar</strong><small>Lampiran yang tersedia ikut masuk ke ZIP.</small></span>
						</label>
						<label className="choice check-choice">
							<input type="checkbox" checked={includeRequests} onChange={(e) => setIncludeRequests(e.target.checked)} data-testid="include-requests" />
							<span><strong>Sertakan permintaan pesan & spam</strong><small>Untuk DM, termasuk saat memilih Export semua.</small></span>
						</label>
					</fieldset>
				</section>
				<div className="stack export-aside">
					<section className="card export-summary">
						<SectionHeading icon="export" title="Ringkasan arsip" />
						<dl className="summary-list">
							<div><dt>Riwayat</dt><dd>{rangeLabel}</dd></div>
							<div><dt>Sumber</dt><dd>{sourceLabel}</dd></div>
							<div><dt>Lampiran</dt><dd>{includeMedia ? "Disertakan" : "Tidak disertakan"}</dd></div>
							<div><dt>Format</dt><dd>ZIP · HTML offline & JSON</dd></div>
						</dl>
						{error && <p className="notice bad" role="alert">{error}</p>}
						{blocked ? (
							<p className="notice bad small" data-testid="export-blocked">Pembacaan dijeda oleh Discord. <a href="#/akun">Periksa akun</a> untuk melanjutkan.</p>
						) : !connected ? (
							<p className="notice warn small"><a href="#/akun">Sambungkan akun Discord</a> untuk memulai export.</p>
						) : active ? (
							<p className="notice small">Export sedang berjalan. <button className="text-button" type="button" onClick={showHistory}>Lihat progres</button></p>
						) : inputIssue ? <p className="notice small">{inputIssue}</p> : null}
						{pending && (
							<div className="confirm-box" data-testid="export-confirm" tabIndex={-1} ref={confirmation}>
								<p className="strong">Konfirmasi export besar</p>
								<EstimateText estimate={pending.estimate} />
								<p>Discord bisa meminta verifikasi atau membatasi akun. Export bisa dilanjutkan setelah akun diperiksa.</p>
								<label>
									<input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} data-testid="export-understood" /> Saya paham risikonya
								</label>
								<div className="row gap wrap">
									<button className="btn primary" type="button" disabled={!understood || unavailable} onClick={confirmBig} data-testid="export-confirm-go">Mulai export besar</button>
									<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={closeConfirm} data-testid="export-confirm-cancel">Batal</button>
								</div>
							</div>
						)}
						<button className="btn primary export-submit" type="button" onClick={start} disabled={unavailable || inReview || Boolean(inputIssue)} data-testid="btn-export">
							<Icon name="export" />{busy === "custom" && !inReview ? "Menyiapkan…" : "Mulai export"}
						</button>
						<p className="hint" data-testid="export-hint">Percakapan yang dibuka di Discord Web bisa tertandai sudah dibaca. Export berjalan di latar belakang dan tetap memiliki risiko pembatasan dari Discord.</p>
					</section>
					<section className="card" data-testid="export-all-card">
						<SectionHeading icon="server" title="Export semua">Seluruh riwayat channel teks, pengumuman, forum, media, dan DM, termasuk thread dan lampiran.</SectionHeading>
						{allError && <p className="notice bad" role="alert">{allError}</p>}
						{allPending ? (
							<div className="confirm-box" data-testid="export-all-confirm" tabIndex={-1} ref={confirmation}>
								<p className="strong">Konfirmasi export semua</p>
								<EstimateText estimate={allPending.estimate} />
								<p>Discord bisa meminta verifikasi atau membatasi akun. Export bisa dilanjutkan setelah akun diperiksa.</p>
								<div className="row gap wrap">
									<button className="btn primary" type="button" disabled={unavailable} onClick={confirmAll} data-testid="export-all-go">Ya, export semua</button>
									<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => { setAllPending(null); setAllError(null); }} data-testid="export-all-cancel">Batal</button>
								</div>
							</div>
						) : (
							<button className="btn" type="button" onClick={startAll} disabled={unavailable || inReview} data-testid="btn-export-all">
								{busy === "everything" ? "Menghitung…" : "Lihat perkiraan"} <Icon name="arrow" />
							</button>
						)}
					</section>
				</div>
			</div>
			<section className="card export-history" tabIndex={-1} ref={history} aria-label="Riwayat export">
				<SectionHeading icon="clock" title="Riwayat export" />
				{jobsError && <p className="notice bad" role="alert">{jobsError} <button className="text-button" type="button" onClick={() => void load()}>Muat ulang</button></p>}
				{jobs.length > 0 ? (
					<ul className="jobs">
						{jobs.map((j) => <JobCard key={j.id} job={j} onChange={() => load()} />)}
					</ul>
				) : jobsLoading ? <p className="muted" role="status">Memuat riwayat…</p>
				: !jobsError && <EmptyState icon="archive" title="Belum ada arsip">Progres dan tautan unduhan akan muncul di sini.</EmptyState>}
			</section>
		</div>
	);
}
