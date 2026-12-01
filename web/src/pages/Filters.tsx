import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { fmtTime } from "../format";
import type { AiFilter, FilterHit, Status } from "../types";
import { socket } from "../ws";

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

const VIEWS: [View, string][] = [
	["matched", "Cocok"],
	["unmatched", "Tidak cocok"],
	["pending", "Antrian"],
	["failed", "Gagal"],
];

const CODE_TEXT: Record<string, string> = {
	ai_not_configured: "AI belum tersambung",
	ai_unreachable: "Layanan AI tidak terjangkau, menunggu",
	ai_quota: "Kuota AI habis, menunggu kuota",
	ai_paused: "Layanan AI bermasalah, penilaian dijeda",
	filter_disabled: "Filter dimatikan / dihapus",
	timeout: "AI kelamaan",
	http_5xx: "AI error",
	schema_violation: "Jawaban AI tidak sesuai format",
	parse_error: "Jawaban AI bukan JSON",
};

function FilterForm({ initial, onSaved, onCancel }: { initial?: AiFilter; onSaved: () => void; onCancel: () => void }) {
	const [name, setName] = useState(initial?.name || "");
	const [instruction, setInstruction] = useState(initial?.instruction || "");
	const [enabled, setEnabled] = useState(initial?.enabled !== false);
	const [msg, setMsg] = useState<string | null>(null);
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
			setMsg(errorText(err));
		} finally {
			setBusy(false);
		}
	};
	return (
		<form className="form filter-form" onSubmit={save} aria-label={initial ? "Ubah filter" : "Filter baru"} aria-busy={busy} data-testid={initial ? `filter-form-${initial.id}` : "filter-form-new"}>
			<label>
				Nama
				<input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="mis. Minta harga" data-testid="filter-name" required />
			</label>
			<label>
				Instruksi pencarian
				<textarea
					value={instruction}
					onChange={(e) => setInstruction(e.target.value)}
					maxLength={2000}
					rows={3}
					placeholder="mis. pesan yang minta harga atau penawaran"
					data-testid="filter-instruction"
					required
				/>
			</label>
			<label>
				<input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Aktif
			</label>
			{msg && <p className="notice bad small" role="alert">{msg}</p>}
			<div className="row gap wrap form-actions">
				<button className="btn primary" type="submit" disabled={busy} data-testid="filter-save">
					{busy ? "Menyimpan…" : initial ? "Simpan" : "Buat filter"}
				</button>
				<button className="btn ghost" type="button" disabled={busy} onClick={onCancel}>Batal</button>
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
		<dialog className="modal filter-dialog" aria-label="Buat filter" ref={dialog} onCancel={(event) => {
			event.preventDefault();
			onClose();
		}}>
			<SectionHeading icon="plus" title="Buat filter">Tulis ciri pesan yang ingin kamu temukan.</SectionHeading>
			<FilterForm onSaved={onSaved} onCancel={onClose} />
		</dialog>
	);
}

function HitCard({ hit, onUpdate }: { hit: FilterHit; onUpdate: (h: FilterHit) => void }) {
	const [open, setOpen] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const setStatus = async (status: FilterHit["status"]) => {
		try {
			onUpdate(await api<FilterHit>(`/filter-hits/${hit.id}/status`, { method: "POST", body: { status } }));
		} catch (e) {
			setError(errorText(e));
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
					{hit.state === "judged" && !hit.matched && <span className="tag">tidak cocok</span>}
					{hit.state !== "judged" && <span className="tag">{hit.state === "failed" ? "gagal" : "antri"}</span>}
					{hit.status !== "new" && <span className="tag ok">{hit.status === "handled" ? "sudah ditangani" : "diabaikan"}</span>}
			</div>
			{hit.reason && <p className="lead-reason">{hit.reason}</p>}
			{hit.error_code && hit.state !== "judged" && <p className="notice warn small">{CODE_TEXT[hit.error_code] || hit.error_code}</p>}
			{open && <pre className="lead-body">{hit.body}</pre>}
			{error && <p className="notice bad small">{error}</p>}
			<div className="row gap wrap result-actions">
				<button className="btn ghost small" type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
					{open ? "Tutup isi" : "Lihat isi"}
				</button>
				{hit.url && (
					<a className="btn ghost small" href={hit.url} target="_blank" rel="noopener noreferrer">
						<Icon name="external" /> Buka di Discord
					</a>
				)}
				{hit.status !== "handled" && (
					<button className="btn small" type="button" onClick={() => setStatus("handled")} data-testid="hit-handled">
						Sudah ditangani
					</button>
				)}
				{hit.status !== "ignored" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("ignored")} data-testid="hit-ignore">
						Abaikan
					</button>
				)}
				{hit.status !== "new" && (
					<button className="btn ghost small" type="button" onClick={() => setStatus("new")}>
						Kembalikan
					</button>
				)}
				{hit.state === "failed" && (
					<button className="btn ghost small" type="button" onClick={() => api(`/filter-hits/${hit.id}/retry`, { method: "POST" }).catch((e) => setError(errorText(e)))}>
						Coba lagi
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
	const [error, setError] = useState<string | null>(null);
	const [filtersLoading, setFiltersLoading] = useState(true);
	const [filtersError, setFiltersError] = useState<string | null>(null);
	const [hitsError, setHitsError] = useState<string | null>(null);

	const loadFilters = useCallback(async () => {
		try {
			setFilters(await api<AiFilter[]>("/ai-filters", { background: true }));
			setFiltersError(null);
		} catch (e) {
			setFiltersError(errorText(e));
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
				setHitsError(errorText(e));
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
		if (!confirm(`Hapus filter "${f.name}"? Hasilnya ikut terhapus.`)) return;
		setError(null);
		try {
			await api(`/ai-filters/${f.id}`, { method: "DELETE" });
			if (filterId === f.id) setFilterId("");
			await loadFilters();
			await loadHits();
		} catch (e) {
			setError(errorText(e));
		}
	};

	const quota = status?.leads?.quota || null;
	return (
		<div className="stack">
			<section className="card filter-library">
				<div className="row between wrap section-toolbar">
					<SectionHeading icon="filter" title="Filter tersimpan" />
					<div className="row gap wrap">
						{filters.length > 0 && <a className="btn" href="#/live?watch=1"><Icon name="settings" /> Atur penempatan</a>}
						<button className="btn primary" type="button" data-testid="btn-new-filter" onClick={() => { setCreated(false); setCreating(true); }}>
							<Icon name="plus" /> Buat filter
						</button>
					</div>
				</div>
				{created && <p className="notice ok small" role="status">Filter dibuat. <a href="#/live?watch=1">Pasang di percakapan</a>.</p>}
				{error && <p className="notice bad small" role="alert">{error}</p>}
				{filtersError && <p className="notice bad small" role="alert">{filtersError} <button className="text-button" type="button" onClick={() => void loadFilters()}>Coba lagi</button></p>}
				{filters.length === 0 && (filtersLoading ? <p className="muted" role="status">Memuat filter…</p> : !filtersError && (
					<EmptyState icon="filter" title="Belum ada filter">Buat filter untuk mulai menandai pesan yang sesuai.</EmptyState>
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
										<span className="strong">{f.name}</span> {!f.enabled && <span className="tag">mati</span>}
										<div className="small">{f.instruction}</div>
										<div className="muted small filter-placement">
											{f.channels ? `${f.channels} percakapan` : "Belum dipasang"}{f.new_hits ? ` · ${f.new_hits} cocok baru` : ""}
										</div>
									</div>
									<div className="row gap">
										<button className="btn ghost small" type="button" onClick={() => setEditing(f.id)}>
											Ubah
										</button>
										<button className="btn ghost small" type="button" onClick={() => remove(f)}>
											Hapus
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
					<SectionHeading icon="chat" title="Hasil filter" />
					{status?.ai.claude.configured && <p className="source-line small"><span className="dot" /> Sumber AI · Claude Code lokal</p>}
				</div>
				{status && !status.ai.claude.configured && <p className="notice warn">Sumber Claude Code lokal perlu login. <a href="#/akun-claude">Buka Akun Claude</a></p>}
				{quota && <p className="muted small quota">Kuota AI bersama Leads · {quota.hour.used}/{quota.hour.cap} per jam · {quota.day.used}/{quota.day.cap} per 24 jam</p>}
				<div className="row gap wrap list-toolbar">
					<div className="seg" role="group" aria-label="Tampilan">
						{VIEWS.map(([v, label]) => (
							<button key={v} type="button" aria-pressed={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)} data-testid={`hits-${v}`}>
								{label}{counts && <span className="seg-count">{counts[v]}</span>}
							</button>
						))}
					</div>
					<select value={filterId} onChange={(e) => setFilterId(e.target.value)} aria-label="Filter">
						<option value="">Semua filter</option>
						{filters.map((f) => (
							<option key={f.id} value={f.id}>
								{f.name}
							</option>
						))}
					</select>
					<select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} aria-label="Status tindak lanjut">
						<option value="">Semua status</option>
						<option value="new">Baru</option>
						<option value="handled">Sudah ditangani</option>
						<option value="ignored">Diabaikan</option>
					</select>
				</div>
				{hitsError && <p className="notice bad" role="alert">{hitsError} <button className="text-button" type="button" onClick={() => void loadHits()}>Coba lagi</button></p>}
				{hits.length === 0 ? (
					!hitsError && (counts ? <EmptyState icon="chat" title="Belum ada hasil di tampilan ini">Pesan dari percakapan yang memakai filter akan muncul di sini.</EmptyState> : <p className="muted" role="status">Memuat hasil…</p>)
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
