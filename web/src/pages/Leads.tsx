import { api, errorMessage } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { clock, fmtTime } from "../format";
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

const VIEWS: [View, string][] = [
	["approved", "Approved"],
	["ember", "Ember (T4)"],
	["rejected", "Rejected"],
	["pending", "Queued"],
	["failed", "Failed"],
];

const CODE_TEXT: Record<string, string> = {
	ai_not_configured: "AI is disconnected",
	ai_unreachable: "Waiting for the AI service",
	ai_quota: "Waiting for the AI quota to reset",
	ai_paused: "AI review paused after an error",
	timeout: "AI request timed out",
	rate_limited: "AI rate limited",
	http_5xx: "AI error",
	auth: "Sign in to the Claude account again",
	transport: "AI service unavailable",
	schema_violation: "Unexpected AI response format",
	parse_error: "AI response is not JSON",
	empty_reply: "Empty AI response",
	filter_missing: "No filter configured",
	filter_invalid: "Invalid filter",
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
			setError(errorMessage(e));
		}
	};
	const retry = async () => {
		await api(`/leads/${lead.id}/retry`, { method: "POST" }).catch((e) => setError(errorMessage(e)));
	};
	// R3: a DM / group DM lead has no server: "Direct Message · <who wrote it>"
	const where = lead.guild_id
		? [lead.server_name, lead.channel_name ? `#${lead.channel_name}` : null].filter(Boolean).join(" · ")
		: [lead.server_name || "Direct Message", lead.channel_name, lead.author_name].filter(Boolean).join(" · ");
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
					{lead.verdict === "rejected" && <span className="tag bad">rejected</span>}
					{lead.state !== "judged" && <span className="tag">{lead.state === "failed" ? "gagal" : "antri"}</span>}
					{labels(lead).map((l) => (
						<span key={l} className="tag warn">
							{l}
						</span>
					))}
					{lead.status !== "new" && <span className="tag ok">{lead.status === "contacted" ? "contacted" : "ignored"}</span>}
			</div>
			{lead.reason && <p className="lead-reason">{lead.reason}</p>}
			{lead.error_code && lead.state !== "judged" && <p className="notice warn small">{CODE_TEXT[lead.error_code] || lead.error_code}</p>}
			{open && <pre className="lead-body">{lead.body}</pre>}
			{error && <p className="notice bad small">{error}</p>}
			<div className="row gap wrap result-actions">
				<button className="btn ghost small" type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
					{open ? "Hide message" : "View message"}
				</button>
				{lead.url && (
					<a className="btn ghost small" href={lead.url} target="_blank" rel="noopener noreferrer">
						<Icon name="external" />{" Open in Discord"}
					</a>
				)}
				{lead.status !== "contacted" && (
					<button className="btn small" type="button" onClick={() => setStatus("contacted")} data-testid="lead-contacted">
						Mark contacted
					</button>
				)}
				{lead.status !== "ignored" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("ignored")} data-testid="lead-ignore">
						Ignore
					</button>
				)}
				{lead.status !== "new" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("new")}>
						Restore
					</button>
				)}
				{lead.state === "failed" && (
					<button className="btn ghost small" type="button" onClick={retry}>
						Try again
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
					<SectionHeading icon="leads" title={"Leads inbox"} />
					<a href="#/live?watch=1" className="btn"><Icon name="settings" />{" Manage lead sources"}</a>
				</div>
				{!aiReady && (
					<p className="notice warn" data-testid="ai-missing">
						{"The Claude account is unavailable. New posts will be queued. "}<a href="#/pengaturan">Check the active account</a>
					</p>
				)}
				{quota && (
					<p className="muted small quota" data-testid="ai-quota">
						{"AI calls: "}{quota.hour.used}/{quota.hour.cap}{" per hour · "}{quota.day.used}/{quota.day.cap}{" per 24 hours"}
					</p>
				)}
				{quota?.capped && (
					<p className="notice warn" data-testid="ai-capped">
						The AI quota was reached ({quota.cappedBy === "day" ? `${quota.day.used}/${quota.day.cap} per 24 hours` : `${quota.hour.used}/${quota.hour.cap} per hour`}). Review is paused
						{quota.resumesAt ? `and will resume at about ${clock(quota.resumesAt)}` : ""}. New posts still appear in Queued.
					</p>
				)}
				{breaker && (
					<p className="notice warn" data-testid="ai-paused">
						The AI service had a problem ({CODE_TEXT[breaker.code] || breaker.code}{"). Review is paused until "}{clock(breaker.until)}. Solo will then retry one post.
					</p>
				)}
				<div className="row gap wrap list-toolbar">
					<div className="seg" role="group" aria-label={"View"}>
						{VIEWS.map(([v, label]) => (
							<button key={v} type="button" aria-pressed={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)} data-testid={`view-${v}`}>
								{label}{counts && <span className="seg-count">{counts[v]}</span>}
							</button>
						))}
					</div>
					<select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} aria-label={"Follow-up status"}>
						<option value="">All statuses</option>
						<option value="new">New</option>
						<option value="contacted">Contacted</option>
						<option value="ignored">Ignored</option>
					</select>
				</div>
				{loadError && <p className="notice bad" role="alert">{loadError} <button className="text-button" type="button" onClick={() => void load()}>Try again</button></p>}
				{items.length === 0 ? (
					!loadError && (counts ? <EmptyState icon="leads" title={"No leads in this view"}>Enable Leads for the channels or DMs you want Claude to review.</EmptyState> : <p className="muted" role="status">Loading leads…</p>)
				) : (
					<ul className="leads" data-testid="leads">
						{items.map((l) => (
							<LeadCard key={l.id} lead={l} onUpdate={(u) => setItems((prev) => prev.map((p) => (p.id === u.id ? u : p)))} />
						))}
					</ul>
				)}
				{status?.leadFilter.version && (
					<details className="technical-details">
						<summary>Leads filter details</summary>
						<p className="muted small">{"Version "}{status.leadFilter.version} · {status.leadFilter.model}{" · reasoning effort "}{status.leadFilter.effort}</p>
					</details>
				)}
			</section>
		</div>
	);
}
