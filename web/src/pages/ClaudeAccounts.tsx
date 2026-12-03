import { api, ApiError, errorMessage } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { fmtTime, num } from "../format";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

const path = "/claude/accounts";

interface ClaudeAccount {
	id: string;
	label: string | null;
	email: string | null;
	status: "pending" | "logging_in" | "active" | "expired";
	lastCheckedAt: string | null;
	lastUsedAt: string | null;
}

interface AccountList {
	accounts: ClaudeAccount[];
}

interface LoginSession {
	sessionId: string;
	command: string | null;
	expiresAt: string;
}

const ACCOUNT_STATUS: Record<ClaudeAccount["status"], [string, string]> = {
	pending: ["Sign-in required", "warn"],
	logging_in: ["Signing in", "warn"],
	active: ["Active", "ok"],
	expired: ["Sign-in required again", "warn"],
};

const loginErrors: Record<string, string> = {
	claude_cli_missing: "Claude Code could not be found on the Solo server. Check the installation or set CLAUDE_CLI_PATH.",
	claude_launch_failed: "The Claude Code terminal could not open. Check the Claude Code installation on the Solo server.",
	claude_launch_timeout: "The Claude Code terminal took too long to open. Try again.",
	claude_check_failed: "Solo could not read the Claude Code sign-in status.",
	claude_check_timeout: "Claude Code took too long to report its sign-in status. Try again.",
	claude_account_missing: "This Claude account could not be found.",
	claude_account_busy: "A sign-in is already in progress. Finish or cancel it first.",
	claude_login_pending: "Claude Code is still waiting. Finish authorization in the browser and terminal, then check again.",
	claude_login_expired: "The sign-in session expired. Close this dialog and sign in again.",
	claude_login_failed: "Claude Code exited before sign-in finished. Close this dialog and sign in again.",
	claude_invalid_account: "The account ID is invalid.",
	claude_invalid_label: "Use at most 100 characters for the account label.",
};

function claudeError(error: unknown) {
	return (error instanceof ApiError && loginErrors[error.code]) || errorMessage(error);
}

function accountName(account: ClaudeAccount) {
	return account.label || account.email || `Account ${account.id.slice(0, 8)}`;
}

function ClaudeLoginDialog({ account, session, onDone }: {
	account: ClaudeAccount;
	session: LoginSession;
	onDone: (message?: string) => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const [busy, setBusy] = useState<"complete" | "cancel" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [expired, setExpired] = useState(false);
	const [terminal, setTerminal] = useState(false);
	const ended = expired || terminal;
	const loginPath = `${path}/${account.id}/login`;

	useEffect(() => {
		const element = dialog.current;
		element?.showModal();
		const timer = window.setTimeout(() => setExpired(true), Math.max(0, Date.parse(session.expiresAt) - Date.now()));
		return () => {
			window.clearTimeout(timer);
			element?.close();
		};
	}, [session.expiresAt]);

	async function finish(action: "complete" | "cancel") {
		if (busy) return;
		if (action === "cancel" && ended) {
			onDone();
			return;
		}
		setBusy(action);
		setError(null);
		try {
			await api(`${loginPath}/${action}`, {
				method: "POST",
				body: { sessionId: session.sessionId },
			});
			onDone(action === "complete" ? "Claude account connected." : "Claude sign-in canceled.");
		} catch (err) {
			if (err instanceof ApiError && ["claude_login_expired", "claude_login_failed", "claude_account_missing"].includes(err.code)) {
				setTerminal(true);
			}
			setError(claudeError(err));
		} finally {
			setBusy(null);
		}
	}

	return (
		<dialog className="modal claude-login" ref={dialog} aria-labelledby="claude-login-title" onCancel={(event) => {
			event.preventDefault();
			void finish("cancel");
		}}>
			<h2 id="claude-login-title">Sign in to Claude Code</h2>
			<p className="muted small">{accountName(account)}{" · Expires at "}{fmtTime(session.expiresAt)}</p>
			{!ended && (
				<>
					{session.command ? (
						<>
							<p>Run this command in a terminal on the computer running Solo.</p>
							<pre className="claude-terminal-command"><code>{session.command}</code></pre>
						</>
					) : <p>Solo opened a Claude Code terminal on the computer running Solo.</p>}
					<p>Follow the Claude Code sign-in instructions. If the browser shows an authorization code, paste it into the Claude Code terminal.</p>
				</>
			)}
			{(error || (expired && !busy)) && <p role="alert" className="notice bad">{error || loginErrors.claude_login_expired}</p>}
			<div className="row gap wrap claude-login-actions">
				{!ended && <button className="btn primary" type="button" disabled={Boolean(busy)} onClick={() => void finish("complete")}>
					{busy === "complete" ? "Verifying…" : "Verify sign-in"}
				</button>}
				<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => void finish("cancel")}>
					{busy === "cancel" ? "Canceling…" : ended ? "Close" : "Cancel sign-in"}
				</button>
			</div>
		</dialog>
	);
}

export function ClaudeAccountsPage({ selectedAccountId }: { selectedAccountId?: string | null }) {
	const [data, setData] = useState<AccountList | null>(null);
	const [busy, setBusy] = useState<string | null>("load");
	const [showAdd, setShowAdd] = useState(false);
	const [label, setLabel] = useState("");
	const [login, setLogin] = useState<{ account: ClaudeAccount; session: LoginSession } | null>(null);
	const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "bad"; message: string } | null>(null);
	const latestLoad = useRef(0);

	const load = useCallback(async (background = false) => {
		const version = ++latestLoad.current;
		setBusy("load");
		try {
			const result = await api<AccountList>(path, { background });
			if (version === latestLoad.current) setData(result);
		} catch (error) {
			if (version === latestLoad.current) setFeedback({ tone: "bad", message: claudeError(error) });
		} finally {
			if (version === latestLoad.current) setBusy(null);
		}
	}, []);

	useEffect(() => { void load(true); }, [load]);

	async function run(action: string, task: () => Promise<void>) {
		setBusy(action);
		setFeedback(null);
		try {
			await task();
		} catch (error) {
			setFeedback({ tone: "bad", message: claudeError(error) });
		} finally {
			setBusy(null);
		}
	}

	function add(event: FormEvent) {
		event.preventDefault();
		void run("add", async () => {
			const account = await api<ClaudeAccount>(path, { method: "POST", body: { label: label.trim() } });
			setData((current) => current && { ...current, accounts: [...current.accounts, account] });
			setShowAdd(false);
			setLabel("");
			await openLogin(account);
		});
	}

	async function openLogin(account: ClaudeAccount) {
		const session = await api<LoginSession>(`${path}/${account.id}/login/start`, { method: "POST" });
		setLogin({ account, session });
	}

	function start(account: ClaudeAccount) {
		void run(`login-${account.id}`, () => openLogin(account));
	}

	function check(account: ClaudeAccount) {
		void run(`check-${account.id}`, async () => {
			const result = await api<ClaudeAccount>(`${path}/${account.id}/check`, { method: "POST" });
			const healthy = result.status === "active";
			setFeedback({
				tone: healthy ? "ok" : "warn",
				message: healthy ? `${accountName(result)} is signed in to Claude Code.` : `${accountName(result)} needs to sign in to Claude Code.`,
			});
			await load(true);
		});
	}

	const accounts = data?.accounts ?? [];
	const active = accounts.filter((account) => account.status === "active").length;

	return (
		<div className="stack">
			<section className="card" aria-label={"Claude account list"}>
				<div className="row between wrap section-toolbar">
					<SectionHeading icon="account" title={"Accounts"}>
						{data && `Accounts: ${num(accounts.length)} · Active: ${num(active)}`}
					</SectionHeading>
					<div className="row gap wrap">
						<button className="btn" type="button" disabled={Boolean(busy)} onClick={() => {
							setFeedback(null);
							void load();
						}}>Reload</button>
						<button className="btn primary" type="button" disabled={Boolean(busy) || !data}
							aria-expanded={showAdd} onClick={() => setShowAdd((current) => !current)}>
							<Icon name="plus" />{" Add account"}
						</button>
					</div>
				</div>
				{feedback && <p className={`notice ${feedback.tone}`} role={feedback.tone === "bad" ? "alert" : "status"}>{feedback.message}</p>}
				{showAdd && data && (
					<form className="form claude-add" onSubmit={add}>
						<label>
							{"Account label "}<span className="muted small">(optional)</span>
							<input value={label} maxLength={100} autoFocus placeholder={"e.g. Primary Claude"}
								onChange={(event) => setLabel(event.target.value)} disabled={Boolean(busy)} />
						</label>
						<div className="row gap wrap">
							<button className="btn primary" type="submit" disabled={Boolean(busy)}>
								{busy === "add" ? "Opening sign-in…" : "Save and sign in"}
							</button>
							<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => setShowAdd(false)}>Cancel</button>
						</div>
					</form>
				)}
				{!data && busy === "load" && <p className="muted" role="status">Loading Claude accounts…</p>}
				{data && accounts.length === 0 && (
					<EmptyState icon="account" title={"No Claude accounts yet"}>Select Add account to sign in to Claude Code.</EmptyState>
				)}
				{accounts.length > 0 && (
					<ul className="claude-accounts">
						{accounts.map((account) => {
							const [status, tone] = ACCOUNT_STATUS[account.status];
							const loginLabel = account.status === "pending" ? "Start sign-in" : account.status === "logging_in" ? "Continue sign-in" : "Sign in again";
							return (
								<li className="claude-account" key={account.id}>
									<div className="claude-account-identity">
										<span className="icon-tile"><Icon name="account" /></span>
										<div>
											<h3>{accountName(account)}</h3>
											{account.label && account.email && <span className="small muted">{account.email}</span>}
										</div>
									</div>
									<div className="claude-account-state">
										<span className={`pill ${tone}`}><span className="dot" />{status}</span>
										{selectedAccountId === account.id && <span className="tag accent">Selected account</span>}
									</div>
									<dl className="claude-last-check small">
										<dt>Sign-in last checked</dt>
										<dd>{account.lastCheckedAt ? fmtTime(account.lastCheckedAt) : "Never checked"}</dd>
										<dt>Last used for AI</dt>
										<dd>{account.lastUsedAt ? fmtTime(account.lastUsedAt) : "Never used"}</dd>
									</dl>
									<div className="row gap wrap">
										<button className={`btn small ${account.status === "pending" ? "primary" : ""}`} type="button"
											disabled={Boolean(busy)} onClick={() => start(account)}>
											{busy === `login-${account.id}` ? "Opening…" : loginLabel}
										</button>
										<button className="btn small" type="button" disabled={Boolean(busy) || account.status === "logging_in"}
											onClick={() => check(account)}>
											{busy === `check-${account.id}` ? "Checking…" : "Check sign-in status"}
										</button>
									</div>
								</li>
							);
						})}
					</ul>
				)}
			</section>
			{login && <ClaudeLoginDialog {...login} onDone={(message) => {
				setLogin(null);
				if (message) setFeedback({ tone: "ok", message });
				void load(true);
			}} />}
		</div>
	);
}
