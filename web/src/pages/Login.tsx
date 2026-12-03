import { api, errorMessage } from "../api";
import { BrandMark, Icon } from "../components/Ui";
import type { AccessHelp } from "../types";
import { useEffect, useState } from "react";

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
				</div>
				<form className="card login-card" onSubmit={submit} aria-label={"Sign in"} aria-busy={busy}>
					<h1>Sign in to Solo</h1>
					<p className="muted">Sign in with your Solo owner account.</p>
					{wrongAddress && access && (
						<p className="notice warn" data-testid="access-warning">
							This address ({location.origin}{") is unavailable. Open "}{access.open}{" on the host computer, or use an SSH tunnel from another computer:"}{" "}
							<code>{access.tunnel}</code>{" then open "}{access.tunnelOpen}{" (the ports must match)."}
						</p>
					)}
					{!ownerConfigured && <p className="notice warn">{"No owner account is configured. Run "}<code>node scripts/set-owner.js</code>{" on the server."}</p>}
					<label>
						Username
						<input name="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required maxLength={64} />
					</label>
					<div className="password-field">
						<label htmlFor="login-password">Password</label>
						<input id="login-password" name="password" type={showPassword ? "text" : "password"} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required maxLength={256} />
						<button className="text-button" type="button" aria-controls="login-password" aria-pressed={showPassword} onClick={() => setShowPassword((shown) => !shown)}>{showPassword ? "Hide" : "Show"}</button>
					</div>
					{error && (
						<p className="notice bad" role="alert" data-testid="login-error">
							{error}
						</p>
					)}
					<button className="btn primary" type="submit" disabled={busy || wrongAddress || !ownerConfigured}>
						{busy ? "Signing in…" : <>{"Sign in "}<Icon name="arrow" /></>}
					</button>
				</form>
			</div>
		</main>
	);
}
