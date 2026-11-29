import { useCallback, useEffect, useState } from "react";
import { ApiError, api, errorText } from "../api";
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
	account_restricted: "Discord menolak akses akun, export dihentikan supaya akun tidak makin dicurigai.",
	captcha_required: "Discord minta captcha, export dihentikan.",
	ip_rate_limited: "Alamat internet server ini diblokir sementara oleh Discord / Cloudflare, export dihentikan.",
};

// B6: above this many Discord calls (at least), or a window longer than this many days / with no start, the owner
// confirms the export explicitly (the server asks the same above 1000 calls / 90 days).
const CONFIRM_ABOVE_CALLS = 300;
const CONFIRM_ABOVE_DAYS = 90;

function percent(job: ExportJob) {
	const p = job.progress || {};
	if (job.status === "done") return 100;
	const phase = p.phase || job.phase || "snapshot";
	if (phase === "snapshot") return 2;
	if (phase === "threads") return 5 + 10 * ((p.threadParentsDone || 0) / Math.max(1, p.threadParents || 1));
	if (phase === "messages") return 15 + 60 * ((p.channelsDone || 0) / Math.max(1, p.channelsTotal || 1));
	if (phase === "media") return 80;
	if (phase === "build") return 85 + 14 * ((p.build?.chunksDone || 0) / Math.max(1, p.build?.chunksTotal || 1));
	return 0;
}

function describeOptions(o: ExportJob["options"]) {
	if (o.preset === "everything") return `Export semua${o.includeRequests ? " (termasuk permintaan pesan & spam)" : ""}${o.includeMedia === false ? " · tanpa media" : ""}`;
	const range =
		o.scope === "all"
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
	const likelyMs = estimate.duration?.likelyMs ?? estimate.minMinutes * 60_000;
	const minMs = estimate.duration?.minMs ?? likelyMs;
	return (
		<>
			<p data-testid="estimate-calls">
				Perkiraan: sekitar <span className="strong">{num(calls?.likely ?? estimate.minCalls)}</span> permintaan baca ke Discord (paling sedikit{" "}
				{num(calls?.min ?? estimate.minCalls)}), untuk {num(estimate.channels)} channel / DM / thread
				{estimate.servers ? ` di ${num(estimate.servers)} server` : ""}
				{estimate.dms ? ` (termasuk ${num(estimate.dms)} DM)` : ""}.
				{estimate.messages
					? unknown
						? ` Pesan yang sudah diketahui: ${num(estimate.messages.likely)}; isi ${num(unknown)} channel lainnya belum diketahui.`
						: ` Kira-kira ${num(estimate.messages.likely)} pesan.`
					: ""}
			</p>
			{estimate.media && (
				<p data-testid="estimate-media">
					File & gambar: sekitar {num(estimate.media.likely)} unduhan (perkiraan kasar; dari server file Discord, tidak dihitung batas baca)
					{calls?.mediaRefresh ? `, plus ${num(calls.mediaRefresh)} baca untuk memperbarui link file yang kedaluwarsa (link file Discord berlaku ~24 jam)` : ""}.
				</p>
			)}
			<p data-testid="estimate-duration">
				Waktu: sekitar <span className="strong">{duration(likelyMs)}</span>
				{minMs < likelyMs ? ` (paling cepat ${duration(minMs)})` : ""}
				{caps ? `. Export memakai paling banyak ${num(caps.perHour)} baca per jam dan ${num(caps.perDay)} per 24 jam (sisa dari batas 1.000 / 8.000 untuk pantauan live)` : ""}.
			</p>
			{unknown > 0 && (
				<p className="small muted" data-testid="estimate-unknown">
					{num(unknown)} channel belum ada datanya, jadi dihitung 1 halaman masing-masing: kalau channel itu ramai, export bisa jauh lebih lama dari perkiraan ini.
				</p>
			)}
		</>
	);
}

function JobCard({ job, onChange }: { job: ExportJob; onChange: () => void }) {
	const p = job.progress || {};
	const active = job.status === "queued" || job.status === "running";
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
				<div>
					<span className={`tag ${job.status === "done" ? "ok" : job.status === "failed" ? "bad" : ""}`}>{STATUS_TEXT[job.status]}</span>{" "}
					<span className="strong">{PHASE_TEXT[p.phase || job.phase || ""] || p.phase}</span>
					<div className="muted small">
						Dibuat {fmtTime(job.created_at)} · {describeOptions(job.options)}
					</div>
				</div>
				<div className="row gap">
					{active && (
						<button className="btn ghost" type="button" onClick={cancel}>
							Batalkan
						</button>
					)}
					{job.status === "done" && (
						<a className="btn primary" href={`/api/export/${job.id}/download`} data-testid="export-download">
							Download ZIP ({bytes(job.zip_bytes)})
						</a>
					)}
					{(job.status === "failed" || job.status === "cancelled") && (
						<button className="btn" type="button" data-testid="export-resume" onClick={() => call(() => api(`/export/${job.id}/resume`, { method: "POST" }))}>
							Lanjutkan
						</button>
					)}
					{!active && (
						<button className="btn ghost" type="button" onClick={remove}>
							Hapus
						</button>
					)}
				</div>
			</div>
			{active && (
				<div className="progress" role="progressbar" aria-valuenow={Math.round(percent(job))} aria-valuemin={0} aria-valuemax={100}>
					<div style={{ width: `${percent(job)}%` }} />
				</div>
			)}
			<div className="muted small" data-testid="export-counts">
				{p.channelsTotal ? `Channel ${p.channelsDone || 0}/${p.channelsTotal}` : ""}
				{p.messages ? ` · ${Number(p.messages).toLocaleString("id-ID")} pesan` : ""}
				{p.media ? ` · media ${p.media.done} ok${p.media.failed ? `, ${p.media.failed} gagal` : ""}${p.media.tooLarge ? `, ${p.media.tooLarge} terlalu besar` : ""}` : ""}
				{active && p.current?.name ? ` · sekarang: ${p.current.name}${p.current.fetched ? ` (${p.current.fetched})` : ""}` : ""}
				{job.status === "done" && job.zip_sha256 ? ` · sha256 ${job.zip_sha256.slice(0, 12)}…` : ""}
			</div>
			{job.status === "failed" && (
				<p className="notice bad small" data-testid="export-error">
					{ERROR_TEXT[job.error || ""] || job.error}
					{flagged && p.flag ? ` ${readerBlockText({ code: job.error || "", kind: p.flag.kind, discordCode: p.flag.discordCode })}` : ""}
					{flagged ? " Cek akunnya dulu (lihat tab Akun), lalu klik Lanjutkan: export melanjutkan dari titik terakhir." : ""}
				</p>
			)}
			{job.status === "queued" && p.pausedFor === "read_budget" && p.retryAt && (
				<p className="notice warn small" data-testid="export-paused">
					Jeda: batas baca Discord untuk export tercapai (per jam / per 24 jam, supaya tidak membaca nonstop). Lanjut otomatis sekitar {clock(p.retryAt)}.
				</p>
			)}
			{err && <p className="notice bad small">{err}</p>}
		</li>
	);
}

export function ExportPage({ status }: { status: Status | null }) {
	const defaultDays = status?.exportDefaults?.days || 30;
	const [jobs, setJobs] = useState<ExportJob[]>([]);
	const [scope, setScope] = useState<"recent" | "range" | "all">("recent");
	const [days, setDays] = useState<number>(defaultDays);
	const [from, setFrom] = useState("");
	const [to, setTo] = useState("");
	const [includeMedia, setIncludeMedia] = useState(true);
	const [includeDms, setIncludeDms] = useState(true);
	const [includeRequests, setIncludeRequests] = useState(false);
	const [allPending, setAllPending] = useState<{ body: Record<string, unknown>; estimate: ExportEstimate } | null>(null);
	const [servers, setServers] = useState<"none" | "selected" | "all">("none");
	const [structure, setStructure] = useState<Structure | null>(null);
	const [guildIds, setGuildIds] = useState<Set<string>>(new Set());
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState<{ body: Record<string, unknown>; estimate: ExportEstimate } | null>(null);
	const [understood, setUnderstood] = useState(false);
	// The confirm box always describes exactly what will be sent: any change of an option closes it (review 2026-11-24).
	const closeConfirm = () => {
		setPending(null);
		setUnderstood(false);
	};
	useEffect(closeConfirm, [scope, days, from, to, includeMedia, includeDms, includeRequests, servers, guildIds]);
	useEffect(() => setAllPending(null), [includeRequests]);

	const load = useCallback(async (background = false) => {
		setJobs(await api<ExportJob[]>("/export", { background }).catch(() => []));
	}, []);

	useEffect(() => {
		void load();
		const offs = [
			socket.on("export.progress", (u: { id: string; status: ExportJob["status"]; progress: ExportJob["progress"]; zipName?: string; zipBytes?: number; error?: string }) => {
				setJobs((prev) => {
					const found = prev.some((j) => j.id === u.id);
					if (!found || u.status !== prev.find((j) => j.id === u.id)?.status) void load(true);
					return prev.map((j) => (j.id === u.id ? { ...j, status: u.status, progress: u.progress, phase: u.progress?.phase || j.phase } : j));
				});
			}),
			socket.on("__open", () => void load(true)),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [load]);

	useEffect(() => {
		if (servers === "selected" && !structure) api<Structure>("/structure").then(setStructure);
	}, [servers, structure]);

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
	const startAll = async () => {
		setBusy(true);
		setError(null);
		try {
			const b = everything();
			setAllPending({ body: b, estimate: await api<ExportEstimate>("/export/estimate", { method: "POST", body: b }) });
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};
	const confirmAll = async () => {
		if (!allPending) return;
		setBusy(true);
		setError(null);
		try {
			await api("/export", { method: "POST", body: { ...allPending.body, confirm: true } });
			setAllPending(null);
			await load();
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};

	const create = async (b: Record<string, unknown>) => {
		await api("/export", { method: "POST", body: b });
		setPending(null);
		setUnderstood(false);
		await load();
	};

	const start = async () => {
		setBusy(true);
		setError(null);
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
			setBusy(false);
		}
	};

	const confirmBig = async () => {
		if (!pending) return;
		setBusy(true);
		setError(null);
		try {
			await create({ ...pending.body, confirm: true });
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};

	const active = jobs.some((j) => j.status === "queued" || j.status === "running");
	const connected = status?.connection.state === "connected";
	const blocked = Boolean(status?.readerBlock);

	return (
		<div className="stack">
			<section className="card" data-testid="export-all-card">
				<h2>Export semua</h2>
				<p className="muted">
					Sekali klik: seluruh riwayat semua server (channel, thread, post forum), semua DM & grup DM yang ada di panel Direct Messages, plus file & gambar. Satu ZIP
					dengan arsip HTML yang bisa dibuka offline dan data JSON mentah.
				</p>
				<label className="small">
					<input type="checkbox" checked={includeRequests} onChange={(e) => setIncludeRequests(e.target.checked)} disabled={Boolean(allPending)} data-testid="include-requests" />{" "}
					Sertakan juga permintaan pesan & spam (tidak ada di panel Direct Messages; default: tidak)
				</label>
				{allPending ? (
					<div className="confirm-box" data-testid="export-all-confirm">
						<p className="strong">Export semua?</p>
						<EstimateText estimate={allPending.estimate} />
						<p>
							Membaca sebanyak ini dari satu akun bisa membuat Discord minta verifikasi atau membatasi akun. Kalau itu terjadi, export langsung berhenti dan bisa
							dilanjutkan nanti. Boleh ditinggal; lanjut sendiri kalau server restart.
						</p>
						<div className="row gap">
							<button className="btn primary" type="button" disabled={busy} onClick={confirmAll} data-testid="export-all-go">
								Ya, export semua
							</button>
							<button className="btn ghost" type="button" onClick={() => setAllPending(null)} data-testid="export-all-cancel">
								Batal
							</button>
						</div>
					</div>
				) : (
					<button className="btn primary big" type="button" onClick={startAll} disabled={busy || active || !connected || blocked || Boolean(pending)} data-testid="btn-export-all">
						Export semua
					</button>
				)}
			</section>
			<section className="card">
				<h2>Atau pilih sendiri</h2>
				<p className="muted">Default-nya kecil: DM {defaultDays} hari terakhir. Server dan seluruh riwayat dipilih sendiri.</p>
				<fieldset className="options" disabled={Boolean(pending)}>
					<legend className="small muted">Rentang waktu</legend>
					<label>
						<input type="radio" name="scope" checked={scope === "recent"} onChange={() => setScope("recent")} data-testid="scope-recent" />{" "}
						<input
							type="number"
							min={1}
							max={3650}
							value={days}
							onChange={(e) => setDays(Math.max(1, Math.min(3650, Number(e.target.value) || 1)))}
							style={{ width: "5em" }}
							aria-label="Jumlah hari"
						/>{" "}
						hari terakhir (disarankan)
					</label>
					<label>
						<input type="radio" name="scope" checked={scope === "range"} onChange={() => setScope("range")} data-testid="scope-range" /> Rentang tanggal
					</label>
					{scope === "range" && (
						<div className="row gap">
							<label>
								Dari <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
							</label>
							<label>
								Sampai <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
							</label>
						</div>
					)}
					<label>
						<input type="radio" name="scope" checked={scope === "all"} onChange={() => setScope("all")} data-testid="scope-all" /> Semua riwayat (bisa berjam-jam
						sampai berhari-hari, risiko lebih besar)
					</label>
				</fieldset>
				<fieldset className="options" disabled={Boolean(pending)}>
					<legend className="small muted">Sumber</legend>
					<label>
						<input type="checkbox" checked={includeDms} onChange={(e) => setIncludeDms(e.target.checked)} data-testid="include-dms" /> DM & grup DM
					</label>
					<label>
						<input type="radio" name="servers" checked={servers === "none"} onChange={() => setServers("none")} data-testid="servers-none" /> Tanpa server
					</label>
					<label>
						<input type="radio" name="servers" checked={servers === "selected"} onChange={() => setServers("selected")} data-testid="servers-selected" /> Pilih
						server tertentu
					</label>
					{servers === "selected" && structure && (
						<div className="guild-pick">
							{structure.guilds
								.filter((g) => g.present)
								.map((g) => (
									<label key={g.id}>
										<input
											type="checkbox"
											checked={guildIds.has(g.id)}
											onChange={() =>
												setGuildIds((prev) => {
													const next = new Set(prev);
													if (next.has(g.id)) next.delete(g.id);
													else next.add(g.id);
													return next;
												})
											}
										/>{" "}
										{g.name || g.id}
									</label>
								))}
						</div>
					)}
					<label>
						<input type="radio" name="servers" checked={servers === "all"} onChange={() => setServers("all")} data-testid="servers-all" /> Semua server (berat)
					</label>
					<label>
						<input type="checkbox" checked={includeMedia} onChange={(e) => setIncludeMedia(e.target.checked)} /> Sertakan file & gambar
					</label>
				</fieldset>
				{error && <p className="notice bad">{error}</p>}
				{blocked && (
					<p className="notice bad small" data-testid="export-blocked">
						Pembacaan data sedang dihentikan karena Discord menolak akses akun. Cek di tab Akun dulu.
					</p>
				)}
				{!connected && <p className="notice warn small">Akun Discord harus tersambung untuk mengambil data.</p>}
				{pending && (
					<div className="confirm-box" data-testid="export-confirm">
						<p className="strong">Export besar</p>
						<EstimateText estimate={pending.estimate} />
						<p>
							Membaca sebanyak ini dari satu akun bisa membuat Discord minta verifikasi atau membatasi akun. Kalau itu terjadi, export langsung berhenti dan bisa
							dilanjutkan nanti.
						</p>
						<label>
							<input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} data-testid="export-understood" /> Saya paham risikonya
						</label>
						<div className="row gap">
							<button className="btn primary" type="button" disabled={!understood || busy} onClick={confirmBig} data-testid="export-confirm-go">
								Ya, mulai export besar
							</button>
							<button className="btn ghost" type="button" onClick={closeConfirm} data-testid="export-confirm-cancel">
								Batal
							</button>
						</div>
					</div>
				)}
				<button className="btn primary big" type="button" onClick={start} disabled={busy || active || !connected || blocked || Boolean(pending)} data-testid="btn-export">
					Mulai export
				</button>
				<p className="hint" data-testid="export-hint">
					Berjalan pelan di latar belakang supaya lebih aman, tapi tetap ada risiko akun dibatasi Discord, apalagi untuk export besar. Kalau Discord minta
					verifikasi atau menolak akses, export langsung berhenti dan bisa dilanjutkan setelah akunnya dicek. Boleh ditinggal; lanjut sendiri kalau server restart.
				</p>
			</section>
			<section className="card">
				<h2>Riwayat export</h2>
				{jobs.length === 0 ? (
					<p className="muted">Belum ada.</p>
				) : (
					<ul className="jobs">
						{jobs.map((j) => (
							<JobCard key={j.id} job={j} onChange={() => load()} />
						))}
					</ul>
				)}
			</section>
		</div>
	);
}
