import { api, errorMessage } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { fmtTime } from "../format";
import { message, t, text, type LocalizedMessage } from "../i18n";
import type { AiFilter, FilterHit, Status } from "../types";
import { socket } from "../ws";
import { useCallback, useEffect, useRef, useState } from "react";

// R3 (0.3.0): the owner's own AI filters ("other AI-specific filtering"): a name + what to catch, in plain words.
// Assigned to channels / DMs in Live -> "Pilih yang dipantau"; judged by the same AI source as leads, inside the
// same quota; the results land here with the filter's name and are marked handled / ignored like leads.

type View = "matched" | "unmatched" | "pending" | "failed";
interface Counts {
	matched: number;
	matched_new: number;
	unmatched: number;
	pending: number;
	failed: number;
}

const VIEWS: [View, LocalizedMessage][] = [
	["matched", message("Matches", "Cocok")],
	["unmatched", message("Non-matches", "Tidak cocok")],
	["pending", message("Queued", "Antrian")],
	["failed", message("Failed", "Gagal")],
];

const CODE_TEXT: Record<string, LocalizedMessage> = {
	ai_not_configured: message("AI is disconnected", "AI belum tersambung"),
	ai_unreachable: message("Waiting for the AI service", "Layanan AI tidak terjangkau, menunggu"),
	ai_quota: message("Waiting for the AI quota to reset", "Kuota AI habis, menunggu kuota"),
	ai_paused: message("AI review paused after an error", "Layanan AI bermasalah, penilaian dijeda"),
	filter_disabled: message("Filter disabled or deleted", "Filter dimatikan / dihapus"),
	timeout: message("AI request timed out", "AI kelamaan"),
	http_5xx: message("AI error", "AI error"),
	schema_violation: message("Unexpected AI response format", "Jawaban AI tidak sesuai format"),
	parse_error: message("AI response is not JSON", "Jawaban AI bukan JSON"),
};

function FilterForm({ initial, onSaved, onCancel }: { initial?: AiFilter; onSaved: () => void; onCancel: () => void }) {
	const [name, setName] = useState(initial?.name || "");
	const [instruction, setInstruction] = useState(initial?.instruction || "");
	const [enabled, setEnabled] = useState(initial?.enabled !== false);
	const [msg, setMsg] = useState<LocalizedMessage | null>(null);
	const [busy, setBusy] = useState(false);
	const save = async (e: React.FormEvent) => {
		e.preventDefault();
		setMsg(null);
		setBusy(true);
		try {
			if (initial) await api(`/ai-filters/${initial.id}`, { method: "PUT", body: { name, instruction, enabled } });
			else await api("/ai-filters", { method: "POST", body: { name, instruction, enabled } });
			onSaved();
		} catch (err) {
			setMsg(errorMessage(err));
		} finally {
			setBusy(false);
		}
	};
	return (
		<form className="form filter-form" onSubmit={save} aria-label={initial ? t("Edit filter", "Ubah filter") : t("New filter", "Filter baru")} aria-busy={busy} data-testid={initial ? `filter-form-${initial.id}` : "filter-form-new"}>
			<label>
				{t("Name", "Nama")}
				<input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder={t("e.g. Pricing requests", "mis. Minta harga")} data-testid="filter-name" required />
			</label>
			<label>
				{t("Search instructions", "Instruksi pencarian")}
				<textarea
					value={instruction}
					onChange={(e) => setInstruction(e.target.value)}
					maxLength={2000}
					rows={3}
					placeholder={t("e.g. Messages asking for a price or quote", "mis. pesan yang minta harga atau penawaran")}
					data-testid="filter-instruction"
					required
				/>
			</label>
			<label>
				<input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />{t(" Enabled", " Aktif")}
			</label>
			{msg && <p className="notice bad small" role="alert">{text(msg)}</p>}
			<div className="row gap wrap form-actions">
				<button className="btn primary" type="submit" disabled={busy} data-testid="filter-save">
					{busy ? t("Saving…", "Menyimpan…") : initial ? t("Save", "Simpan") : t("Create filter", "Buat filter")}
				</button>
				<button className="btn ghost" type="button" disabled={busy} onClick={onCancel}>{t("Cancel", "Batal")}</button>
			</div>
		</form>
	);
}

function NewFilterDialog({ onSaved, onClose }: { onSaved: () => void; onClose: () => void }) {
	const dialog = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const element = dialog.current;
		element?.showModal();
		return () => element?.close();
	}, []);
	return (
		<dialog className="modal filter-dialog" aria-label={t("Create filter", "Buat filter")} ref={dialog} onCancel={(event) => {
			event.preventDefault();
			onClose();
		}}>
			<SectionHeading icon="plus" title={t("Create filter", "Buat filter")}>{t("Describe the messages you want to find.", "Tulis ciri pesan yang ingin kamu temukan.")}</SectionHeading>
			<FilterForm onSaved={onSaved} onCancel={onClose} />
		</dialog>
	);
}

function HitCard({ hit, onUpdate }: { hit: FilterHit; onUpdate: (h: FilterHit) => void }) {
	const [open, setOpen] = useState(false);
	const [error, setError] = useState<LocalizedMessage | null>(null);
	const setStatus = async (status: FilterHit["status"]) => {
		try {
			onUpdate(await api<FilterHit>(`/filter-hits/${hit.id}/status`, { method: "POST", body: { status } }));
		} catch (e) {
			setError(errorMessage(e));
		}
	};
	const where = [hit.server_name, hit.channel_name ? `#${hit.channel_name}` : null, hit.thread_title ? `› ${hit.thread_title}` : null].filter(Boolean).join(" · ");
	return (
		<li className={`lead ${hit.status}`} data-testid="filter-hit" data-filter={hit.filter_id} data-state={hit.state} data-matched={hit.matched ? "1" : "0"} data-id={hit.id}>
			<h3 className="lead-title">{hit.body.split("\n")[0].slice(0, 160)}</h3>
			<div className="result-meta muted small">
				<span>{where}{hit.author_name ? ` · ${hit.author_name}` : ""}</span>
				<time dateTime={hit.posted_at || undefined}>{fmtTime(hit.posted_at)}</time>
			</div>
			<div className="row gap wrap result-tags">
					<span className="tag ok" data-testid="filter-hit-name">
						{hit.filter_name}
					</span>
					{hit.state === "judged" && !hit.matched && <span className="tag">{t("no match", "tidak cocok")}</span>}
					{hit.state !== "judged" && <span className="tag">{hit.state === "failed" ? "gagal" : "antri"}</span>}
					{hit.status !== "new" && <span className="tag ok">{hit.status === "handled" ? t("handled", "sudah ditangani") : t("ignored", "diabaikan")}</span>}
			</div>
			{hit.reason && <p className="lead-reason">{hit.reason}</p>}
			{hit.error_code && hit.state !== "judged" && <p className="notice warn small">{text(CODE_TEXT[hit.error_code]) || hit.error_code}</p>}
			{open && <pre className="lead-body">{hit.body}</pre>}
			{error && <p className="notice bad small">{text(error)}</p>}
			<div className="row gap wrap result-actions">
				<button className="btn ghost small" type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
					{open ? t("Hide message", "Tutup isi") : t("View message", "Lihat isi")}
				</button>
				{hit.url && (
					<a className="btn ghost small" href={hit.url} target="_blank" rel="noopener noreferrer">
						<Icon name="external" />{t(" Open in Discord", " Buka di Discord")}
					</a>
				)}
				{hit.status !== "handled" && (
					<button className="btn small" type="button" onClick={() => setStatus("handled")} data-testid="hit-handled">
						{t("Mark handled", "Sudah ditangani")}
					</button>
				)}
				{hit.status !== "ignored" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("ignored")} data-testid="hit-ignore">
						{t("Ignore", "Abaikan")}
					</button>
				)}
				{hit.status !== "new" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("new")}>
						{t("Restore", "Kembalikan")}
					</button>
				)}
				{hit.state === "failed" && (
					<button className="btn ghost small" type="button" onClick={() => api(`/filter-hits/${hit.id}/retry`, { method: "POST" }).catch((e) => setError(errorMessage(e)))}>
						{t("Try again", "Coba lagi")}
					</button>
				)}
			</div>
		</li>
	);
}

export function FiltersPage({ status }: { status: Status | null }) {
	const [filters, setFilters] = useState<AiFilter[]>([]);
	const [creating, setCreating] = useState(false);
	const [created, setCreated] = useState(false);
	const [editing, setEditing] = useState<string | null>(null);
	const [view, setView] = useState<View>("matched");
	const [filterId, setFilterId] = useState("");
	const [statusFilter, setStatusFilter] = useState<"" | FilterHit["status"]>("");
	const [hits, setHits] = useState<FilterHit[]>([]);
	const [counts, setCounts] = useState<Counts | null>(null);
	const [error, setError] = useState<LocalizedMessage | null>(null);
	const [filtersLoading, setFiltersLoading] = useState(true);
	const [filtersError, setFiltersError] = useState<LocalizedMessage | null>(null);
	const [hitsError, setHitsError] = useState<LocalizedMessage | null>(null);

	const loadFilters = useCallback(async () => {
		try {
			setFilters(await api<AiFilter[]>("/ai-filters", { background: true }));
			setFiltersError(null);
		} catch (e) {
			setFiltersError(errorMessage(e));
		} finally {
			setFiltersLoading(false);
		}
	}, []);
	const loadHits = useCallback(
		async (background = false) => {
			const qs = new URLSearchParams({ view, limit: "100", ...(filterId ? { filterId } : {}), ...(statusFilter ? { status: statusFilter } : {}) });
			try {
				const r = await api<{ items: FilterHit[]; counts: Counts }>(`/filter-hits?${qs}`, { background });
				setHits(r.items);
				setCounts(r.counts);
				setHitsError(null);
			} catch (e) {
				setHitsError(errorMessage(e));
			}
		},
		[view, filterId, statusFilter],
	);

	useEffect(() => {
		void loadFilters();
	}, [loadFilters]);
	useEffect(() => {
		void loadHits();
		let t: number | null = null;
		const soon = () => {
			if (t !== null) return;
			t = window.setTimeout(() => {
				t = null;
				void loadHits(true);
				void loadFilters();
			}, 400);
		};
		const offs = [socket.on("filterhit.new", soon), socket.on("filterhit.updated", soon), socket.on("__open", soon)];
		return () => {
			for (const off of offs) off();
			if (t !== null) window.clearTimeout(t);
		};
	}, [loadHits, loadFilters]);

	const remove = async (f: AiFilter) => {
		if (!confirm(t("Delete filter \"{0}\" and its results?", "Hapus filter \"{0}\"? Hasilnya ikut terhapus.", f.name))) return;
		setError(null);
		try {
			await api(`/ai-filters/${f.id}`, { method: "DELETE" });
			if (filterId === f.id) setFilterId("");
			await loadFilters();
			await loadHits();
		} catch (e) {
			setError(errorMessage(e));
		}
	};

	const quota = status?.leads?.quota || null;
	return (
		<div className="stack">
			<section className="card filter-library">
				<div className="row between wrap section-toolbar">
					<SectionHeading icon="filter" title={t("Saved filters", "Filter tersimpan")} />
					<div className="row gap wrap">
						{filters.length > 0 && <a className="btn" href="#/live?watch=1"><Icon name="settings" />{t(" Manage assignments", " Atur penempatan")}</a>}
						<button className="btn primary" type="button" data-testid="btn-new-filter" onClick={() => { setCreated(false); setCreating(true); }}>
							<Icon name="plus" />{t(" Create filter", " Buat filter")}
						</button>
					</div>
				</div>
				{created && <p className="notice ok small" role="status">{t("Filter created. ", "Filter dibuat. ")}<a href="#/live?watch=1">{t("Assign to conversations", "Pasang di percakapan")}</a>.</p>}
				{error && <p className="notice bad small" role="alert">{text(error)}</p>}
				{filtersError && <p className="notice bad small" role="alert">{text(filtersError)} <button className="text-button" type="button" onClick={() => void loadFilters()}>{t("Try again", "Coba lagi")}</button></p>}
				{filters.length === 0 && (filtersLoading ? <p className="muted" role="status">{t("Loading filters…", "Memuat filter…")}</p> : !filtersError && (
					<EmptyState icon="filter" title={t("No filters yet", "Belum ada filter")}>{t("Create a filter to flag matching messages.", "Buat filter untuk mulai menandai pesan yang sesuai.")}</EmptyState>
				))}
				<ul className="list filter-list" data-testid="filters">
					{filters.map((f) => (
						<li key={f.id} data-testid="filter-item" data-id={f.id}>
							{editing === f.id ? (
								<FilterForm
									initial={f}
									onSaved={() => {
										setEditing(null);
										void loadFilters();
									}}
									onCancel={() => setEditing(null)}
								/>
							) : (
								<div className="filter-row">
									<div className="filter-row-text">
										<span className="strong">{f.name}</span> {!f.enabled && <span className="tag">{t("disabled", "mati")}</span>}
										<div className="small">{f.instruction}</div>
										<div className="muted small filter-placement">
											{f.channels ? t("Conversations: {0}", "{0} percakapan", f.channels) : t("Unassigned", "Belum dipasang")}{f.new_hits ? t(" · New matches: {0}", " · {0} cocok baru", f.new_hits) : ""}
										</div>
									</div>
									<div className="row gap">
										<button className="btn ghost small" type="button" onClick={() => setEditing(f.id)}>
											{t("Edit", "Ubah")}
										</button>
										<button className="btn ghost small" type="button" onClick={() => remove(f)}>
											{t("Delete", "Hapus")}
										</button>
									</div>
								</div>
							)}
						</li>
					))}
				</ul>
			</section>
			<section className="card">
				<div className="row between wrap section-toolbar">
					<SectionHeading icon="chat" title={t("Filter results", "Hasil filter")} />
					{status?.ai.claude.configured && <p className="source-line small"><span className="dot" />{t(" AI source · Local Claude Code", " Sumber AI · Claude Code lokal")}</p>}
				</div>
				{status && !status.ai.claude.configured && <p className="notice warn">{t("Sign in to Claude Code to use AI. ", "Sumber Claude Code lokal perlu login. ")}<a href="#/akun-claude">{t("Open Claude Accounts", "Buka Akun Claude")}</a></p>}
				{quota && <p className="muted small quota">{t("AI quota shared with Leads · ", "Kuota AI bersama Leads · ")}{quota.hour.used}/{quota.hour.cap}{t(" per hour · ", " per jam · ")}{quota.day.used}/{quota.day.cap}{t(" per 24 hours", " per 24 jam")}</p>}
				<div className="row gap wrap list-toolbar">
					<div className="seg" role="group" aria-label={t("View", "Tampilan")}>
						{VIEWS.map(([v, label]) => (
							<button key={v} type="button" aria-pressed={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)} data-testid={`hits-${v}`}>
								{text(label)}{counts && <span className="seg-count">{counts[v]}</span>}
							</button>
						))}
					</div>
					<select value={filterId} onChange={(e) => setFilterId(e.target.value)} aria-label={t("Filter", "Filter")}>
						<option value="">{t("All filters", "Semua filter")}</option>
						{filters.map((f) => (
							<option key={f.id} value={f.id}>
								{f.name}
							</option>
						))}
					</select>
					<select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} aria-label={t("Follow-up status", "Status tindak lanjut")}>
						<option value="">{t("All statuses", "Semua status")}</option>
						<option value="new">{t("New", "Baru")}</option>
						<option value="handled">{t("Handled", "Sudah ditangani")}</option>
						<option value="ignored">{t("Ignored", "Diabaikan")}</option>
					</select>
				</div>
				{hitsError && <p className="notice bad" role="alert">{text(hitsError)} <button className="text-button" type="button" onClick={() => void loadHits()}>{t("Try again", "Coba lagi")}</button></p>}
				{hits.length === 0 ? (
					!hitsError && (counts ? <EmptyState icon="chat" title={t("No results in this view", "Belum ada hasil di tampilan ini")}>{t("Messages from conversations using this filter will appear here.", "Pesan dari percakapan yang memakai filter akan muncul di sini.")}</EmptyState> : <p className="muted" role="status">{t("Loading results…", "Memuat hasil…")}</p>)
				) : (
					<ul className="leads" data-testid="filter-hits">
						{hits.map((h) => (
							<HitCard key={h.id} hit={h} onUpdate={(u) => setHits((prev) => prev.map((p) => (p.id === u.id ? u : p)))} />
						))}
					</ul>
				)}
			</section>
			{creating && <NewFilterDialog onClose={() => setCreating(false)} onSaved={() => {
				setCreating(false);
				setCreated(true);
				void loadFilters();
			}} />}
		</div>
	);
}
