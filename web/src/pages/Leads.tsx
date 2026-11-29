import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { clock, fmtTime } from "../format";
import type { Lead, Status } from "../types";
import { socket } from "../ws";

type View = "approved" | "ember" | "rejected" | "pending" | "failed";
interface Counts {
	approved: number;
	approved_new: number;
	ember: number;
	rejected: number;
	pending: number;
	failed: number;
}

const VIEWS: [View, string][] = [
	["approved", "Lolos"],
	["ember", "Ember (T4)"],
	["rejected", "Ditolak"],
	["pending", "Antrian"],
	["failed", "Gagal"],
];

const CODE_TEXT: Record<string, string> = {
	ai_not_configured: "AI belum tersambung",
	ai_unreachable: "AI tidak terjangkau (tunnel ke gateway kantor mati), menunggu",
	ai_quota: "Kuota AI habis, menunggu kuota",
	ai_paused: "AI kantor sedang error, penilaian dijeda (percobaan tidak hangus)",
	timeout: "AI kelamaan",
	rate_limited: "AI dibatasi",
	http_5xx: "AI error",
	auth: "Kunci AI ditolak gateway",
	transport: "AI tidak terjangkau",
	schema_violation: "Jawaban AI tidak sesuai format",
	parse_error: "Jawaban AI bukan JSON",
	empty_reply: "Jawaban AI kosong",
	filter_missing: "Filter belum ada",
	filter_invalid: "Filter tidak valid",
};

function labels(lead: Lead) {
	const out: string[] = [];
	const ember = lead.reason?.match(/^\[EMBER:([^\]]{1,40})\]/)?.[1];
	if (ember) out.push(`EMBER:${ember}`);
	if (lead.reason?.startsWith("[REV-SHARE]") || (lead.rev_share && !lead.non_dev)) out.push("REV-SHARE");
	if (lead.reason?.startsWith("[NON-DEV]") || lead.non_dev) out.push("NON-DEV");
	if (lead.low_confidence) out.push("ragu");
	if (lead.nsfw) out.push("NSFW");
	return [...new Set(out)];
}

function LeadCard({ lead, onUpdate }: { lead: Lead; onUpdate: (l: Lead) => void }) {
	const [open, setOpen] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const setStatus = async (status: Lead["status"]) => {
		try {
			onUpdate(await api<Lead>(`/leads/${lead.id}/status`, { method: "POST", body: { status } }));
		} catch (e) {
			setError(errorText(e));
		}
	};
	const retry = async () => {
		await api(`/leads/${lead.id}/retry`, { method: "POST" }).catch((e) => setError(errorText(e)));
	};
	// R3: a DM / group DM lead has no server: "Direct Message · <who wrote it>"
	const where = lead.guild_id
		? [lead.server_name, lead.channel_name ? `#${lead.channel_name}` : null].filter(Boolean).join(" · ")
		: [lead.server_name || "Direct Message", lead.channel_name, lead.author_name].filter(Boolean).join(" · ");
	return (
		<li className={`lead ${lead.status}`} data-testid="lead" data-verdict={lead.verdict || ""} data-state={lead.state} data-id={lead.id}>
			<div className="row between">
				<div className="row gap wrap">
					{lead.verdict === "approved" && lead.tier && <span className={`tier t${lead.tier}`}>{lead.tier === 4 ? "EMBER" : `T${lead.tier}`}</span>}
					{lead.verdict === "rejected" && <span className="tag bad">ditolak</span>}
					{lead.state !== "judged" && <span className="tag">{lead.state === "failed" ? "gagal" : "antri"}</span>}
					{labels(lead).map((l) => (
						<span key={l} className="tag warn">
							{l}
						</span>
					))}
					{lead.status !== "new" && <span className="tag ok">{lead.status === "contacted" ? "sudah dihubungi" : "diabaikan"}</span>}
				</div>
				<span className="muted small">{fmtTime(lead.posted_at)}</span>
			</div>
			<div className="lead-title">{lead.work_summary || lead.thread_title || lead.body.split("\n")[0].slice(0, 140)}</div>
			<div className="muted small">
				{where}
				{lead.thread_title ? ` › ${lead.thread_title}` : ""}
				{lead.rate && lead.rate !== "Unknown" ? ` · ${lead.rate}` : ""}
				{lead.engine && lead.engine !== "Unknown" ? ` · ${lead.engine}` : ""}
			</div>
			{lead.reason && <p className="lead-reason">{lead.reason}</p>}
			{lead.error_code && lead.state !== "judged" && <p className="notice warn small">{CODE_TEXT[lead.error_code] || lead.error_code}</p>}
			{open && <pre className="lead-body">{lead.body}</pre>}
			{error && <p className="notice bad small">{error}</p>}
			<div className="row gap wrap">
				<button className="btn ghost small" type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
					{open ? "Tutup isi" : "Lihat isi"}
				</button>
				{lead.url && (
					<a className="btn ghost small" href={lead.url} target="_blank" rel="noopener noreferrer">
						<Icon name="external" /> Buka di Discord
					</a>
				)}
				{lead.status !== "contacted" && (
					<button className="btn small" type="button" onClick={() => setStatus("contacted")} data-testid="lead-contacted">
						Sudah dihubungi
					</button>
				)}
				{lead.status !== "ignored" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("ignored")} data-testid="lead-ignore">
						Abaikan
					</button>
				)}
				{lead.status !== "new" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("new")}>
						Kembalikan
					</button>
				)}
				{lead.state === "failed" && (
					<button className="btn ghost small" type="button" onClick={retry}>
						Coba lagi
					</button>
				)}
			</div>
		</li>
	);
}

export function LeadsPage({ status, refresh }: { status: Status | null; refresh?: (bg?: boolean) => Promise<void> }) {
	const [view, setView] = useState<View>("approved");
	const [statusFilter, setStatusFilter] = useState<"" | Lead["status"]>("");
	const [items, setItems] = useState<Lead[]>([]);
	const [counts, setCounts] = useState<Counts | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);

	const load = useCallback(
		async (background = false) => {
			const qs = new URLSearchParams({ view, limit: "100", ...(statusFilter ? { status: statusFilter } : {}) });
			try {
				const r = await api<{ items: Lead[]; counts: Counts }>(`/leads?${qs}`, { background });
				setItems(r.items);
				setCounts(r.counts);
				setLoadError(null);
			} catch (e) {
				setLoadError(errorText(e));
			}
		},
		[view, statusFilter],
	);

	useEffect(() => {
		void load();
		let t: number | null = null;
		const soon = () => {
			if (t !== null) return;
			t = window.setTimeout(() => {
				t = null;
				void load(true);
				void refresh?.(true); // quota / pause numbers
			}, 400);
		};
		const offs = [socket.on("lead.new", soon), socket.on("lead.updated", soon), socket.on("__open", soon)];
		// The quota window moves with time: refresh the numbers every 30 s while the page is open.
		const every = window.setInterval(() => void refresh?.(true), 30_000);
		return () => {
			for (const off of offs) off();
			if (t !== null) window.clearTimeout(t);
			window.clearInterval(every);
		};
	}, [load, refresh]);

	const aiReady = status ? (status.ai.mode === "own" ? status.ai.own.configured : status.ai.office.configured) : true;
	const aiReachable = status ? status.ai.mode === "own" || status.ai.office.reachable !== false : true;
	const quota = status?.leads?.quota || null;
	const breaker = status?.leads?.breaker || null;

	return (
		<div className="stack">
			<section className="card">
				<div className="row between wrap">
					<SectionHeading icon="leads" title="Kotak masuk leads" />
					<a href="#/live" className="btn ghost"><Icon name="live" /> Atur sumber leads</a>
				</div>
				{!aiReady && (
					<p className="notice warn" data-testid="ai-missing">
						AI belum tersambung. Post baru masuk antrean. <a href="#/pengaturan">Atur layanan AI</a>
					</p>
				)}
				{aiReady && !aiReachable && (
					<p className="notice warn" data-testid="ai-unreachable">
						AI kantor sedang tidak terjangkau (tunnel). Post tetap dicatat dan dinilai otomatis begitu tersambung lagi.
					</p>
				)}
				{quota && (
					<p className="muted small quota" data-testid="ai-quota">
						Panggilan AI: {quota.hour.used}/{quota.hour.cap} per jam · {quota.day.used}/{quota.day.cap} per 24 jam (batas keras, AI kantor dipakai bersama jala)
					</p>
				)}
				{quota?.capped && (
					<p className="notice warn" data-testid="ai-capped">
						Kuota AI tercapai ({quota.cappedBy === "day" ? `${quota.day.used}/${quota.day.cap} per 24 jam` : `${quota.hour.used}/${quota.hour.cap} per jam`}). Penilaian berhenti dulu
						{quota.resumesAt ? `, lanjut otomatis sekitar ${clock(quota.resumesAt)}` : ""}. Post baru tetap dicatat di Antrian.
					</p>
				)}
				{breaker && (
					<p className="notice warn" data-testid="ai-paused">
						AI kantor sedang bermasalah ({CODE_TEXT[breaker.code] || breaker.code}). Penilaian dijeda sampai {clock(breaker.until)}, lalu dicoba satu post dulu. Tidak
						ada percobaan yang hangus.
					</p>
				)}
				<div className="row gap wrap list-toolbar">
					<div className="seg" role="group" aria-label="Tampilan">
						{VIEWS.map(([v, label]) => (
							<button key={v} type="button" aria-pressed={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)} data-testid={`view-${v}`}>
								{label}{counts && <span className="seg-count">{counts[v]}</span>}
							</button>
						))}
					</div>
					<select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} aria-label="Status tindak lanjut">
						<option value="">Semua status</option>
						<option value="new">Baru</option>
						<option value="contacted">Sudah dihubungi</option>
						<option value="ignored">Diabaikan</option>
					</select>
				</div>
				{loadError && <p className="notice bad" role="alert">{loadError} <button className="text-button" type="button" onClick={() => void load()}>Coba lagi</button></p>}
				{items.length === 0 ? (
					!loadError && (counts ? <EmptyState icon="leads" title="Belum ada leads di tampilan ini">Aktifkan leads pada channel atau DM di halaman Live.</EmptyState> : <p className="muted" role="status">Memuat leads…</p>)
				) : (
					<ul className="leads" data-testid="leads">
						{items.map((l) => (
							<LeadCard key={l.id} lead={l} onUpdate={(u) => setItems((prev) => prev.map((p) => (p.id === u.id ? u : p)))} />
						))}
					</ul>
				)}
				{status?.leadFilter.version && (
					<details className="technical-details">
						<summary>Detail filter lead</summary>
						<p className="muted small">Versi {status.leadFilter.version} · {status.leadFilter.model} · tingkat penalaran {status.leadFilter.effort}</p>
					</details>
				)}
			</section>
		</div>
	);
}
