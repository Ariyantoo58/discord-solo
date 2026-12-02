import { api, errorMessage } from "../api";
import { BrandMark, Icon, LanguagePicker } from "../components/Ui";
import { t, text, type LocalizedMessage } from "../i18n";
import type { AccessHelp } from "../types";
import { useEffect, useState } from "react";

export function LoginPage({ onDone }: { onDone: () => void }) {
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [showPassword, setShowPassword] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<LocalizedMessage | null>(null);
	const [ownerConfigured, setOwnerConfigured] = useState(true);
	const [access, setAccess] = useState<AccessHelp | null>(null);

	useEffect(() => {
		api<{ ownerConfigured: boolean; access?: AccessHelp }>("/auth/state", { background: true })
			.then((s) => {
				setOwnerConfigured(s.ownerConfigured);
				if (s.access) setAccess(s.access);
			})
			.catch(() => {});
	}, []);

	// B5: opened at an address the app does not accept (another port, http vs https): say how to open it instead of
	// letting the login fail.
	const wrongAddress = access ? !access.allowedOrigins.includes(location.origin) : false;

	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (busy || wrongAddress || !ownerConfigured) return;
		setBusy(true);
		setError(null);
		try {
			await api("/auth/login", { method: "POST", body: { username, password } });
			setPassword("");
			onDone();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	};

	return (
		<main className="login-screen">
			<div className="login-layout">
				<div className="login-header">
					<div className="brand"><BrandMark /><span>Discord <strong>Solo</strong></span></div>
					<LanguagePicker />
				</div>
				<form className="card login-card" onSubmit={submit} aria-label={t("Sign in", "Masuk")} aria-busy={busy}>
					<h1>{t("Sign in to Solo", "Masuk ke Solo")}</h1>
					<p className="muted">{t("Sign in with your Solo owner account.", "Masuk dengan akun pemilik Solo.")}</p>
					{wrongAddress && access && (
						<p className="notice warn" data-testid="access-warning">
							{t("This address (", "Alamat ini (")}{location.origin}{t(") is unavailable. Open ", ") tidak diterima app. Buka ")}{access.open}{t(" on the host computer, or use an SSH tunnel from another computer:", " di browser Dell, atau dari komputer lain lewat SSH tunnel:")}{" "}
							<code>{access.tunnel}</code>{t(" then open ", " lalu buka ")}{access.tunnelOpen}{t(" (the ports must match).", " (port harus sama).")}
						</p>
					)}
					{!ownerConfigured && <p className="notice warn">{t("No owner account is configured. Run ", "Belum ada akun pemilik. Jalankan ")}<code>node scripts/set-owner.js</code>{t(" on the server.", " di server.")}</p>}
					<label>
						{t("Username", "Nama pengguna")}
						<input name="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required maxLength={64} />
					</label>
					<div className="password-field">
						<label htmlFor="login-password">Password</label>
						<input id="login-password" name="password" type={showPassword ? "text" : "password"} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required maxLength={256} />
						<button className="text-button" type="button" aria-controls="login-password" aria-pressed={showPassword} onClick={() => setShowPassword((shown) => !shown)}>{showPassword ? t("Hide", "Sembunyikan") : t("Show", "Tampilkan")}</button>
					</div>
					{error && (
						<p className="notice bad" role="alert" data-testid="login-error">
							{text(error)}
						</p>
					)}
					<button className="btn primary" type="submit" disabled={busy || wrongAddress || !ownerConfigured}>
						{busy ? t("Signing in…", "Memeriksa…") : <>{t("Sign in ", "Masuk ")}<Icon name="arrow" /></>}
					</button>
				</form>
			</div>
		</main>
	);
}
