import { api, errorMessage } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { connectionLabel, fmtTime } from "../format";
import { t, text, type LocalizedMessage } from "../i18n";
import type { AiFilter, FeedItem, Status, Structure } from "../types";
import { socket } from "../ws";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const TYPE_ICON: Record<number, string> = { 0: "#", 2: "🔊", 5: "📢", 13: "🎙", 15: "🗂", 16: "🖼" };

function where(item: FeedItem) {
	if (item.kind === "dm") return `DM · ${item.dmName || item.authorName}`;
	if (item.kind === "group_dm") return t("Group · {0}", "Grup · {0}", item.dmName || item.channelName || "grup");
	const ch = item.kind === "thread" ? `#${item.parentName || "?"} › ${item.channelName || "thread"}` : `#${item.channelName || "?"}`;
	return `${item.guildName || "server"} · ${ch}`;
}

const byIdDesc = (a: FeedItem, b: FeedItem) => {
	const x = BigInt(a.id);
	const y = BigInt(b.id);
	return x > y ? -1 : x < y ? 1 : 0;
};

interface Pick {
	leads: boolean;
	filters: Set<string>;
}

/** One watched row's AI choices: leads (THE lead filter) and the owner's custom filters. */
function AiChoices({ id, pick, filters, onLeads, onFilter }: { id: string; pick: Pick; filters: AiFilter[]; onLeads: () => void; onFilter: (f: string) => void }) {
	return (
		<span className="ai-choices">
			<label className="small muted" title={t("Review new messages with the Leads filter", "Nilai pesan baru dengan filter Leads")}>
				<input type="checkbox" checked={pick.leads} onChange={onLeads} data-testid={`leads-${id}`} />{t(" Leads (AI)", " leads (AI)")}
			</label>
			{filters.map((f) => (
				<label key={f.id} className="small muted" title={f.instruction}>
					<input type="checkbox" checked={pick.filters.has(f.id)} onChange={() => onFilter(f.id)} data-testid={`filter-${f.id}-${id}`} /> {f.name}
					{!f.enabled ? t(" (off)", " (mati)") : ""}
				</label>
			))}
			{(pick.leads || pick.filters.size > 0) && (
				<span className="small warn-text" data-testid={`leads-warning-${id}`}>
					{t("Claude Code will review new messages in this conversation.", "Pesan baru di percakapan ini akan dinilai oleh Claude Code.")}
				</span>
			)}
		</span>
	);
}

function WatchPicker({ onSaved }: { onSaved: () => void }) {
	const [structure, setStructure] = useState<Structure | null>(null);
	const [selected, setSelected] = useState<Map<string, Pick>>(new Map());
	const [open, setOpen] = useState<Set<string>>(new Set());
	const [filter, setFilter] = useState("");
	const [busy, setBusy] = useState(false);
	const [msg, setMsg] = useState<LocalizedMessage | null>(null);
	const [loadError, setLoadError] = useState<LocalizedMessage | null>(null);

	const loadStructure = useCallback(() => {
		setLoadError(null);
		void api<Structure>("/structure").then((s) => {
			setStructure(s);
			setSelected(new Map(s.watch.map((w) => [w.channelId, { leads: w.leads, filters: new Set(w.filters || []) }])));
			setOpen(new Set(s.watch.map((w) => w.guildId || "dm")));
		}).catch((e) => setLoadError(errorMessage(e)));
	}, []);
	useEffect(loadStructure, [loadStructure]);

	const byGuild = useMemo(() => {
		const map = new Map<string, Structure["channels"]>();
		for (const c of structure?.channels || []) {
			if (![0, 2, 5, 13, 15, 16].includes(c.type)) continue;
			if (!map.has(c.guild_id)) map.set(c.guild_id, []);
			map.get(c.guild_id)!.push(c);
		}
		return map;
	}, [structure]);

	if (!structure) return loadError ? (
		<p className="notice bad" role="alert">{text(loadError)} <button className="text-button" type="button" onClick={loadStructure}>{t("Try again", "Coba lagi")}</button></p>
	) : <p className="muted" role="status">{t("Loading servers and DMs…", "Memuat daftar server dan DM…")}</p>;
	const f = filter.trim().toLowerCase();
	const filters = structure.filters || [];

	// Watching and assigning AI filters are separate choices.
	const toggle = (id: string) =>
		setSelected((prev) => {
			const next = new Map(prev);
			if (next.has(id)) next.delete(id);
			else next.set(id, { leads: false, filters: new Set() });
			return next;
		});
	const toggleLeads = (id: string) =>
		setSelected((prev) => {
			const next = new Map(prev);
			const cur = next.get(id);
			if (cur) next.set(id, { ...cur, leads: !cur.leads });
			return next;
		});
	const toggleFilter = (id: string, filterId: string) =>
		setSelected((prev) => {
			const next = new Map(prev);
			const cur = next.get(id);
			if (!cur) return prev;
			const set = new Set(cur.filters);
			if (set.has(filterId)) set.delete(filterId);
			else set.add(filterId);
			next.set(id, { ...cur, filters: set });
			return next;
		});
	const toggleOpen = (key: string) =>
		setOpen((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});

	const save = async () => {
		setBusy(true);
		setMsg(null);
		try {
			await api("/watch", {
				method: "PUT",
				body: { items: [...selected].map(([channelId, p]) => ({ channelId, leads: p.leads, filters: [...p.filters] })) },
			});
			onSaved();
		} catch (e) {
			setMsg(errorMessage(e));
		} finally {
			setBusy(false);
		}
	};

	const dmLabel = (d: Structure["dms"][number]) => d.name || d.recipient_names || "DM";
	const dms = structure.dms.filter((d) => !f || dmLabel(d).toLowerCase().includes(f));
	const dmsOpen = open.has("dm") || Boolean(f);

	return (
		<div className="watch-picker" data-testid="watch-picker">
			<div className="row gap wrap watch-search">
				<div className="search-field"><Icon name="search" /><input type="search" placeholder={t("Search servers, channels, or DMs", "Cari server, channel, atau DM")} value={filter} onChange={(e) => setFilter(e.target.value)} aria-label={t("Search servers or channels", "Cari server atau channel")} /></div>
				<button className="btn primary" type="button" onClick={save} disabled={busy} data-testid="watch-save">
					{busy ? t("Saving…", "Menyimpan…") : t("Save watched conversations ({0})", "Simpan pantauan ({0})", selected.size)}
				</button>
			</div>
			{msg && <p className="notice bad small" role="alert">{text(msg)}</p>}
			<p className="hint small" data-testid="leads-hint">
				{t("Select the conversations to watch. Enable Leads or select a filter for conversations you want Claude to review.", "Pilih percakapan untuk dipantau. Centang Leads atau nama filter pada percakapan yang ingin dinilai Claude.")}
				{filters.length === 0 && <>{t(" Create a rule in ", " Buat aturan baru di ")}<a href="#/filter">{t("AI Filters", "Filter AI")}</a>.</>}
			</p>
			<ul className="tree">
				<li>
					<button type="button" className="tree-head" aria-expanded={dmsOpen} onClick={() => toggleOpen("dm")} data-testid="watch-dm-head">
						<Icon name="chevron" />{t(" DMs and group DMs (", " DM & grup DM (")}{dms.length})
					</button>
					{dmsOpen && (
						<ul>
							{dms.map((d) => (
								<li key={d.id} className="watch-row">
									<label>
										<input type="checkbox" checked={selected.has(d.id)} onChange={() => toggle(d.id)} data-testid={`watch-${d.id}`} />
										<span className="muted">{d.type === 3 ? "👥" : "@"}</span> {dmLabel(d)}
										{d.message_request && !d.spam && <span className="tag">{t("message request", "permintaan pesan")}</span>}
										{d.spam && <span className="tag bad">spam</span>}
									</label>
									{selected.has(d.id) && (
										<AiChoices id={d.id} pick={selected.get(d.id)!} filters={filters} onLeads={() => toggleLeads(d.id)} onFilter={(fid) => toggleFilter(d.id, fid)} />
									)}
								</li>
							))}
						</ul>
					)}
				</li>
				{structure.guilds
					.filter((g) => g.present)
					.map((g) => {
						const chans = (byGuild.get(g.id) || []).filter((c) => !f || (g.name || "").toLowerCase().includes(f) || (c.name || "").toLowerCase().includes(f));
						if (f && !chans.length) return null;
						const isOpen = open.has(g.id) || Boolean(f);
						return (
							<li key={g.id}>
								<button type="button" className="tree-head" aria-expanded={isOpen} onClick={() => toggleOpen(g.id)}>
									<Icon name="chevron" /> {g.name || g.id} {g.needsSubscription && <span className="tag">{t("large", "besar")}</span>}
								</button>
								{isOpen && (
									<ul>
										{chans.map((c) => (
											<li key={c.id} className="watch-row">
												<label>
													<input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} data-testid={`watch-${c.id}`} />
													<span className="muted">{TYPE_ICON[c.type] || "#"}</span> {c.name}
												</label>
												{selected.has(c.id) && (
													<AiChoices id={c.id} pick={selected.get(c.id)!} filters={filters} onLeads={() => toggleLeads(c.id)} onFilter={(fid) => toggleFilter(c.id, fid)} />
												)}
											</li>
										))}
									</ul>
								)}
							</li>
						);
					})}
			</ul>
		</div>
	);
}

type Kind = "" | "dm" | "watched";

export function LivePage({ status, openWatch = false }: { status: Status | null; openWatch?: boolean }) {
	const [items, setItems] = useState<FeedItem[]>([]);
	const [kind, setKind] = useState<Kind>("");
	const [guildId, setGuildId] = useState("");
	const [channelId, setChannelId] = useState("");
	const [structure, setStructure] = useState<Structure | null>(null);
	const [loading, setLoading] = useState(false);
	const [feedError, setFeedError] = useState<LocalizedMessage | null>(null);
	const [more, setMore] = useState(true);
	const [showPicker, setShowPicker] = useState(openWatch);
	const pending = useRef<FeedItem[]>([]);
	// a thread looked up after its first message was pushed: its names / "dipantau" for rows that arrive afterwards too
	const patches = useRef<Map<string, Partial<FeedItem>>>(new Map());
	// review 2026-11-27: only the latest /feed answer counts (a filter switch or "Lebih lama" answered late is dropped),
	// and messages pushed while it was on its way are kept when they are newer than its first row
	const loadSeq = useRef(0);
	const pushedSince = useRef<FeedItem[]>([]);
	useEffect(() => {
		if (openWatch) setShowPicker(true);
	}, [openWatch]);

	const loadStructure = useCallback(() => {
		api<Structure>("/structure", { background: true })
			.then(setStructure)
			.catch(() => {});
	}, []);
	useEffect(loadStructure, []);

	const load = useCallback(
		async (before?: string) => {
			const seq = ++loadSeq.current;
			if (!before) pushedSince.current = [];
			setLoading(true);
			setFeedError(null);
			try {
				const qs = new URLSearchParams({
					limit: "50",
					...(kind ? { kind } : {}),
					...(guildId ? { guildId } : {}),
					...(channelId ? { channelId } : {}),
					...(before ? { before } : {}),
				});
				const rows = await api<FeedItem[]>(`/feed?${qs}`);
				if (seq !== loadSeq.current) return;
				if (before) {
					setItems((prev) => {
						const seen = new Set(prev.map((p) => p.id));
						return [...prev, ...rows.filter((r) => !seen.has(r.id))];
					});
				} else {
					const top = rows[0] ? BigInt(rows[0].id) : null;
					const ids = new Set(rows.map((r) => r.id));
					const newer = pushedSince.current.filter((p) => !ids.has(p.id) && (top === null || BigInt(p.id) > top));
					setItems([...newer, ...rows].sort(byIdDesc));
				}
				setMore(rows.length === 50);
			} catch (e) {
				if (seq === loadSeq.current) setFeedError(errorMessage(e));
			} finally {
				if (seq === loadSeq.current) setLoading(false);
			}
		},
		[kind, guildId, channelId],
	);

	useEffect(() => {
		void load();
	}, [load]);

	useEffect(() => {
		const matches = (item: FeedItem) => {
			if (kind === "dm" && item.guildId) return false;
			if (kind === "watched" && !item.watched) return false;
			if (guildId && item.guildId !== guildId) return false;
			if (channelId && item.channelId !== channelId && item.parentId !== channelId) return false;
			return true;
		};
		// a busy account can push many messages a second: they are added in one render every 300 ms
		const flush = window.setInterval(() => {
			if (!pending.current.length) return;
			const batch = pending.current.splice(0);
			pushedSince.current = [...batch, ...pushedSince.current].slice(0, 500);
			setItems((prev) => {
				const seen = new Set(prev.map((p) => p.id));
				const fresh = batch
					.filter((b) => !seen.has(b.id) && (seen.add(b.id), true))
					.map((b) => (patches.current.has(b.channelId) ? { ...b, ...patches.current.get(b.channelId) } : b));
				return fresh.length ? [...fresh, ...prev].sort(byIdDesc).slice(0, 500) : prev;
			});
		}, 300);
		const offs = [
			socket.on("feed.message", (item: FeedItem) => {
				if (matches(item)) pending.current.push(item);
			}),
			// an edit / delete right after its message may find it still in the 300 ms batch (review 2026-11-27)
			socket.on("feed.update", (u: { id: string; content: string; editedAt: string | null }) => {
				const edit = (p: FeedItem) => (p.id === u.id ? { ...p, content: u.content, editedAt: u.editedAt } : p);
				pending.current = pending.current.map(edit);
				pushedSince.current = pushedSince.current.map(edit);
				setItems((prev) => prev.map(edit));
			}),
			socket.on("feed.delete", (u: { id: string }) => {
				const gone = (p: FeedItem) => (p.id === u.id ? { ...p, deleted: true } : p);
				pending.current = pending.current.map(gone);
				pushedSince.current = pushedSince.current.map(gone);
				setItems((prev) => prev.map(gone));
			}),
			// a thread Solo did not know was looked up: its names (and "dipantau") for the rows already shown
			socket.on("feed.channel", (c: { channelId: string; channelName: string | null; parentName: string | null; guildName: string | null; kind: string; watched: boolean; rootChannelId?: string }) => {
				const patch: Partial<FeedItem> = { channelName: c.channelName, parentName: c.parentName, kind: c.kind, watched: c.watched, ...(c.guildName ? { guildName: c.guildName } : {}) };
				if (c.kind === "thread" && c.rootChannelId) patch.parentId = c.rootChannelId;
				patches.current.set(c.channelId, patch);
				if (patches.current.size > 500) patches.current.delete(patches.current.keys().next().value as string);
				const apply = (p: FeedItem) => (p.channelId === c.channelId ? { ...p, ...patch } : p);
				pending.current = pending.current.map(apply);
				pushedSince.current = pushedSince.current.map(apply);
				setItems((prev) => prev.map(apply));
			}),
			// after a reconnect (e.g. the server restarted) the newest messages are fetched again
			socket.on("__open", () => void load()),
		];
		return () => {
			window.clearInterval(flush);
			pending.current = [];
			for (const off of offs) off();
		};
	}, [kind, guildId, channelId, load]);

	const guilds = (structure?.guilds || []).filter((g) => g.present);
	const channels = (structure?.channels || []).filter((c) => c.guild_id === guildId && [0, 2, 5, 13, 15, 16].includes(c.type));
	const big = status?.monitor?.bigServers;
	const storage = status?.storage;
	const storeAll = status?.monitor?.storeAll !== false;

	return (
		<div className="stack">
			<section className="card live-controls">
				<div className="row between wrap section-toolbar">
					<SectionHeading icon="live" title={t("Message sources", "Sumber pesan")} />
					<button className={`btn ${showPicker ? "soft" : "primary"}`} type="button" aria-expanded={showPicker} onClick={() => setShowPicker((v) => !v)} data-testid="btn-watch">
						<Icon name={showPicker ? "close" : "settings"} /> {showPicker ? t("Close picker", "Tutup pilihan") : t("Manage watched conversations", "Atur pantauan")}
					</button>
				</div>
				<div className="row gap wrap live-toolbar">
					<div className="seg" role="group" aria-label={t("Source", "Sumber")}>
						{(
							[
								["", t("All", "Semua")],
								["dm", "DM"],
								["watched", t("Watched only", "Dipantau saja")],
							] as [Kind, string][]
						).map(([k, label]) => (
							<button key={k} type="button" aria-pressed={kind === k} className={kind === k ? "active" : ""} onClick={() => {
								setKind(k);
								if (k === "dm") {
									setGuildId("");
									setChannelId("");
								}
							}} data-testid={`feed-kind-${k || "all"}`}>
								{label}
							</button>
						))}
					</div>
					<select
						value={guildId}
						onChange={(e) => {
							setGuildId(e.target.value);
							setChannelId("");
						}}
						aria-label={t("Server", "Server")}
						data-testid="feed-guild"
						disabled={kind === "dm"}
					>
						<option value="">{t("All servers", "Semua server")}</option>
						{guilds.map((g) => (
							<option key={g.id} value={g.id}>
								{g.name || g.id}
							</option>
						))}
					</select>
					{guildId && (
						<select value={channelId} onChange={(e) => setChannelId(e.target.value)} aria-label={t("Channel", "Channel")} data-testid="feed-channel">
							<option value="">{t("All channels", "Semua channel")}</option>
							{channels.map((c) => (
								<option key={c.id} value={c.id}>
									{TYPE_ICON[c.type] || "#"} {c.name}
								</option>
							))}
						</select>
					)}
				</div>
				<p className="hint" data-testid="live-scope">
					{storeAll
						? t("Watched conversations: {0}.", "{0} percakapan dipantau.", status?.counts.watched ?? 0)
						: t("Solo saves DMs and watched channels.", "Solo menyimpan DM dan channel yang dipantau.")}
					{big?.enabled && big.bigServers > 0 ? t(" Large servers: {0} of {1} open.", " Server besar: {0} dari {1} sudah terbuka.", big.subscribed, big.targets) : ""}
					{big && !big.enabled ? t(" Large servers: only those with watched channels (Settings).", " Server besar: hanya yang punya channel dipantau (Pengaturan).") : ""}
				</p>
				{status && status.connection.state !== "connected" && (
					<p className="notice warn small">
						{connectionLabel(status.connection)}{t(". Solo catches up on new messages after reconnecting to Discord. ", ". Pesan baru akan disusul setelah Discord tersambung. ")}<a href="#/akun">{t("Check Discord account", "Periksa akun Discord")}</a>
					</p>
				)}
				{storage && storage.state !== "ok" && (
					<p className="notice bad small" data-testid="storage-warning">
						{storage.state === "stop"
							? t("Server disk space is critically low. Messages still appear here. Free up disk space to resume saving them. See Account.", "Disk server hampir penuh: pesan baru TIDAK disimpan (masih tampil di sini). Kosongkan disk, lihat tab Akun.")
							: t("Storage for unwatched server channels is paused. Their messages still appear here. Solo continues saving DMs and watched channels. See Account.", "Penyimpanan dijeda: pesan dari channel server yang tidak dipantau tidak disimpan dulu (masih tampil di sini). DM dan channel dipantau tetap disimpan. Lihat tab Akun.")}
					</p>
				)}
				{showPicker && (
					<WatchPicker
						onSaved={() => {
							setShowPicker(false);
							loadStructure();
							void load();
						}}
					/>
				)}
			</section>
			<section className="card" aria-busy={loading}>
				<SectionHeading icon="chat" title={t("Latest messages", "Pesan terbaru")} />
				{feedError && <p className="notice bad" role="alert">{text(feedError)} <button className="text-button" type="button" onClick={() => void load()}>{t("Try again", "Coba lagi")}</button></p>}
				{items.length === 0 && (loading ? <p className="muted" role="status">{t("Loading messages…", "Memuat pesan…")}</p> : !feedError && (
					<EmptyState icon="chat" title={t("No messages in this view", "Belum ada pesan di tampilan ini")}
						action={(kind || guildId || channelId) && <button className="btn" type="button" onClick={() => {
							setKind("");
							setGuildId("");
							setChannelId("");
						}}>{t("Show all messages", "Tampilkan semua pesan")}</button>}>
						{kind || guildId || channelId ? t("Try showing messages from all sources.", "Coba tampilkan semua sumber pesan.") : t("Incoming messages appear here while Discord monitoring is running.", "Pesan masuk akan muncul saat pantauan Discord berjalan.")}
					</EmptyState>
				))}
				<ul className="feed" data-testid="feed">
					{items.map((item) => (
						<li
							key={item.id}
							className={`feed-item ${item.deleted ? "deleted" : ""} ${item.self ? "self" : ""}`}
							data-testid="feed-item"
							data-id={item.id}
							data-channel={item.channelId}
							data-watched={item.watched ? "1" : "0"}
						>
							<span className="feed-avatar" aria-hidden="true">{(item.authorName || "?").trim().slice(0, 1).toUpperCase() || "?"}</span>
							<div className="feed-entry">
								<div className="feed-meta">
									<span className="feed-where">{where(item)}</span>
									<span className="muted small">{fmtTime(item.createdAt)}</span>
									{item.watched && <span className="tag ok">{t("watched", "dipantau")}</span>}
									{item.source === "backfill" && <span className="tag">{t("recovered", "tersusul")}</span>}
									{item.messageRequest && !item.spam && <span className="tag">{t("message request", "permintaan pesan")}</span>}
									{item.spam && <span className="tag bad">spam</span>}
									{item.notStored && <span className="tag bad">{t("unsaved", "tidak disimpan")}</span>}
									{item.deleted && <span className="tag bad">{t("deleted", "dihapus")}</span>}
									{item.editedAt && <span className="tag" data-testid="tag-edited">{t("edited", "diedit")}</span>}
								</div>
								<div className="feed-author">
									{item.authorName}
									{item.authorBot && <span className="tag">BOT</span>}
								</div>
								{item.content && <div className="feed-content">{item.content}</div>}
								{(item.attachments.length > 0 || item.embeds > 0 || item.forwarded) && (
									<div className="feed-attachments muted small">
										{item.attachments.length > 0 && <span><Icon name="paperclip" /> {item.attachments.map((a) => a.name).join(", ")}</span>}
										{item.embeds > 0 && <span>{item.embeds}{t(" embeds", " sematan")}</span>}
										{item.forwarded && <span>{t("Forwarded", "Diteruskan")}</span>}
									</div>
								)}
							</div>
						</li>
					))}
				</ul>
				{more && items.length > 0 && (
					<button className="btn ghost load-more" type="button" disabled={loading} onClick={() => load(items[items.length - 1]?.id)}>
						{loading ? t("Loading…", "Memuat…") : t("Show older messages", "Tampilkan pesan lebih lama")}
					</button>
				)}
			</section>
		</div>
	);
}
