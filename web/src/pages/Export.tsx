import { ApiError, api, errorMessage } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { bytes, clock, duration, fmtTime, num } from "../format";
import type { ExportEstimate, ExportJob, Status, Structure } from "../types";
import { socket } from "../ws";
import { readerBlockText } from "./Account";
import { useCallback, useEffect, useRef, useState } from "react";

const PHASE_TEXT: Record<string, string> = {
	snapshot: "Preparing the channel list",
	threads: "Finding threads and forum posts",
	messages: "Reading messages",
	media: "Downloading files and images",
	build: "Building the ZIP",
	done: "Complete",
	failed: "Failed",
	cancelled: "Canceled",
};

const STATUS_TEXT: Record<string, string> = {
	queued: "Queued",
	running: "Running",
	done: "Complete",
	failed: "Failed",
	cancelled: "Canceled",
};

const ERROR_TEXT: Record<string, string> = {
	account_not_connected: "No Discord account connected.",
	discord_not_connected: "Discord is disconnected. Sign in to Discord and try again.",
	disk_full: "The server is low on disk space.",
	unauthorized: "Your Discord session expired. Sign in again under Account, then select Resume.",
	history_incomplete: "Some conversation histories are incomplete. Select Resume to try again.",
	threads_incomplete: "Some thread lists are incomplete. Select Resume to check the remaining lists.",
	account_restricted: "Discord refused account access, so Solo stopped the export.",
	captcha_required: "Discord requested a CAPTCHA, so Solo stopped the export.",
	ip_rate_limited: "Discord or Cloudflare temporarily blocked this server's IP address, so Solo stopped the export.",
};

// B6: above this many Discord calls (at least), or a window longer than this many days / with no start, the owner
// confirms the export explicitly (the server asks the same above 1000 calls / 90 days).
const CONFIRM_ABOVE_CALLS = 300;
const CONFIRM_ABOVE_DAYS = 90;
const formatDate = (date: string) => new Date(`${date}T00:00:00`).toLocaleDateString("en-US", { dateStyle: "medium" });

const SCOPES = [
	{ id: "latest", name: "Latest 50 messages", detail: "Up to 50 recent messages per conversation." },
	{ id: "recent", name: "Recent days", detail: "Choose how many days to include." },
	{ id: "range", name: "Date range", detail: "Enter a start date, an end date, or both." },
	{ id: "all", name: "Full history", detail: "Starts at the beginning, subject to the limit for server text channels." },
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
	if (o.preset === "everything") return `Export all${o.includeRequests ? " (includes message requests and spam)" : ""}${o.includeMedia === false ? " · no media" : ""}`;
	const range =
		o.scope === "latest"
			? "Latest 50 messages per conversation"
			: o.scope === "all"
			? "full history"
			: o.scope === "recent" || (o.days && !o.to)
				? `Last ${o.days || "?"} days`
				: o.from || o.to
					? `${o.from?.slice(0, 10) || "beginning"} to ${o.to?.slice(0, 10) || "now"}`
					: "full history";
	const servers =
		o.servers === "all" || (!o.servers && !Array.isArray(o.guildIds))
			? "all servers"
			: Array.isArray(o.guildIds) && o.guildIds.length
				? `Servers: ${o.guildIds.length}`
				: "no servers";
	return `${range} · ${o.includeDms === false ? "no DMs" : "DM"}${o.includeRequests ? " + message requests" : ""} · ${servers}${o.includeMedia === false ? " · no media" : ""}`;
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
					<span>Discord read requests</span>
					<small>{"Minimum: "}{num(calls?.min ?? estimate.minCalls)}</small>
				</div>
				<div data-testid="estimate-duration">
					<strong>{minimumOnly ? minimumDuration : `≈ ${likelyDuration}`}</strong>
					<span>{minimumOnly ? "Minimum Discord read time" : "Estimated Discord read time"}</span>
					{!minimumOnly && minMs >= 60_000 && minMs < likelyMs && minimumDuration !== likelyDuration && (
						<small>{"Minimum: "}{minimumDuration}</small>
					)}
					{caps && <small>{"Limit: "}{num(caps.perHour)}{" per hour · "}{num(caps.perDay)}{" per day"}</small>}
				</div>
				{estimate.duration?.mediaMs !== undefined && <div><strong>{duration(estimate.duration.mediaMs)}</strong><span>Estimated media download time</span></div>}
				{estimate.duration?.buildMs !== undefined && <div><strong>{duration(estimate.duration.buildMs)}</strong><span>Estimated ZIP build time</span></div>}
			</div>
			<p>{num(estimate.channels)}{" conversations"}{estimate.servers ? ` · Servers: ${num(estimate.servers)}` : ""}{estimate.dms ? ` · ${num(estimate.dms)} DM` : ""}.
				{estimate.messageLimit ? ` Target: up to ${num(estimate.messageLimit)} recent messages per conversation.`
					: estimate.messages ? ` About ${num(estimate.messages.likely)} messages based on available data.` : ""}
			</p>
			{estimate.serverChannelLimit && <p>{"Up to "}{num(estimate.serverChannelLimit)}{" recent messages per server text channel."}</p>}
			{estimate.media && (
				<p data-testid="estimate-media">
					{estimate.media.pending === undefined ? `About ${num(estimate.media.likely)} file and image downloads` :
						`${num(estimate.media.known)} known media references · ${num(estimate.media.cached ?? 0)} cached · ${num(estimate.media.pending)} to download · ${num(estimate.media.skipped ?? 0)} skipped`}
					{estimate.media.pending ? ` · ${bytes(estimate.media.knownDownloadBytes || 0)} in known downloads` : ""}
					{calls?.mediaRefresh ? ` · ${num(calls.mediaRefresh)} read requests to refresh file links` : ""}.
					{estimate.media.lowerBound && " Estimates may increase as Solo reads history or learns file sizes."}
				</p>
			)}
			{minimumOnly && (
				<p className="small muted" data-testid="estimate-unknown">
					{unknownHistory && `History is unknown for ${num(unknown)} conversations. `}
					{willDiscoverThreads && "The export may discover more threads and forum posts. "}
					The export may take longer than estimated.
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
			? "Preparing the list of channels to check…"
			: `${num(p.threadParentsDone ?? 0)}/${num(p.threadParents)} channels checked`
		: p.channelsTotal ? `${num(p.channelsDone ?? 0)}/${num(p.channelsTotal)} conversations complete` : "";
	const [err, setErr] = useState<string | null>(null);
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
		if (!confirm("Delete this export file from the server?")) return;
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
							<span className="strong">{job.status === "done" ? "Conversation archive" : (PHASE_TEXT[phase] || STATUS_TEXT[job.status])}</span>
							<span className={`tag ${job.status === "done" ? (partialArchive ? "accent" : "ok") : job.status === "failed" ? "bad" : active ? "accent" : ""}`}>
								{job.status === "done" && partialArchive ? "Partial archive" : STATUS_TEXT[job.status]}
							</span>
						</div>
						<div className="muted small">{fmtTime(job.created_at)} · {describeOptions(job.options)}</div>
					</div>
				</div>
				<div className="row gap wrap job-actions">
					{active && (
						<button className="btn ghost" type="button" onClick={cancel}>
							Cancel
						</button>
					)}
					{archiveReady && (
						<a className="btn primary" href={`/api/export/${job.id}/download`} data-testid="export-download">
							<Icon name="export" /> {partialArchive ? "Download partial ZIP" : "Download ZIP"} ({bytes(job.zip_bytes)})
						</a>
					)}
					{resumable && (
						<button className="btn" type="button" data-testid="export-resume" onClick={() => call(() => api(`/export/${job.id}/resume`, { method: "POST" }))}>
							Resume
						</button>
					)}
					{!active && job.canRetryMedia && (
						<button className="btn" type="button" data-testid="export-retry-media" onClick={() => call(() => api(`/export/${job.id}/resume`, {
							method: "POST", body: { mode: "media" },
						}))}>Retry media</button>
					)}
					{!active && (
						<button className="btn ghost" type="button" onClick={remove}>
							Delete
						</button>
					)}
				</div>
			</div>
			{active && (
				<div className="progress" role="progressbar" aria-label={"Export progress"} aria-valuenow={Math.round(percent(job))} aria-valuemin={0} aria-valuemax={100}
					aria-valuetext={scanningThreads ? channelProgress : undefined}>
					<div style={{ width: `${percent(job)}%` }} />
				</div>
			)}
			<div className="muted small" data-testid="export-counts">
				{channelProgress}
				{scanningThreads && p.channelsTotal ? ` · ${num(p.channelsTotal)} conversations listed` : ""}
				{messages ? ` · ${num(messages)} messages` : ""}
				{p.media ? <span data-testid="export-media-counts"> · Media {num(p.media.done)}{" complete"}{p.media.pending !== undefined ? `, ${num(p.media.pending)} remaining` : ""}
					{`, ${num(p.media.failed)} failed, ${num(p.media.tooLarge)} too large, ${num(p.media.blocked)} blocked`}</span> : ""}
				{scanningThreads && !!p.threadDiscovery?.failed && ` · ${num(p.threadDiscovery.failed)} thread lists failed`}
				{!!p.threadDiscovery?.noAccess && ` · ${num(p.threadDiscovery.noAccess)} thread lists inaccessible`}
				{active && p.current?.name && (phase === "messages"
					? ` · ${p.current.name} (${num(p.current.fetched ?? 0)} messages read)`
					: scanningThreads ? ` · ${p.current.name} (${p.current.step === "archived" ? "archived" : "active"}${p.current.pages ? `, ${num(p.current.pages)} pages checked` : ""})` : "")}
				{job.status === "done" && job.zip_sha256 ? ` · sha256 ${job.zip_sha256.slice(0, 12)}…` : ""}
			</div>
			{job.status === "done" && p.mediaRetryResult === "unchanged" && <p className="notice warn small">The previous ZIP is still available. This attempt recovered no additional files.</p>}
			{(limited > 0 || partial > 0 || failedThreadLists > 0 || skippedMedia > 0) && (
				<p className="notice warn small" data-testid="export-history-limits">
					{[limited > 0 && `${num(limited)} channels hit the 1,000-message limit`, partial > 0 && `Partial histories: ${num(partial)}`,
						failedThreadLists > 0 && `Thread lists failed: ${num(failedThreadLists)}`, skippedMedia > 0 && `Media files skipped: ${num(skippedMedia)}`].filter(Boolean).join(" · ")}
				</p>
			)}
			{job.status === "failed" && (
				<p className="notice bad small" data-testid="export-error">
					{ERROR_TEXT[job.error || ""] || job.error}
					{Boolean(p.incompleteChannels) && ` Conversations affected: ${num(p.incompleteChannels || 0)}${p.incompleteNames?.length ? ` (${p.incompleteNames.join(", ")})` : ""}.`}
					{flagged && p.flag ? ` ${readerBlockText({ code: job.error || "", kind: p.flag.kind, discordCode: p.flag.discordCode })}` : ""}
					{flagged ? " Check the Account tab, then select Resume to continue from the last checkpoint." : ""}
				</p>
			)}
			{job.status === "queued" && p.pausedFor === "read_budget" && p.retryAt && (
				<p className="notice warn small" data-testid="export-paused">
					{"The export reached its hourly or daily Discord read limit. It will resume at about "}{clock(p.retryAt)}.
				</p>
			)}
			{job.status === "queued" && p.pausedFor === "browser_rate_limited" && p.retryAt && (
				<p className="notice warn small" data-testid="export-paused">
					{"Discord requested a pause. The export will resume at about "}{clock(p.retryAt)}.
				</p>
			)}
			{job.status === "queued" && p.retryAt && p.pausedFor !== "read_budget" && p.pausedFor !== "browser_rate_limited" && (
				<p className="notice warn small" data-testid="export-paused">
					{"Discord reads were interrupted. The export will resume at about "}{clock(p.retryAt)}.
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

	// R2: "Export all" = everything (all history, all servers incl. threads and forum posts, every DM and group DM of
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
			setError(e instanceof ApiError && e.code === "confirm_required" ? "Confirm this large export to continue." : errorMessage(e));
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
	const recentLabel = validDays ? `Last ${num(days)} days` : "Recent days";
	const inputIssue =
		scope === "recent" && !validDays ? "Enter a number of days from 1 to 3,650."
		: scope === "range" && !from && !to ? "Enter at least one date."
		: scope === "range" && (!dateAllowed(from) || !dateAllowed(to)) ? "Choose dates between 2015 and 2100."
		: scope === "range" && from && to && from > to ? "The end date must be on or after the start date."
		: servers === "selected" && !guildIds.size ? "Select at least one server."
		: !includeDms && servers === "none" ? "Choose DMs or servers to export."
		: null;
	const rangeLabel = scope === "recent" ? recentLabel
		: scope === "latest" ? "Latest 50 messages per conversation"
		: scope === "range" && !inputIssue ? `${from ? formatDate(from) : "Beginning of history"} – ${to ? formatDate(to) : "Now"}`
		: (SCOPES.find((item) => item.id === scope)?.name ?? "");
	const sourceLabel = [
		includeDms && (includeRequests ? "DMs, group DMs, and message requests" : "DMs and group DMs"),
		servers === "all" && "All servers",
		servers === "selected" && guildIds.size > 0 && `Servers: ${num(guildIds.size)}`,
	].filter(Boolean).join(" + ") || "No sources selected";
	const search = serverSearch.trim().toLowerCase();
	const presentGuilds = structure?.guilds.filter((g) => g.present);
	const matchingGuilds = presentGuilds?.filter((g) => (g.name || g.id).toLowerCase().includes(search));

	return (
		<div className="stack">
			<div className="export-layout">
				<section className="card export-editor">
					<div className="row between wrap section-toolbar">
						<SectionHeading icon="archive" title={"Prepare an archive"} />
						{jobs.length > 0 && <button className="btn small" type="button" onClick={showHistory}><Icon name="clock" />{" View history"}</button>}
					</div>
					<fieldset className="export-fieldset" disabled={inReview || Boolean(busy)}>
						<legend>Message history</legend>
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
								<span>Number of days</span>
								<input type="number" min={1} max={3650} step={1} value={daysInput} onChange={(e) => setDays(e.target.value)} />
							</label>
						)}
						{scope === "range" && (
							<div className="export-dates form">
								<label>Start date<input type="date" value={from} min="2015-01-01" max={to || "2100-12-31"} onChange={(e) => setFrom(e.target.value)} /></label>
								<label>End date<input type="date" value={to} min={from || "2015-01-01"} max="2100-12-31" onChange={(e) => setTo(e.target.value)} /></label>
							</div>
						)}
					</fieldset>
					<fieldset className="export-fieldset" disabled={inReview || Boolean(busy)}>
						<legend>Conversation sources</legend>
						<label className="choice check-choice">
							<input type="checkbox" checked={includeDms} onChange={(e) => setIncludeDms(e.target.checked)} data-testid="include-dms" />
							<span><strong>DMs and group DMs</strong></span>
						</label>
						<div className="export-server-options" role="group" aria-label={"Servers"}>
							<label><input type="radio" name="servers" checked={servers === "none"} onChange={() => setServers("none")} data-testid="servers-none" />{" No servers"}</label>
							<label><input type="radio" name="servers" checked={servers === "selected"} onChange={() => setServers("selected")} data-testid="servers-selected" />{" Select servers"}</label>
							<label><input type="radio" name="servers" checked={servers === "all"} onChange={() => setServers("all")} data-testid="servers-all" />{" All servers"}</label>
						</div>
						{servers === "selected" && (
							<div className="guild-pick">
								{structureError ? (
									<div className="row gap wrap">
										<span className="small" role="alert">{structureError}</span>
										<button className="btn small" type="button" onClick={loadServers}>Try again</button>
									</div>
								) : !presentGuilds ? <p className="muted small" role="status">Loading servers…</p>
								: presentGuilds.length === 0 ? <p className="muted small">No servers available.</p>
								: (
									<>
										<div className="row gap wrap between">
											<input type="search" aria-label={"Search servers"} placeholder={"Search servers…"} value={serverSearch} onChange={(e) => setServerSearch(e.target.value)} />
											<span className="small muted">{num(guildIds.size)}{" selected"}</span>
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
											{matchingGuilds?.length === 0 && <p className="muted small">No matching servers.</p>}
										</div>
									</>
								)}
							</div>
						)}
					</fieldset>
					<fieldset className="export-fieldset" disabled={inReview || Boolean(busy)}>
						<legend>Archive contents</legend>
						<label className="choice check-choice">
							<input type="checkbox" checked={includeMedia} onChange={(e) => setIncludeMedia(e.target.checked)} />
							<span><strong>Include files and images</strong><small>Available attachments are included in the ZIP.</small></span>
						</label>
						<label className="choice check-choice">
							<input type="checkbox" checked={includeRequests} onChange={(e) => setIncludeRequests(e.target.checked)} data-testid="include-requests" />
							<span><strong>Include message requests and spam</strong><small>Applies to DMs, including when you choose Export all.</small></span>
						</label>
					</fieldset>
				</section>
				<div className="stack export-aside">
					<section className="card export-summary">
						<SectionHeading icon="export" title={"Archive summary"} />
						<dl className="summary-list">
							<div><dt>History</dt><dd>{rangeLabel}</dd></div>
							<div><dt>Source</dt><dd>{sourceLabel}</dd></div>
							<div><dt>Attachments</dt><dd>{includeMedia ? "Included" : "Excluded"}</dd></div>
							<div><dt>Format</dt><dd>ZIP · offline HTML and JSON</dd></div>
						</dl>
						{error && <p className="notice bad" role="alert">{error}</p>}
						{blocked ? (
							<p className="notice bad small" data-testid="export-blocked">{"Discord has paused reads. "}<a href="#/account">Check your account</a>{" to continue."}</p>
						) : !connected ? (
							<p className="notice warn small"><a href="#/account">Connect a Discord account</a>{" to start exporting."}</p>
						) : active ? (
							<p className="notice small">{"An export is running. "}<button className="text-button" type="button" onClick={showHistory}>View progress</button></p>
						) : inputIssue ? <p className="notice small">{inputIssue}</p> : null}
						{pending && (
							<div className="confirm-box" data-testid="export-confirm" tabIndex={-1} ref={confirmation}>
								<p className="strong">Confirm large export</p>
								<EstimateText estimate={pending.estimate} />
								<p>Discord may request verification or restrict the account. You can resume after checking the account.</p>
								<label>
									<input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} data-testid="export-understood" />{" I understand the risk"}
								</label>
								<div className="row gap wrap">
									<button className="btn primary" type="button" disabled={!understood || unavailable} onClick={confirmBig} data-testid="export-confirm-go">Start large export</button>
									<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={closeConfirm} data-testid="export-confirm-cancel">Cancel</button>
								</div>
							</div>
						)}
						<button className="btn primary export-submit" type="button" onClick={start} disabled={unavailable || inReview || Boolean(inputIssue)} data-testid="btn-export">
							<Icon name="export" />{busy === "custom" && !inReview ? "Preparing…" : "Start export"}
						</button>
						<p className="hint" data-testid="export-hint">Discord Web may mark conversations as read when Solo opens them. The export runs in the background, and Discord may restrict the account.</p>
					</section>
					<section className="card" data-testid="export-all-card">
						<SectionHeading icon="server" title={"Export all"}>Full history of text, announcement, forum and media channels, plus DMs, threads, and attachments.</SectionHeading>
						{allError && <p className="notice bad" role="alert">{allError}</p>}
						{allPending ? (
							<div className="confirm-box" data-testid="export-all-confirm" tabIndex={-1} ref={confirmation}>
								<p className="strong">Confirm export all</p>
								<EstimateText estimate={allPending.estimate} />
								<p>Discord may request verification or restrict the account. You can resume after checking the account.</p>
								<div className="row gap wrap">
									<button className="btn primary" type="button" disabled={unavailable} onClick={confirmAll} data-testid="export-all-go">Yes, export all</button>
									<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => { setAllPending(null); setAllError(null); }} data-testid="export-all-cancel">Cancel</button>
								</div>
							</div>
						) : (
							<button className="btn" type="button" onClick={startAll} disabled={unavailable || inReview} data-testid="btn-export-all">
								{busy === "everything" ? "Estimating…" : "View estimate"} <Icon name="arrow" />
							</button>
						)}
					</section>
				</div>
			</div>
			<section className="card export-history" tabIndex={-1} ref={history} aria-label={"Export history"}>
				<SectionHeading icon="clock" title={"Export history"} />
				{jobsError && <p className="notice bad" role="alert">{jobsError} <button className="text-button" type="button" onClick={() => void load()}>Reload</button></p>}
				{jobs.length > 0 ? (
					<ul className="jobs">
						{jobs.map((j) => <JobCard key={j.id} job={j} onChange={() => load()} />)}
					</ul>
				) : jobsLoading ? <p className="muted" role="status">Loading history…</p>
				: !jobsError && <EmptyState icon="archive" title={"No archives yet"}>Export progress and download links will appear here.</EmptyState>}
			</section>
		</div>
	);
}
