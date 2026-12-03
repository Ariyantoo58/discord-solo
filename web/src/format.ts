const dateTime = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

export function fmtTime(v: string | number | null | undefined): string {
	if (v === null || v === undefined || v === "") return "-";
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? "-" : dateTime.format(d);
}

export function ago(v: string | number | null | undefined): string {
	if (v === null || v === undefined || v === "") return "-";
	const ms = Date.now() - new Date(v).getTime();
	if (!Number.isFinite(ms)) return "-";
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s ago`;
	const m = Math.round(s / 60);
	if (m < 60) return `${m} min ago`;
	const h = Math.round(m / 60);
	if (h < 48) return `${h} hr ago`;
	return `${Math.round(h / 24)} days ago`;
}

export function bytes(v: number | string | null | undefined): string {
	const n = Number(v);
	if (!Number.isFinite(n) || n < 0) return "-";
	if (n < 1024) return `${n} B`;
	if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
	if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
	return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export const STATE_LABEL: Record<string, string> = {
	stopped: "Stopped",
	starting: "Connecting…",
	connected: "Connected",
	reconnecting: "Reconnecting…",
	login_required: "Sign-in required",
	logging_in: "Signing in",
	wrong_account: "Different Discord account",
	offline: "Offline, retrying…",
	error: "Failed",
};

export function connectionLabel(snap: { state: string; desired?: string; retry?: { at: number } | null } | null | undefined): string {
	if (!snap) return STATE_LABEL.stopped;
	if (snap.state === "error" && snap.desired === "running" && snap.retry) return "Failed, retrying…";
	return STATE_LABEL[snap.state] || snap.state;
}

export function clock(v: string | number | null | undefined): string {
	if (v === null || v === undefined || v === "") return "-";
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? "-" : d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export const STATE_TONE: Record<string, "ok" | "warn" | "bad" | "idle"> = {
	connected: "ok",
	starting: "warn",
	reconnecting: "warn",
	logging_in: "warn",
	login_required: "bad",
	wrong_account: "bad",
	offline: "warn",
	error: "bad",
	stopped: "idle",
};

export function duration(ms: number | null | undefined, { roundDown = false } = {}): string {
	const n = Number(ms);
	if (!Number.isFinite(n) || n <= 0 || (roundDown && n < 60_000)) return "Less than 1 minute";
	const minutes = (roundDown ? Math.floor : Math.ceil)(n / 60_000);
	if (minutes < 60) return `${minutes} min`;
	const roundHours = roundDown ? Math.floor : Math.round;
	const hours = roundHours(n / 3_600_000);
	if (hours < 48) return `${Math.max(1, hours)} hr`;
	const days = Math.floor(n / 86_400_000);
	const rest = roundHours((n - days * 86_400_000) / 3_600_000);
	return rest ? `${days}d ${rest}h` : `${days}d`;
}

export const num = (v: number | null | undefined) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString("en-US") : "-");
