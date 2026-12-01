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

/** Human (Indonesian) text for an API error code. */
export function errorText(err: unknown): string {
	const code = err instanceof ApiError ? err.code : err instanceof Error ? err.message : String(err);
	// B5: the server explains which address to open (its own words, built from its allowed origins).
	if (code === "origin_not_allowed" && err instanceof ApiError) {
		const message = (err.data as { message?: string } | null)?.message;
		return message ? `Alamat ini tidak diterima. ${message}` : "Alamat ini tidak diterima. Buka http://127.0.0.1:18610 di browser Dell.";
	}
	const map: Record<string, string> = {
		invalid_credentials: "Username atau password salah.",
		too_many_attempts: "Terlalu banyak percobaan. Coba lagi nanti.",
		no_owner: "Belum ada akun pemilik. Jalankan perintah set-owner di server.",
		unauthenticated: "Sesi habis. Silakan masuk lagi.",
		wrong_current_password: "Password lama salah.",
		weak_password: "Password baru terlalu lemah (minimal 12 karakter, jangan berisi username).",
		same_password: "Password baru sama dengan yang lama.",
		export_already_running: "Masih ada export yang berjalan.",
		range_needs_a_date: "Isi minimal satu tanggal untuk rentang.",
		from_after_to: "Tanggal mulai setelah tanggal akhir.",
		login_in_progress: "Login Discord sedang berlangsung.",
		realtime_start_failed: "Gagal memulai pantauan. Coba lagi atau Login ulang.",
		csrf_rejected: "Permintaan ditolak (CSRF).",
		confirm_required: "Export ini besar: konfirmasi dulu.",
		reader_blocked: "Pembacaan data sedang dihentikan karena Discord menolak akses akun. Cek di tab Akun dulu.",
		no_servers_selected: "Pilih minimal satu server, atau pilih Tanpa server.",
		nothing_selected: "Pilih DM atau server dulu.",
		invalid_days: "Jumlah hari tidak valid (1 sampai 3650).",
		shutting_down: "Server sedang berhenti. Coba lagi sebentar.",
		seed_version_mismatch: "Versi di file filter tidak cocok dengan isinya.",
		filter_invalid: "File filter tidak valid.",
		seed_not_json: "File filter bukan JSON.",
		filter_name_required: "Isi nama filter.",
		filter_instruction_required: "Isi instruksi filter (apa yang mau ditangkap).",
		filter_instruction_too_long: "Instruksi filter terlalu panjang (maksimal 2.000 karakter).",
		filter_invalid_input: "Nama atau instruksi filter tidak valid.",
		invalid_settings: "Pengaturan tidak valid.",
		claude_account_required: "Pilih akun Claude yang akan dipakai.",
		claude_account_inactive: "Akun Claude ini perlu login ulang.",
		claude_only: "Pilih akun Claude Code lokal sebagai sumber AI.",
		not_found: "Tidak ditemukan (mungkin sudah dihapus).",
	};
	return map[code] || `Terjadi kesalahan (${code}).`;
}
