import { useEffect, useState } from "react";
import { api, errorText } from "../api";
import type { AccessHelp } from "../types";

export function LoginPage({ onDone }: { onDone: () => void }) {
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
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
		<div className="login-screen">
			<form className="card login-card" onSubmit={submit} aria-label="Masuk">
				<h1>Discord Solo</h1>
				<p className="muted">Masuk sebagai pemilik.</p>
				{wrongAddress && access && (
					<p className="notice warn" data-testid="access-warning">
						Alamat ini ({location.origin}) tidak diterima app. Buka {access.open} di browser Dell, atau dari komputer lain lewat SSH tunnel:{" "}
						<code>{access.tunnel}</code> lalu buka {access.tunnelOpen} (port harus sama).
					</p>
				)}
				{!ownerConfigured && <p className="notice warn">Belum ada akun pemilik. Jalankan <code>node scripts/set-owner.js</code> di server.</p>}
				<label>
					Email / username
					<input name="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required maxLength={64} />
				</label>
				<label>
					Password
					<input name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required maxLength={256} />
				</label>
				{error && (
					<p className="notice bad" role="alert" data-testid="login-error">
						{error}
					</p>
				)}
				<button className="btn primary" type="submit" disabled={busy}>
					{busy ? "Memeriksa..." : "Masuk"}
				</button>
			</form>
		</div>
	);
}
