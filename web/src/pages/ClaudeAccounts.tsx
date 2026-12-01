import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, errorText } from "../api";
import { EmptyState, Icon, SectionHeading } from "../components/Ui";
import { fmtTime, num } from "../format";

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
	pending: ["Perlu login", "warn"],
	logging_in: ["Sedang login", "warn"],
	active: ["Aktif", "ok"],
	expired: ["Perlu login ulang", "warn"],
};

const loginErrors: Record<string, string> = {
	claude_cli_missing: "Claude Code belum ditemukan di server Solo. Periksa instalasinya atau atur CLAUDE_CLI_PATH.",
	claude_launch_failed: "Terminal Claude Code gagal dibuka. Periksa instalasi Claude Code di server Solo.",
	claude_launch_timeout: "Terminal Claude Code terlalu lama dibuka. Coba lagi.",
	claude_check_failed: "Solo gagal membaca status login dari Claude Code.",
	claude_check_timeout: "Claude Code terlalu lama mengembalikan status login. Coba lagi.",
	claude_account_missing: "Akun Claude ini tidak ditemukan.",
	claude_account_busy: "Sesi login sedang berjalan. Selesaikan atau batalkan sesi itu.",
	claude_login_pending: "Claude Code masih menunggu. Selesaikan otorisasi di browser dan terminal, lalu periksa kembali.",
	claude_login_expired: "Sesi login kedaluwarsa. Tutup dialog dan mulai login lagi.",
	claude_login_failed: "Claude Code keluar sebelum login selesai. Tutup dialog dan mulai login lagi.",
	claude_invalid_account: "ID akun tidak valid.",
	claude_invalid_label: "Label akun maksimal 100 karakter.",
};

function claudeError(error: unknown) {
	return (error instanceof ApiError && loginErrors[error.code]) || errorText(error);
}

function accountName(account: ClaudeAccount) {
	return account.label || account.email || `Akun ${account.id.slice(0, 8)}`;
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
			onDone(action === "complete" ? "Akun Claude berhasil terhubung." : "Login Claude dibatalkan.");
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
			<h2 id="claude-login-title">Login Claude Code</h2>
			<p className="muted small">{accountName(account)} · Berlaku sampai {fmtTime(session.expiresAt)}</p>
			{!ended && (
				<>
					{session.command ? (
						<>
							<p>Jalankan perintah ini di terminal komputer yang menjalankan Solo.</p>
							<pre className="claude-terminal-command"><code>{session.command}</code></pre>
						</>
					) : <p>Solo membuka terminal Claude Code di komputer yang menjalankan Solo.</p>}
					<p>Ikuti petunjuk Claude Code untuk masuk. Jika browser memberi kode otorisasi, tempelkan kode itu di terminal Claude Code.</p>
				</>
			)}
			{(error || (expired && !busy)) && <p role="alert" className="notice bad">{error || loginErrors.claude_login_expired}</p>}
			<div className="row gap wrap claude-login-actions">
				{!ended && <button className="btn primary" type="button" disabled={Boolean(busy)} onClick={() => void finish("complete")}>
					{busy === "complete" ? "Memverifikasi…" : "Periksa login"}
				</button>}
				<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => void finish("cancel")}>
					{busy === "cancel" ? "Membatalkan…" : ended ? "Tutup" : "Batalkan login"}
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
				message: healthy ? `${accountName(result)} sudah login di Claude Code.` : `${accountName(result)} perlu login di Claude Code.`,
			});
			await load(true);
		});
	}

	const accounts = data?.accounts ?? [];
	const active = accounts.filter((account) => account.status === "active").length;

	return (
		<div className="stack">
			<section className="card" aria-label="Daftar akun Claude">
				<div className="row between wrap section-toolbar">
					<SectionHeading icon="account" title="Daftar akun">
						{data && `${num(accounts.length)} akun · ${num(active)} aktif`}
					</SectionHeading>
					<div className="row gap wrap">
						<button className="btn" type="button" disabled={Boolean(busy)} onClick={() => {
							setFeedback(null);
							void load();
						}}>Muat ulang</button>
						<button className="btn primary" type="button" disabled={Boolean(busy) || !data}
							aria-expanded={showAdd} onClick={() => setShowAdd((current) => !current)}>
							<Icon name="plus" /> Tambah akun
						</button>
					</div>
				</div>
				{feedback && <p className={`notice ${feedback.tone}`} role={feedback.tone === "bad" ? "alert" : "status"}>{feedback.message}</p>}
				{showAdd && data && (
					<form className="form claude-add" onSubmit={add}>
						<label>
							Label akun <span className="muted small">(opsional)</span>
							<input value={label} maxLength={100} autoFocus placeholder="Mis. Claude utama"
								onChange={(event) => setLabel(event.target.value)} disabled={Boolean(busy)} />
						</label>
						<div className="row gap wrap">
							<button className="btn primary" type="submit" disabled={Boolean(busy)}>
								{busy === "add" ? "Membuka login…" : "Simpan dan login"}
							</button>
							<button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => setShowAdd(false)}>Batal</button>
						</div>
					</form>
				)}
				{!data && busy === "load" && <p className="muted" role="status">Memuat akun Claude…</p>}
				{data && accounts.length === 0 && (
					<EmptyState icon="account" title="Belum ada akun Claude">Pilih Tambah akun untuk membuka login Claude Code.</EmptyState>
				)}
				{accounts.length > 0 && (
					<ul className="claude-accounts">
						{accounts.map((account) => {
							const [status, tone] = ACCOUNT_STATUS[account.status];
							const loginLabel = account.status === "pending" ? "Mulai login" : account.status === "logging_in" ? "Lanjutkan login" : "Login ulang";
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
										{selectedAccountId === account.id && <span className="tag accent">Akun terpilih</span>}
									</div>
									<dl className="claude-last-check small">
										<dt>Login terakhir diperiksa</dt>
										<dd>{account.lastCheckedAt ? fmtTime(account.lastCheckedAt) : "Belum diperiksa"}</dd>
										<dt>Terakhir dipakai untuk AI</dt>
										<dd>{account.lastUsedAt ? fmtTime(account.lastUsedAt) : "Belum dipakai"}</dd>
									</dl>
									<div className="row gap wrap">
										<button className={`btn small ${account.status === "pending" ? "primary" : ""}`} type="button"
											disabled={Boolean(busy)} onClick={() => start(account)}>
											{busy === `login-${account.id}` ? "Membuka…" : loginLabel}
										</button>
										<button className="btn small" type="button" disabled={Boolean(busy) || account.status === "logging_in"}
											onClick={() => check(account)}>
											{busy === `check-${account.id}` ? "Memeriksa…" : "Cek status login"}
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
