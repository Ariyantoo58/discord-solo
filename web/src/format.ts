import { locale, message, t, text, type LocalizedMessage } from "./i18n";
const dateTimeOptions = { dateStyle: "medium", timeStyle: "short" } as const;
const dateTimes = {
	"en-US": new Intl.DateTimeFormat("en-US", dateTimeOptions),
	"id-ID": new Intl.DateTimeFormat("id-ID", dateTimeOptions),
};

export function fmtTime(v: string | number | null | undefined): string {
	if (v === null || v === undefined || v === "") return "-";
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? "-" : dateTimes[locale()].format(d);
}

export function ago(v: string | number | null | undefined): string {
	if (v === null || v === undefined || v === "") return "-";
	const ms = Date.now() - new Date(v).getTime();
	if (!Number.isFinite(ms)) return "-";
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return t("{0}s ago", "{0} dtk lalu", s);
	const m = Math.round(s / 60);
	if (m < 60) return t("{0} min ago", "{0} mnt lalu", m);
	const h = Math.round(m / 60);
	if (h < 48) return t("{0} hr ago", "{0} jam lalu", h);
	return t("{0} days ago", "{0} hari lalu", Math.round(h / 24));
}

export function bytes(v: number | string | null | undefined): string {
	const n = Number(v);
	if (!Number.isFinite(n) || n < 0) return "-";
	if (n < 1024) return `${n} B`;
	if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
	if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
	return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export const STATE_LABEL: Record<string, LocalizedMessage> = {
	stopped: message("Stopped", "Berhenti"),
	starting: message("Connecting…", "Menyambung..."),
	connected: message("Connected", "Tersambung"),
	reconnecting: message("Reconnecting…", "Menyambung ulang..."),
	login_required: message("Sign-in required", "Perlu login ulang"),
	logging_in: message("Signing in", "Sedang login"),
	wrong_account: message("Different Discord account", "Akun Discord berbeda"),
	offline: message("Offline, retrying…", "Terputus, mencoba lagi..."),
	error: message("Failed", "Gagal"),
};

/** The pill text: "Gagal" while a restart is scheduled reads as "Gagal, mencoba lagi..." (B3). */
export function connectionLabel(snap: { state: string; desired?: string; retry?: { at: number } | null } | null | undefined): string {
	if (!snap) return text(STATE_LABEL.stopped);
	if (snap.state === "error" && snap.desired === "running" && snap.retry) return t("Failed, retrying…", "Gagal, mencoba lagi...");
	return text(STATE_LABEL[snap.state]) || snap.state;
}

export function clock(v: string | number | null | undefined): string {
	if (v === null || v === undefined || v === "") return "-";
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? "-" : d.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", second: "2-digit" });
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

/** A short duration in the active language. */
export function duration(ms: number | null | undefined, { roundDown = false } = {}): string {
	const n = Number(ms);
	if (!Number.isFinite(n) || n <= 0 || (roundDown && n < 60_000)) return t("Less than 1 minute", "kurang dari 1 menit");
	const minutes = (roundDown ? Math.floor : Math.ceil)(n / 60_000);
	if (minutes < 60) return t("{0} min", "{0} menit", minutes);
	const roundHours = roundDown ? Math.floor : Math.round;
	const hours = roundHours(n / 3_600_000);
	if (hours < 48) return t("{0} hr", "{0} jam", Math.max(1, hours));
	const days = Math.floor(n / 86_400_000);
	const rest = roundHours((n - days * 86_400_000) / 3_600_000);
	return rest ? t("{0}d {1}h", "{0} hari {1} jam", days, rest) : t("{0}d", "{0} hari", days);
}

export const num = (v: number | null | undefined) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString(locale()) : "-");
