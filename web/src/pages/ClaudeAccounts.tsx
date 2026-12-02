import { api, ApiError, errorMessage } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { fmtTime, num } from "../format";
import { message, t, text, type LocalizedMessage } from "../i18n";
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

const ACCOUNT_STATUS: Record<ClaudeAccount["status"], [LocalizedMessage, string]> = {
	pending: [message("Sign-in required", "Perlu login"), "warn"],
	logging_in: [message("Signing in", "Sedang login"), "warn"],
	active: [message("Active", "Aktif"), "ok"],
	expired: [message("Sign-in required again", "Perlu login ulang"), "warn"],
};

const loginErrors: Record<string, LocalizedMessage> = {
	claude_cli_missing: message("Claude Code could not be found on the Solo server. Check the installation or set CLAUDE_CLI_PATH.", "Claude Code belum ditemukan di server Solo. Periksa instalasinya atau atur CLAUDE_CLI_PATH."),
	claude_launch_failed: message("The Claude Code terminal could not open. Check the Claude Code installation on the Solo server.", "Terminal Claude Code gagal dibuka. Periksa instalasi Claude Code di server Solo."),
	claude_launch_timeout: message("The Claude Code terminal took too long to open. Try again.", "Terminal Claude Code terlalu lama dibuka. Coba lagi."),
	claude_check_failed: message("Solo could not read the Claude Code sign-in status.", "Solo gagal membaca status login dari Claude Code."),
	claude_check_timeout: message("Claude Code took too long to report its sign-in status. Try again.", "Claude Code terlalu lama mengembalikan status login. Coba lagi."),
	claude_account_missing: message("This Claude account could not be found.", "Akun Claude ini tidak ditemukan."),
	claude_account_busy: message("A sign-in is already in progress. Finish or cancel it first.", "Sesi login sedang berjalan. Selesaikan atau batalkan sesi itu."),
	claude_login_pending: message("Claude Code is still waiting. Finish authorization in the browser and terminal, then check again.", "Claude Code masih menunggu. Selesaikan otorisasi di browser dan terminal, lalu periksa kembali."),
	claude_login_expired: message("The sign-in session expired. Close this dialog and sign in again.", "Sesi login kedaluwarsa. Tutup dialog dan mulai login lagi."),
	claude_login_failed: message("Claude Code exited before sign-in finished. Close this dialog and sign in again.", "Claude Code keluar sebelum login selesai. Tutup dialog dan mulai login lagi."),
	claude_invalid_account: message("The account ID is invalid.", "ID akun tidak valid."),
	claude_invalid_label: message("Use at most 100 characters for the account label.", "Label akun maksimal 100 karakter."),
};

function claudeError(error: unknown) {
	return (error instanceof ApiError && loginErrors[error.code]) || errorMessage(error);
}

function accountName(account: ClaudeAccount) {
	return account.label || account.email || t("Account {0}", "Akun {0}", account.id.slice(0, 8));
}

function ClaudeLoginDialog({ account, session, onDone }: {
	account: ClaudeAccount;
	session: LoginSession;
	onDone: (message?: LocalizedMessage) => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const [busy, setBusy] = useState<"complete" | "cancel" | null>(null);
	const [error, setError] = useState<LocalizedMessage | null>(null);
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
			onDone(action === "complete" ? message("Claude account connected.", "Akun Claude berhasil terhubung.") : message("Claude sign-in canceled.", "Login Claude dibatalkan."));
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
			<h2 id="claude-login-title">{t("Sign in to Claude Code", "Login Claude Code")}</h2>
			<p className="muted small">{accountName(account)}{t(" · Expires at ", " · Berlaku sampai ")}{fmtTime(session.expiresAt)}</p>
			{!ended && (
				<>
					{session.command ? (
						<>
							<p>{t("Run this command in a terminal on the computer running Solo.", "Jalankan perintah ini di terminal komputer yang menjalankan Solo.")}</p>
							<pre className="claude-terminal-command"><code>{session.command}</code></pre>
						</>
					) : <p>{t("Solo opened a Claude Code terminal on the computer running Solo.", "Solo membuka terminal Claude Code di komputer yang menjalankan Solo.")}</p>}
					<p>{t("Follow the Claude Code sign-in instructions. If the browser shows an authorization code, paste it into the Claude Code terminal.", "Ikuti petunjuk Claude Code untuk masuk. Jika browser memberi kode otorisasi, tempelkan kode itu di terminal Claude Code.")}</p>
				</>
			)}
			{(error || (expired && !busy)) && <p role="alert" className="notice bad">{text(error || loginErrors.claude_login_expired)}</p>}
			<div className="row gap wrap claude-login-actions">
				{!ended && <button className="btn primary" type="button" disabled={Boolean(busy)} onClick={() => void finish("complete")}>
					{busy === "complete" ? t("Verifying…", "Memverifikasi…") : t("Verify sign-in", "Periksa login")}
				</button>}
				<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => void finish("cancel")}>
					{busy === "cancel" ? t("Canceling…", "Membatalkan…") : ended ? t("Close", "Tutup") : t("Cancel sign-in", "Batalkan login")}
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
	const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "bad"; message: LocalizedMessage } | null>(null);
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
				message: healthy ? message("{0} is signed in to Claude Code.", "{0} sudah login di Claude Code.", accountName(result)) : message("{0} needs to sign in to Claude Code.", "{0} perlu login di Claude Code.", accountName(result)),
			});
			await load(true);
		});
	}

	const accounts = data?.accounts ?? [];
	const active = accounts.filter((account) => account.status === "active").length;

	return (
		<div className="stack">
			<section className="card" aria-label={t("Claude account list", "Daftar akun Claude")}>
				<div className="row between wrap section-toolbar">
					<SectionHeading icon="account" title={t("Accounts", "Daftar akun")}>
						{data && t("Accounts: {0} · Active: {1}", "{0} akun · {1} aktif", num(accounts.length), num(active))}
					</SectionHeading>
					<div className="row gap wrap">
						<button className="btn" type="button" disabled={Boolean(busy)} onClick={() => {
							setFeedback(null);
							void load();
						}}>{t("Reload", "Muat ulang")}</button>
						<button className="btn primary" type="button" disabled={Boolean(busy) || !data}
							aria-expanded={showAdd} onClick={() => setShowAdd((current) => !current)}>
							<Icon name="plus" />{t(" Add account", " Tambah akun")}
						</button>
					</div>
				</div>
				{feedback && <p className={`notice ${feedback.tone}`} role={feedback.tone === "bad" ? "alert" : "status"}>{text(feedback.message)}</p>}
				{showAdd && data && (
					<form className="form claude-add" onSubmit={add}>
						<label>
							{t("Account label ", "Label akun ")}<span className="muted small">{t("(optional)", "(opsional)")}</span>
							<input value={label} maxLength={100} autoFocus placeholder={t("e.g. Primary Claude", "Mis. Claude utama")}
								onChange={(event) => setLabel(event.target.value)} disabled={Boolean(busy)} />
						</label>
						<div className="row gap wrap">
							<button className="btn primary" type="submit" disabled={Boolean(busy)}>
								{busy === "add" ? t("Opening sign-in…", "Membuka login…") : t("Save and sign in", "Simpan dan login")}
							</button>
							<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => setShowAdd(false)}>{t("Cancel", "Batal")}</button>
						</div>
					</form>
				)}
				{!data && busy === "load" && <p className="muted" role="status">{t("Loading Claude accounts…", "Memuat akun Claude…")}</p>}
				{data && accounts.length === 0 && (
					<EmptyState icon="account" title={t("No Claude accounts yet", "Belum ada akun Claude")}>{t("Select Add account to sign in to Claude Code.", "Pilih Tambah akun untuk membuka login Claude Code.")}</EmptyState>
				)}
				{accounts.length > 0 && (
					<ul className="claude-accounts">
						{accounts.map((account) => {
							const [status, tone] = ACCOUNT_STATUS[account.status];
							const loginLabel = account.status === "pending" ? t("Start sign-in", "Mulai login") : account.status === "logging_in" ? t("Continue sign-in", "Lanjutkan login") : t("Sign in again", "Login ulang");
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
										<span className={`pill ${tone}`}><span className="dot" />{text(status)}</span>
										{selectedAccountId === account.id && <span className="tag accent">{t("Selected account", "Akun terpilih")}</span>}
									</div>
									<dl className="claude-last-check small">
										<dt>{t("Sign-in last checked", "Login terakhir diperiksa")}</dt>
										<dd>{account.lastCheckedAt ? fmtTime(account.lastCheckedAt) : t("Never checked", "Belum diperiksa")}</dd>
										<dt>{t("Last used for AI", "Terakhir dipakai untuk AI")}</dt>
										<dd>{account.lastUsedAt ? fmtTime(account.lastUsedAt) : t("Never used", "Belum dipakai")}</dd>
									</dl>
									<div className="row gap wrap">
										<button className={`btn small ${account.status === "pending" ? "primary" : ""}`} type="button"
											disabled={Boolean(busy)} onClick={() => start(account)}>
											{busy === `login-${account.id}` ? t("Opening…", "Membuka…") : loginLabel}
										</button>
										<button className="btn small" type="button" disabled={Boolean(busy) || account.status === "logging_in"}
											onClick={() => check(account)}>
											{busy === `check-${account.id}` ? t("Checking…", "Memeriksa…") : t("Check sign-in status", "Cek status login")}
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
