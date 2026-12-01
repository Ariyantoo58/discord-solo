import { useEffect, useState } from "react";
import { api, errorText } from "../api";
import { BrandMark, Icon } from "../components/Ui";
import type { AccessHelp } from "../types";

export function LoginPage({ onDone }: { onDone: () => void }) {
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [showPassword, setShowPassword] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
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
			setError(errorText(err));
		} finally {
			setBusy(false);
		}
	};

	return (
		<main className="login-screen">
			<div className="login-layout">
				<div className="brand"><BrandMark /><span>Discord <strong>Solo</strong></span></div>
				<form className="card login-card" onSubmit={submit} aria-label="Masuk" aria-busy={busy}>
					<h1>Masuk ke Solo</h1>
					<p className="muted">Masuk dengan akun pemilik Solo.</p>
					{wrongAddress && access && (
						<p className="notice warn" data-testid="access-warning">
							Alamat ini ({location.origin}) tidak diterima app. Buka {access.open} di browser Dell, atau dari komputer lain lewat SSH tunnel:{" "}
							<code>{access.tunnel}</code> lalu buka {access.tunnelOpen} (port harus sama).
						</p>
					)}
					{!ownerConfigured && <p className="notice warn">Belum ada akun pemilik. Jalankan <code>node scripts/set-owner.js</code> di server.</p>}
					<label>
						Username
						<input name="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required maxLength={64} />
					</label>
					<div className="password-field">
						<label htmlFor="login-password">Password</label>
						<input id="login-password" name="password" type={showPassword ? "text" : "password"} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required maxLength={256} />
						<button className="text-button" type="button" aria-controls="login-password" aria-pressed={showPassword} onClick={() => setShowPassword((shown) => !shown)}>{showPassword ? "Sembunyikan" : "Tampilkan"}</button>
					</div>
					{error && (
						<p className="notice bad" role="alert" data-testid="login-error">
							{error}
						</p>
					)}
					<button className="btn primary" type="submit" disabled={busy || wrongAddress || !ownerConfigured}>
						{busy ? "Memeriksa…" : <>Masuk <Icon name="arrow" /></>}
					</button>
				</form>
			</div>
		</main>
	);
}
