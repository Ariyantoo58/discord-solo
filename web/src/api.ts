import type { AccessHelp } from "./types";
// Fetch wrapper: same-origin cookie session, the X-Solo CSRF header on every request, JSON in/out.
export class ApiError extends Error {
	status: number;
	code: string;
	data: unknown;
	constructor(status: number, code: string, data: unknown) {
		super(code);
		this.status = status;
		this.code = code;
		this.data = data;
	}
}

type Listener = () => void;
const unauthListeners = new Set<Listener>();
export function onUnauthorized(fn: Listener) {
	unauthListeners.add(fn);
	return () => unauthListeners.delete(fn);
}

/** `background: true` = a refresh the owner did not ask for (timer / push): it does not extend the idle timeout. */
export async function api<T = unknown>(
	path: string,
	opts: { method?: string; body?: unknown; background?: boolean } = {},
): Promise<T> {
	const res = await fetch(`/api${path}`, {
		method: opts.method || "GET",
		credentials: "same-origin",
		headers: {
			"X-Solo": "1",
			...(opts.background ? { "X-Solo-Bg": "1" } : {}),
			...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
		},
		body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
	});
	const text = await res.text();
	let data: unknown = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = null;
	}
	if (!res.ok) {
		const code = (data as { error?: string } | null)?.error || `http_${res.status}`;
		if (res.status === 401 && path !== "/auth/login") for (const fn of unauthListeners) fn();
		throw new ApiError(res.status, code, data);
	}
	return data as T;
}

/** User-facing feedback for an API error code. */
export function errorMessage(err: unknown): string {
	const code = err instanceof ApiError ? err.code : err instanceof Error ? err.message : String(err);
	// B5: include the server's configured access details.
	if (code === "origin_not_allowed" && err instanceof ApiError) {
		const access = err.data as Partial<AccessHelp> | null;
		const address = access?.open || "http://127.0.0.1:18610";
		if (access?.tunnel && access.tunnelOpen) {
			return `This address is unavailable. Open ${address} on the host computer. From another computer, run ${access.tunnel}, then open ${access.tunnelOpen}. The ports must match.`;
		}
		return `This address is unavailable. Open ${address} on the host computer.`;
	}
	const map: Record<string, string> = {
		invalid_credentials: "Incorrect username or password.",
		too_many_attempts: "Too many attempts. Try again later.",
		no_owner: "No owner account is configured. Run the set-owner command on the server.",
		unauthenticated: "Your session expired. Sign in again.",
		wrong_current_password: "The current password is incorrect.",
		weak_password: "Use at least 12 characters and leave out your username.",
		same_password: "Choose a password different from the current one.",
		export_already_running: "An export is already running.",
		range_needs_a_date: "Enter a start date, an end date, or both.",
		from_after_to: "The start date is after the end date.",
		login_in_progress: "Discord sign-in is already in progress.",
		realtime_start_failed: "Monitoring could not start. Try again or sign in to Discord again.",
		csrf_rejected: "The request was rejected (CSRF).",
		confirm_required: "Confirm this large export to continue.",
		reader_blocked: "Discord refused access, so reads are paused. Check the Account tab first.",
		no_servers_selected: "Choose at least one server or select No servers.",
		nothing_selected: "Select DMs or a server.",
		invalid_days: "Enter a number of days from 1 to 3,650.",
		shutting_down: "The server is stopping. Try again shortly.",
		seed_version_mismatch: "The filter file's version does not match its contents.",
		filter_invalid: "The filter file is invalid.",
		filter_missing: "No leads filter is configured.",
		seed_not_json: "The filter file is not JSON.",
		filter_name_required: "Enter a filter name.",
		filter_instruction_required: "Enter instructions that describe what the filter should find.",
		filter_instruction_too_long: "Use at most 2,000 characters for filter instructions.",
		filter_invalid_input: "The filter name or instructions are invalid.",
		invalid_settings: "The settings are invalid.",
		claude_account_required: "Select a Claude account to use.",
		claude_account_inactive: "Sign in to this Claude account again.",
		claude_only: "Select a local Claude Code account as the AI provider.",
		not_found: "This item could not be found. It may have been deleted.",
	};
	return map[code] || `An error occurred (${code}).`;
}
