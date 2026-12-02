import { message, type LocalizedMessage } from "./i18n";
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

/** Localized feedback for an API error code. */
export function errorMessage(err: unknown): LocalizedMessage {
	const code = err instanceof ApiError ? err.code : err instanceof Error ? err.message : String(err);
	// B5: use the server's configured access details in the current UI language.
	if (code === "origin_not_allowed" && err instanceof ApiError) {
		const access = err.data as Partial<AccessHelp> | null;
		const address = access?.open || "http://127.0.0.1:18610";
		if (access?.tunnel && access.tunnelOpen) {
			return message(
				"This address is unavailable. Open {0} on the host computer. From another computer, run {1}, then open {2}. The ports must match.",
				"Alamat ini tidak diterima. Buka {0} di komputer server. Dari komputer lain, jalankan {1}, lalu buka {2}. Port harus sama.",
				address, access.tunnel, access.tunnelOpen,
			);
		}
		return message("This address is unavailable. Open {0} on the host computer.", "Alamat ini tidak diterima. Buka {0} di komputer server.", address);
	}
	const map: Record<string, LocalizedMessage> = {
		invalid_credentials: message("Incorrect username or password.", "Username atau password salah."),
		too_many_attempts: message("Too many attempts. Try again later.", "Terlalu banyak percobaan. Coba lagi nanti."),
		no_owner: message("No owner account is configured. Run the set-owner command on the server.", "Belum ada akun pemilik. Jalankan perintah set-owner di server."),
		unauthenticated: message("Your session expired. Sign in again.", "Sesi habis. Silakan masuk lagi."),
		wrong_current_password: message("The current password is incorrect.", "Password lama salah."),
		weak_password: message("Use at least 12 characters and leave out your username.", "Password baru terlalu lemah (minimal 12 karakter, jangan berisi username)."),
		same_password: message("Choose a password different from the current one.", "Password baru sama dengan yang lama."),
		export_already_running: message("An export is already running.", "Masih ada export yang berjalan."),
		range_needs_a_date: message("Enter a start date, an end date, or both.", "Isi minimal satu tanggal untuk rentang."),
		from_after_to: message("The start date is after the end date.", "Tanggal mulai setelah tanggal akhir."),
		login_in_progress: message("Discord sign-in is already in progress.", "Login Discord sedang berlangsung."),
		realtime_start_failed: message("Monitoring could not start. Try again or sign in to Discord again.", "Gagal memulai pantauan. Coba lagi atau Login ulang."),
		csrf_rejected: message("The request was rejected (CSRF).", "Permintaan ditolak (CSRF)."),
		confirm_required: message("Confirm this large export to continue.", "Export ini besar: konfirmasi dulu."),
		reader_blocked: message("Discord refused access, so reads are paused. Check the Account tab first.", "Pembacaan data sedang dihentikan karena Discord menolak akses akun. Cek di tab Akun dulu."),
		no_servers_selected: message("Choose at least one server or select No servers.", "Pilih minimal satu server, atau pilih Tanpa server."),
		nothing_selected: message("Select DMs or a server.", "Pilih DM atau server dulu."),
		invalid_days: message("Enter a number of days from 1 to 3,650.", "Jumlah hari tidak valid (1 sampai 3650)."),
		shutting_down: message("The server is stopping. Try again shortly.", "Server sedang berhenti. Coba lagi sebentar."),
		seed_version_mismatch: message("The filter file's version does not match its contents.", "Versi di file filter tidak cocok dengan isinya."),
		filter_invalid: message("The filter file is invalid.", "File filter tidak valid."),
		filter_missing: message("No leads filter is configured.", "Belum ada filter lead."),
		seed_not_json: message("The filter file is not JSON.", "File filter bukan JSON."),
		filter_name_required: message("Enter a filter name.", "Isi nama filter."),
		filter_instruction_required: message("Enter instructions that describe what the filter should find.", "Isi instruksi filter (apa yang mau ditangkap)."),
		filter_instruction_too_long: message("Use at most 2,000 characters for filter instructions.", "Instruksi filter terlalu panjang (maksimal 2.000 karakter)."),
		filter_invalid_input: message("The filter name or instructions are invalid.", "Nama atau instruksi filter tidak valid."),
		invalid_settings: message("The settings are invalid.", "Pengaturan tidak valid."),
		claude_account_required: message("Select a Claude account to use.", "Pilih akun Claude yang akan dipakai."),
		claude_account_inactive: message("Sign in to this Claude account again.", "Akun Claude ini perlu login ulang."),
		claude_only: message("Select a local Claude Code account as the AI provider.", "Pilih akun Claude Code lokal sebagai sumber AI."),
		not_found: message("This item could not be found. It may have been deleted.", "Tidak ditemukan (mungkin sudah dihapus)."),
	};
	return map[code] || message("An error occurred ({0}).", "Terjadi kesalahan ({0}).", code);
}
