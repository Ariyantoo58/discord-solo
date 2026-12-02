import { api, errorMessage } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { clock, fmtTime } from "../format";
import { message, t, text, type LocalizedMessage } from "../i18n";
import type { Lead, Status } from "../types";
import { socket } from "../ws";
import { useCallback, useEffect, useState } from "react";

type View = "approved" | "ember" | "rejected" | "pending" | "failed";
interface Counts {
	approved: number;
	approved_new: number;
	ember: number;
	rejected: number;
	pending: number;
	failed: number;
}

const VIEWS: [View, LocalizedMessage][] = [
	["approved", message("Approved", "Lolos")],
	["ember", message("Ember (T4)", "Ember (T4)")],
	["rejected", message("Rejected", "Ditolak")],
	["pending", message("Queued", "Antrian")],
	["failed", message("Failed", "Gagal")],
];

const CODE_TEXT: Record<string, LocalizedMessage> = {
	ai_not_configured: message("AI is disconnected", "AI belum tersambung"),
	ai_unreachable: message("Waiting for the AI service", "Layanan AI tidak terjangkau, menunggu"),
	ai_quota: message("Waiting for the AI quota to reset", "Kuota AI habis, menunggu kuota"),
	ai_paused: message("AI review paused after an error", "Layanan AI bermasalah, penilaian dijeda"),
	timeout: message("AI request timed out", "AI kelamaan"),
	rate_limited: message("AI rate limited", "AI dibatasi"),
	http_5xx: message("AI error", "AI error"),
	auth: message("Sign in to the Claude account again", "Akun Claude perlu login ulang"),
	transport: message("AI service unavailable", "AI tidak terjangkau"),
	schema_violation: message("Unexpected AI response format", "Jawaban AI tidak sesuai format"),
	parse_error: message("AI response is not JSON", "Jawaban AI bukan JSON"),
	empty_reply: message("Empty AI response", "Jawaban AI kosong"),
	filter_missing: message("No filter configured", "Filter belum ada"),
	filter_invalid: message("Invalid filter", "Filter tidak valid"),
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
	const [error, setError] = useState<LocalizedMessage | null>(null);
	const setStatus = async (status: Lead["status"]) => {
		try {
			onUpdate(await api<Lead>(`/leads/${lead.id}/status`, { method: "POST", body: { status } }));
		} catch (e) {
			setError(errorMessage(e));
		}
	};
	const retry = async () => {
		await api(`/leads/${lead.id}/retry`, { method: "POST" }).catch((e) => setError(errorMessage(e)));
	};
	// R3: a DM / group DM lead has no server: "Direct Message · <who wrote it>"
	const where = lead.guild_id
		? [lead.server_name, lead.channel_name ? `#${lead.channel_name}` : null].filter(Boolean).join(" · ")
		: [lead.server_name || t("Direct Message", "Pesan langsung"), lead.channel_name, lead.author_name].filter(Boolean).join(" · ");
	return (
		<li className={`lead ${lead.status}`} data-testid="lead" data-verdict={lead.verdict || ""} data-state={lead.state} data-id={lead.id}>
			<h3 className="lead-title">{lead.work_summary || lead.thread_title || lead.body.split("\n")[0].slice(0, 140)}</h3>
			<div className="result-meta muted small">
				<span>
					{where}
					{lead.thread_title ? ` › ${lead.thread_title}` : ""}
					{lead.rate && lead.rate !== "Unknown" ? ` · ${lead.rate}` : ""}
					{lead.engine && lead.engine !== "Unknown" ? ` · ${lead.engine}` : ""}
				</span>
				<time dateTime={lead.posted_at || undefined}>{fmtTime(lead.posted_at)}</time>
			</div>
			<div className="row gap wrap result-tags">
					{lead.verdict === "approved" && lead.tier && <span className={`tier t${lead.tier}`}>{lead.tier === 4 ? "EMBER" : `T${lead.tier}`}</span>}
					{lead.verdict === "rejected" && <span className="tag bad">{t("rejected", "ditolak")}</span>}
					{lead.state !== "judged" && <span className="tag">{lead.state === "failed" ? "gagal" : "antri"}</span>}
					{labels(lead).map((l) => (
						<span key={l} className="tag warn">
							{l}
						</span>
					))}
					{lead.status !== "new" && <span className="tag ok">{lead.status === "contacted" ? t("contacted", "sudah dihubungi") : t("ignored", "diabaikan")}</span>}
			</div>
			{lead.reason && <p className="lead-reason">{lead.reason}</p>}
			{lead.error_code && lead.state !== "judged" && <p className="notice warn small">{text(CODE_TEXT[lead.error_code]) || lead.error_code}</p>}
			{open && <pre className="lead-body">{lead.body}</pre>}
			{error && <p className="notice bad small">{text(error)}</p>}
			<div className="row gap wrap result-actions">
				<button className="btn ghost small" type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
					{open ? t("Hide message", "Tutup isi") : t("View message", "Lihat isi")}
				</button>
				{lead.url && (
					<a className="btn ghost small" href={lead.url} target="_blank" rel="noopener noreferrer">
						<Icon name="external" />{t(" Open in Discord", " Buka di Discord")}
					</a>
				)}
				{lead.status !== "contacted" && (
					<button className="btn small" type="button" onClick={() => setStatus("contacted")} data-testid="lead-contacted">
						{t("Mark contacted", "Sudah dihubungi")}
					</button>
				)}
				{lead.status !== "ignored" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("ignored")} data-testid="lead-ignore">
						{t("Ignore", "Abaikan")}
					</button>
				)}
				{lead.status !== "new" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("new")}>
						{t("Restore", "Kembalikan")}
					</button>
				)}
				{lead.state === "failed" && (
					<button className="btn ghost small" type="button" onClick={retry}>
						{t("Try again", "Coba lagi")}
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
	const [loadError, setLoadError] = useState<LocalizedMessage | null>(null);

	const load = useCallback(
		async (background = false) => {
			const qs = new URLSearchParams({ view, limit: "100", ...(statusFilter ? { status: statusFilter } : {}) });
			try {
				const r = await api<{ items: Lead[]; counts: Counts }>(`/leads?${qs}`, { background });
				setItems(r.items);
				setCounts(r.counts);
				setLoadError(null);
			} catch (e) {
				setLoadError(errorMessage(e));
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

	const aiReady = status?.ai.claude.configured ?? true;
	const quota = status?.leads?.quota || null;
	const breaker = status?.leads?.breaker || null;

	return (
		<div className="stack">
			<section className="card">
				<div className="row between wrap section-toolbar">
					<SectionHeading icon="leads" title={t("Leads inbox", "Kotak masuk leads")} />
					<a href="#/live?watch=1" className="btn"><Icon name="settings" />{t(" Manage lead sources", " Atur sumber leads")}</a>
				</div>
				{!aiReady && (
					<p className="notice warn" data-testid="ai-missing">
						{t("The Claude account is unavailable. New posts will be queued. ", "Akun Claude belum siap. Post baru masuk antrean. ")}<a href="#/pengaturan">{t("Check the active account", "Periksa akun yang dipakai")}</a>
					</p>
				)}
				{quota && (
					<p className="muted small quota" data-testid="ai-quota">
						{t("AI calls: ", "Panggilan AI: ")}{quota.hour.used}/{quota.hour.cap}{t(" per hour · ", " per jam · ")}{quota.day.used}/{quota.day.cap}{t(" per 24 hours", " per 24 jam")}
					</p>
				)}
				{quota?.capped && (
					<p className="notice warn" data-testid="ai-capped">
						{t("The AI quota was reached (", "Kuota AI tercapai (")}{quota.cappedBy === "day" ? t("{0}/{1} per 24 hours", "{0}/{1} per 24 jam", quota.day.used, quota.day.cap) : t("{0}/{1} per hour", "{0}/{1} per jam", quota.hour.used, quota.hour.cap)}{t("). Review is paused", "). Penilaian berhenti dulu")}
						{quota.resumesAt ? t("and will resume at about {0}", ", lanjut otomatis sekitar {0}", clock(quota.resumesAt)) : ""}{t(". New posts still appear in Queued.", ". Post baru tetap dicatat di Antrian.")}
					</p>
				)}
				{breaker && (
					<p className="notice warn" data-testid="ai-paused">
						{t("The AI service had a problem (", "Layanan AI sedang bermasalah (")}{text(CODE_TEXT[breaker.code]) || breaker.code}{t("). Review is paused until ", "). Penilaian dijeda sampai ")}{clock(breaker.until)}{t(". Solo will then retry one post.", ", lalu dicoba satu post dulu. Tidak ada percobaan yang hangus.")}
					</p>
				)}
				<div className="row gap wrap list-toolbar">
					<div className="seg" role="group" aria-label={t("View", "Tampilan")}>
						{VIEWS.map(([v, label]) => (
							<button key={v} type="button" aria-pressed={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)} data-testid={`view-${v}`}>
								{text(label)}{counts && <span className="seg-count">{counts[v]}</span>}
							</button>
						))}
					</div>
					<select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} aria-label={t("Follow-up status", "Status tindak lanjut")}>
						<option value="">{t("All statuses", "Semua status")}</option>
						<option value="new">{t("New", "Baru")}</option>
						<option value="contacted">{t("Contacted", "Sudah dihubungi")}</option>
						<option value="ignored">{t("Ignored", "Diabaikan")}</option>
					</select>
				</div>
				{loadError && <p className="notice bad" role="alert">{text(loadError)} <button className="text-button" type="button" onClick={() => void load()}>{t("Try again", "Coba lagi")}</button></p>}
				{items.length === 0 ? (
					!loadError && (counts ? <EmptyState icon="leads" title={t("No leads in this view", "Belum ada leads di tampilan ini")}>{t("Enable Leads for the channels or DMs you want Claude to review.", "Centang Leads pada channel atau DM yang ingin dinilai.")}</EmptyState> : <p className="muted" role="status">{t("Loading leads…", "Memuat leads…")}</p>)
				) : (
					<ul className="leads" data-testid="leads">
						{items.map((l) => (
							<LeadCard key={l.id} lead={l} onUpdate={(u) => setItems((prev) => prev.map((p) => (p.id === u.id ? u : p)))} />
						))}
					</ul>
				)}
				{status?.leadFilter.version && (
					<details className="technical-details">
						<summary>{t("Leads filter details", "Detail filter lead")}</summary>
						<p className="muted small">{t("Version ", "Versi ")}{status.leadFilter.version} · {status.leadFilter.model}{t(" · reasoning effort ", " · tingkat penalaran ")}{status.leadFilter.effort}</p>
					</details>
				)}
			</section>
		</div>
	);
}
