import { api, errorMessage } from "../api";
import { LoginScreencast } from "../components/LoginScreencast";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { ago, bytes, clock, connectionLabel, fmtTime, num, STATE_LABEL, STATE_TONE } from "../format";
import type { Status } from "../types";
import { useEffect, useState } from "react";

interface HealthEvent {
	id: string;
	at: string;
	kind: string;
	detail: Record<string, unknown> | null;
}

/** B6: why Discord stopped the reads, in plain words. */
export function readerBlockText(block: { code: string; kind: string | null; discordCode: number | null } | null): string {
	if (!block) return "";
	if (block.code === "captcha_required") return "Discord requested a CAPTCHA before allowing reads.";
	if (block.code === "ip_rate_limited") return "Discord or Cloudflare temporarily blocked the server's IP address after too many requests.";
	if (block.kind === "discord_40002") return "Discord requested account verification (code 40002).";
	if (block.kind === "discord_40001") return "Discord refused account access (code 40001).";
	if (block.kind === "discord_40003") return "Discord restricted the account after DMs were opened too quickly (code 40003).";
	if (block.kind === "non_json_403") return "Discord or Cloudflare returned a block page.";
	if (block.kind === "consecutive_403") return "Discord refused access to several channels in a row.";
	return `Discord refused account access (${block.kind || block.code}).`;
}

const EVENT_TEXT: Record<string, (d: Record<string, any>) => string> = {
	state: (d) => `Status: ${STATE_LABEL[d.state] || d.state}`,
	guild_lost: (d) => `Server lost: ${d.name || d.guildId} (${d.reason === "removed" ? "left or removed" : "missing from the server list"})`,
	guild_unavailable: (d) => `Server temporarily unavailable due to a Discord outage: ${d.guildId}`,
	account_restricted: (d) => `Reads paused: ${readerBlockText(d as never)}`,
	reader_unblocked: () => "The owner resumed reads.",
	storage: (d) =>
		d.state === "ok"
			? "Storage recovered. All incoming messages are being saved."
			: d.state === "stop"
				? "Disk space is critically low. Storage is paused."
				: `Storage paused for unwatched channels (${d.reason === "db_cap" ? "database limit reached" : "low disk space"}).`,
};

/** R1: storage use + the storage guard (store-all must never fill the disk silently). */
function StorageCard({ status }: { status: Status }) {
	const s = status.storage;
	const m = status.monitor;
	if (!s) return null;
	return (
		<section className="card" data-testid="storage-card">
			<SectionHeading icon="storage" title={"Storage"} />
			{s.state !== "ok" && (
				<p className="notice bad" data-testid="storage-state">
					{s.state === "stop"
						? "Server disk space is critically low. New messages still appear in Live. Free up disk space to resume saving them."
						: s.reason === "db_cap"
							? `The database exceeded ${bytes(s.limits.maxDbBytes)}. Solo is saving DMs and watched channels only.`
							: `Only ${bytes(s.freeBytes)} of disk space remains. Solo is saving DMs and watched channels only.`}
					{s.skipped ? ` Messages waiting to be saved: ${num(s.skipped)}.` : ""}
				</p>
			)}
			<dl className="kv" data-testid="storage">
				<dt>Mode</dt>
				<dd>{m?.storeAll !== false ? "Save all incoming messages" : "Save DMs and watched channels"}</dd>
				<dt>Database</dt>
				<dd data-testid="storage-db">
					{bytes(s.dbBytes)}
					{s.limits.maxDbBytes ? ` (limit: ${bytes(s.limits.maxDbBytes)})` : ""}
				</dd>
				<dt>Messages</dt>
				<dd>
					{num(s.messages)} ({bytes(s.messageBytes)})
				</dd>
				<dt>Files and images</dt>
				<dd>
					{num(s.mediaFiles)}{" files ("}{bytes(s.mediaBytes)})
				</dd>
				<dt>Export files</dt>
				<dd>{bytes(s.exportBytes)}</dd>
				<dt>Server disk</dt>
				<dd data-testid="storage-free">
					{bytes(s.freeBytes)}{" free"}{s.totalBytes ? ` of ${bytes(s.totalBytes)}` : ""}{" · pause below "}{bytes(s.limits.pauseFreeBytes)}, stop below{" "}
					{bytes(s.limits.stopFreeBytes)}
				</dd>
			</dl>
		</section>
	);
}

/** R1: what the live monitor is doing (big servers, catch-up, unknown threads, the read caps). */
function MonitorCard({ status }: { status: Status }) {
	const m = status.monitor;
	if (!m) return null;
	const big = m.bigServers;
	const c = m.catchup;
	const budget = status.readBudget;
	return (
		<section className="card" data-testid="monitor-card">
			<SectionHeading icon="live" title={"Monitoring status"} />
			<dl className="kv">
				<dt>Large servers</dt>
				<dd data-testid="big-servers">
					{big
						? big.enabled
							? `${big.subscribed} of ${big.targets} open · ${big.opensLastHour}/${big.maxOpensPerHour} opened per hour`
							: `Off (servers with watched channels only: ${big.subscribed} of ${big.targets})`
						: "-"}
				</dd>
				<dt>Catch-up</dt>
				<dd data-testid="catchup">
					{c
						? `${c.pending ? `Channels waiting: ${num(c.pending)}` : "Up to date"}${c.fetched_24h ? ` · Messages recovered in 24 hours: ${num(c.fetched_24h)}` : ""}${
								c.pausedUntil ? ` · read limit pause until ${clock(c.pausedUntil)}` : ""
							}${
								c.pending && c.waitingFor === "storage"
									? " · waiting for disk space"
									: c.pending && c.waitingFor === "low_share"
										? " · unwatched channels are waiting for reads"
										: ""
							}`
						: "-"}
				</dd>
				<dt>New threads</dt>
				<dd>{m.threads ? `Identified: ${num(m.threads.resolved)}${m.threads.pending ? `, pending: ${m.threads.pending}` : ""}` : "-"}</dd>
				<dt>Discord read limits</dt>
				<dd data-testid="read-budget">
					{budget
						? `${num(budget.hour)}/${num(budget.perHour)} per hour · ${num(budget.day)}/${num(budget.perDay)} per 24 hours${budget.monitor ? ` (monitoring: ${num(budget.monitor.hour)}/${num(budget.monitor.perHour)} per hour)` : ""}`
						: "-"}
				</dd>
			</dl>
		</section>
	);
}

export function AccountPage({ status, refresh }: { status: Status | null; refresh: (bg?: boolean) => Promise<void> }) {
	const [showLogin, setShowLogin] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [events, setEvents] = useState<HealthEvent[]>([]);

	const loadEvents = (background = true) =>
		api<HealthEvent[]>("/health/events?limit=30", { background })
			.then(setEvents)
			.catch(() => {});

	useEffect(() => {
		void loadEvents(false);
	}, []);
	useEffect(() => {
		void loadEvents();
	}, [status?.connection.state, status?.readerBlock?.at]);

	const act = async (path: string) => {
		setBusy(true);
		setError(null);
		try {
			await api(path, { method: "POST" });
			await refresh(false);
		} catch (e) {
			setError(errorMessage(e));
		} finally {
			setBusy(false);
		}
	};

	if (!status) return <p className="muted" role="status">Loading account status…</p>;
	const c = status.connection;
	const g = c.gateway;
	const acc = status.account;
	const connected = c.state === "connected";
	const wantsRunning = c.desired === "running";
	const waiting = wantsRunning && (c.state === "offline" || c.state === "error");
	const needsLogin = !acc.discordUserId || c.state === "login_required" || c.state === "wrong_account";
	const block = status.readerBlock;

	return (
		<div className="grid account-grid">
			{block && (
				<section className="card account-alert" data-testid="reader-block" aria-label={"Discord reads paused"}>
					<span className="icon-tile"><Icon name="alert" /></span>
					<div>
						<h2>Discord reads paused</h2>
						<p>{readerBlockText(block)}{" Exports and catch-up are waiting. Live monitoring is still running."}</p>
						<p className="small">Complete the verification Discord asks for before resuming.</p>
						<button className="btn" type="button" disabled={busy} onClick={() => act("/discord/reader/unblock")} data-testid="btn-unblock">
							I've checked, resume reads
						</button>
					</div>
				</section>
			)}
			<section className="card account-primary">
				<SectionHeading icon="account" title={"Account connection"} />
				{acc.discordUserId ? (
					<div className="account-row">
						<div className="avatar-fallback" aria-hidden="true">
							{(acc.globalName || acc.username || "?").slice(0, 1).toUpperCase()}
						</div>
						<div>
							<div className="account-name" data-testid="account-name">
								{acc.globalName || acc.username}
							</div>
							<div className="muted small">@{acc.username} · ID {acc.discordUserId}</div>
						</div>
					</div>
				) : (
					<p className="muted">No Discord account connected.</p>
				)}
				<div className="row gap wrap account-status">
					<span className={`pill ${STATE_TONE[c.state] || "idle"}`} data-testid="account-state" data-state={c.state}>
						<span className="dot" />{connectionLabel(c)}
					</span>
					{acc.lastLoginAt && <span className="muted small">{"Last sign-in "}{fmtTime(acc.lastLoginAt)}</span>}
				</div>
				{c.state === "login_required" && <p className="notice bad">Your Discord session expired. Select Sign in again.</p>}
				{c.state === "wrong_account" && c.wrongAccount && (
					<p className="notice bad">
						{"Chrome signed in with a different account (ID "}{c.wrongAccount.actual}{"). This Solo instance is linked to ID "}{c.wrongAccount.expected}. Sign in again with the linked account.
					</p>
				)}
				{c.state === "offline" && (
					<p className="notice warn" data-testid="offline-notice">
						This server cannot reach Discord (network or Discord outage
						{g?.offlineSince ? ` since ${clock(g.offlineSince)}` : ""}). Monitoring retries automatically
						{g?.nextProbeAt ? `, next at ${clock(g.nextProbeAt)}` : ""}. Solo catches up on missed messages once connected.
					</p>
				)}
				{c.state === "error" && (
					<p className="notice bad" data-testid="error-notice">
						Monitoring failed{c.lastError ? ` (${c.lastError})` : ""}.
						{wantsRunning && c.retry
							? ` Retrying at ${clock(c.retry.at)} (attempt ${c.retry.attempt}). You can also select Retry now.`
							: wantsRunning
								? " Select Retry now to try again."
								: " Select Start monitoring to try again."}
					</p>
				)}
				{error && <p className="notice bad" role="alert">{error}</p>}
				<div className="row gap wrap account-actions">
					{connected && <a className="btn primary" href="#/live"><Icon name="live" />{" Open live feed "}<Icon name="arrow" /></a>}
					<button className={`btn ${needsLogin ? "primary" : ""}`} type="button" onClick={() => setShowLogin(true)} disabled={busy || c.state === "logging_in"} data-testid="btn-login">
						{acc.discordUserId ? "Sign in again" : "Connect Discord account"}
					</button>
					{acc.discordUserId && !wantsRunning && (
						<button className={`btn ${needsLogin ? "" : "primary"}`} type="button" onClick={() => act("/discord/realtime/start")} disabled={busy} data-testid="btn-start">
							Start monitoring
						</button>
					)}
					{acc.discordUserId && waiting && (
						<button className="btn" type="button" onClick={() => act("/discord/realtime/retry")} disabled={busy} data-testid="btn-retry">
							Retry now
						</button>
					)}
					{wantsRunning && (
						<button className="btn ghost" type="button" onClick={() => act("/discord/realtime/stop")} disabled={busy} data-testid="btn-stop">
							Stop monitoring
						</button>
					)}
				</div>
			</section>

			<section className="card account-overview">
				<SectionHeading icon="chat" title={"Data summary"} />
				<dl className="account-metrics">
					<div><dt>Saved messages</dt><dd>{num(status.counts.messages)}</dd></div>
					<div><dt>Servers</dt><dd data-testid="guild-count">{num(status.counts.guilds)}{status.counts.guilds_lost ? <small>{num(status.counts.guilds_lost)}{" lost"}</small> : null}</dd></div>
					<div><dt>Channels</dt><dd>{num(status.counts.channels)}</dd></div>
					<div><dt>DM conversations</dt><dd>{num(status.counts.dms)}{status.counts.dm_requests ? <small>{num(status.counts.dm_requests)}{" message requests"}</small> : null}</dd></div>
				</dl>
			</section>

			<section className="card">
				<SectionHeading icon="check" title={"Connection health"} />
				<dl className="kv" data-testid="health">
					<dt>Discord connection</dt>
					<dd>{g ? (g.healthy ? "Healthy" : g.phase === "offline" ? "Offline" : g.phase) : "-"}</dd>
					<dt>Connected since</dt>
					<dd>{g?.lastConnectedAt ? fmtTime(g.lastConnectedAt) : "-"}</dd>
					<dt>Last activity</dt>
					<dd data-testid="last-event">{status.lastEventAt ? ago(status.lastEventAt) : g?.lastDispatchAt ? ago(g.lastDispatchAt) : "-"}</dd>
					<dt>Friends</dt>
					<dd>{status.counts.friends}</dd>
					<dt>Messages recovered</dt>
					<dd>
						{status.backfill.runs ? `Recovered: ${status.backfill.stored} (${ago(status.backfill.lastAt)})` : "-"}
					</dd>
				</dl>
				{g && <details className="technical-details">
					<summary>Technical connection details</summary>
					<dl className="kv">
						<dt>READY / RESUMED</dt>
						<dd>{g.readies} / {g.resumes}{g.lastReadyAt ? ` (READY ${ago(g.lastReadyAt)})` : ""}</dd>
						<dt>Disconnects / reloads / recreates</dt>
						<dd>{g.disconnects} / {g.reloads} / {g.recreates}</dd>
						<dt>Internet outages</dt>
						<dd>{g.outages || 0}{" times"}</dd>
					</dl>
				</details>}
				{connected && g && !g.hasClientHeaders && <p className="notice warn small">History reads are waiting for Discord client headers.</p>}
			</section>

			<StorageCard status={status} />
			<MonitorCard status={status} />

			<section className="card">
				<SectionHeading icon="server" title={"Lost servers"} />
				{status.lostGuilds.length === 0 ? (
					<p className="muted">All servers are still available.</p>
				) : (
					<ul className="list" data-testid="lost-guilds">
						{status.lostGuilds.map((g) => (
							<li key={g.id}>
								<span className="strong">{g.name || g.id}</span> <span className="muted small">{fmtTime(g.lost_at)}</span>
							</li>
						))}
					</ul>
				)}
			</section>

			<section className="card account-history">
				<SectionHeading icon="clock" title={"Connection history"} />
				{events.length === 0 && <EmptyState icon="clock" title={"No connection activity yet"} />}
				<ul className="list health-events small" data-testid="health-events">
					{events.map((ev) => (
						<li key={ev.id}>
							<span className="muted">{fmtTime(ev.at)}</span> {EVENT_TEXT[ev.kind]?.(ev.detail || {}) || ev.kind}
						</li>
					))}
				</ul>
			</section>

			{showLogin && (
				<LoginScreencast
					onClose={() => {
						setShowLogin(false);
						void refresh(false);
					}}
				/>
			)}
		</div>
	);
}
