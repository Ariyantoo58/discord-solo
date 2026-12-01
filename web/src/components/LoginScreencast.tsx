// The live "Login ulang": shows the server-side Chrome login tab (JPEG frames over the websocket) and forwards the
// owner's pointer / wheel / keys / paste into it. Coordinates are normalized (0..1) to the frame. Leaner rewrite of
// discord-app @ e373d018 src/hooks/useScreencastInput.ts (move coalescing, batched flush, paste as text, modifier
// shortcuts without text).
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText } from "../api";
import { socket } from "../ws";
import { EmptyState, SectionHeading } from "./Ui";

type Ev = Record<string, unknown> & { type: string; t: number };

const MOVE_THROTTLE_MS = 30;
const FLUSH_MS = 50;
const MAX_BATCH = 150;

const STATUS_TEXT: Record<string, string> = {
	opening: "Membuka Discord...",
	waiting_user: "Masuk lewat jendela Discord di bawah. Selesaikan captcha atau 2FA jika diminta.",
	verifying: "Login berhasil, memastikan akunnya...",
	success: "Berhasil.",
	connected: "Akun tersambung. Pantauan dimulai.",
	failed: "Login gagal.",
};

const FAIL_TEXT: Record<string, string> = {
	login_timeout: "Waktu login habis (5 menit). Kalau tadi layarnya sudah masuk ke Discord, klik tombol login lagi: sesinya tersimpan.",
	cancelled: "Login dibatalkan.",
	identity_unavailable: "Login selesai tapi akunnya belum bisa dipastikan. Coba lagi.",
	wrong_account: "Ini akun Discord lain. App ini milik satu akun saja; login dengan akun yang sama.",
	login_error: "Terjadi kesalahan saat login.",
};

export function LoginScreencast({ onClose }: { onClose: () => void }) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const touchInput = useRef<HTMLInputElement>(null);
	const touch = useRef<{ id: number; x: number; y: number; scrolling: boolean } | null>(null);
	const [state, setState] = useState("opening");
	const [reason, setReason] = useState<string | null>(null);
	const [hasFrame, setHasFrame] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const queue = useRef<Ev[]>([]);
	const lastMove = useRef(0);
	const flushTimer = useRef<number | null>(null);
	const done = useRef(false);
	// The parent passes a new onClose on every render: keep the latest in a ref so the flow starts exactly once.
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const started = useRef(false);

	useEffect(() => {
		const dialog = dialogRef.current;
		dialog?.showModal();
		return () => dialog?.close();
	}, []);

	// Start the login flow + subscribe to frames / status (once per modal).
	useEffect(() => {
		let drawing = false;
		let pending: Blob | null = null;
		const draw = async () => {
			if (drawing) return;
			drawing = true;
			while (pending) {
				const blob = pending;
				pending = null;
				try {
					const bmp = await createImageBitmap(blob);
					const canvas = canvasRef.current;
					if (canvas) {
						if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
							canvas.width = bmp.width;
							canvas.height = bmp.height;
						}
						canvas.getContext("2d")?.drawImage(bmp, 0, 0);
						setHasFrame(true);
					}
					bmp.close();
				} catch {
					// drop a bad frame
				}
			}
			drawing = false;
		};
		socket.setFrameHandler((blob) => {
			pending = blob;
			void draw();
		});
		socket.send("login.watch");
		const off = socket.on("login.status", (s: { state: string; reason?: string }) => {
			setState(s.state);
			setReason(s.reason || null);
			if (s.state === "connected") {
				done.current = true;
				setTimeout(() => onCloseRef.current(), 1200);
			}
			if (s.state === "failed") done.current = true;
		});
		if (!started.current) {
			started.current = true;
			api<{ loginId: string; state: string }>("/discord/login", { method: "POST" })
				.then((r) => setState(r.state))
				.catch((e) => setError(errorText(e)));
		}
		return () => {
			off();
			socket.setFrameHandler(null);
			socket.send("login.unwatch");
		};
	}, []);

	const flush = useCallback(() => {
		if (flushTimer.current !== null) {
			window.clearTimeout(flushTimer.current);
			flushTimer.current = null;
		}
		while (queue.current.length) {
			const events = queue.current.splice(0, MAX_BATCH);
			socket.send("login.input", { events });
		}
	}, []);

	const push = useCallback(
		(ev: Ev, urgent = false) => {
			queue.current.push(ev);
			if (urgent || queue.current.length >= MAX_BATCH) flush();
			else if (flushTimer.current === null) flushTimer.current = window.setTimeout(flush, FLUSH_MS);
		},
		[flush],
	);

	const pos = (e: { clientX: number; clientY: number }) => {
		const rect = canvasRef.current!.getBoundingClientRect();
		return {
			x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
			y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
		};
	};
	const button = (b: number) => (b === 2 ? "right" : b === 1 ? "middle" : "left");
	const mods = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => {
		const m: string[] = [];
		if (e.altKey) m.push("alt");
		if (e.ctrlKey) m.push("ctrl");
		if (e.metaKey) m.push("meta");
		if (e.shiftKey) m.push("shift");
		return m;
	};

	const active = state === "waiting_user";
	const failed = state === "failed" || Boolean(error);

	const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
		if (!active || (e.pointerType === "touch" && !e.isPrimary)) return;
		e.preventDefault();
		canvasRef.current?.focus();
		canvasRef.current?.setPointerCapture(e.pointerId);
		if (e.pointerType === "touch") {
			touch.current = { id: e.pointerId, x: e.clientX, y: e.clientY, scrolling: false };
			return;
		}
		push({ type: "down", ...pos(e), button: button(e.button), t: performance.now(), modifiers: mods(e) }, true);
	};
	const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
		if (!active) return;
		const now = performance.now();
		if (e.pointerType === "touch") {
			const gesture = touch.current;
			if (!gesture || gesture.id !== e.pointerId) return;
			const dx = gesture.x - e.clientX;
			const dy = gesture.y - e.clientY;
			if (!gesture.scrolling && Math.hypot(dx, dy) < 8) return;
			gesture.x = e.clientX;
			gesture.y = e.clientY;
			gesture.scrolling = true;
			const rect = e.currentTarget.getBoundingClientRect();
			push({ type: "wheel", ...pos(e), deltaX: dx * e.currentTarget.width / rect.width, deltaY: dy * e.currentTarget.height / rect.height, t: now });
			return;
		}
		if (now - lastMove.current < MOVE_THROTTLE_MS) return;
		lastMove.current = now;
		push({ type: "move", ...pos(e), t: now });
	};
	const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
		if (!active) return;
		if (e.pointerType === "touch") {
			const gesture = touch.current;
			if (!gesture || gesture.id !== e.pointerId) return;
			touch.current = null;
			if (gesture.scrolling) return;
			const point = { ...pos(e), button: "left", t: performance.now() };
			push({ type: "down", ...point });
			push({ type: "up", ...point }, true);
			return;
		}
		push({ type: "up", ...pos(e), button: button(e.button), t: performance.now(), modifiers: mods(e) }, true);
	};
	const onWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
		if (!active) return;
		push({ type: "wheel", ...pos(e), deltaX: e.deltaX, deltaY: e.deltaY, t: performance.now() });
	};
	const onKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
		if (!active) return;
		const isPaste = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v";
		if (isPaste) return; // handled by onPaste as text
		e.preventDefault();
		push({ type: "key", key: e.key, code: e.code, modifiers: mods(e), t: performance.now() }, true);
	};
	const onKeyUp = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
		if (!active) return;
		e.preventDefault();
		push({ type: "keyup", key: e.key, code: e.code, modifiers: mods(e), t: performance.now() }, true);
	};
	const onPaste = (e: React.ClipboardEvent<HTMLCanvasElement>) => {
		if (!active) return;
		e.preventDefault();
		const text = e.clipboardData.getData("text/plain").slice(0, 1000);
		if (text) push({ type: "text", text, t: performance.now() }, true);
	};

	const sendTouchText = (e: React.FormEvent) => {
		e.preventDefault();
		const input = touchInput.current;
		if (!active || !input?.value) return;
		const text = input.value.slice(0, 1000);
		input.value = "";
		push({ type: "text", text, t: performance.now() }, true);
	};
	const eraseRemoteCharacter = () => {
		const backspace = { key: "Backspace", code: "Backspace", t: performance.now() };
		push({ type: "key", ...backspace });
		push({ type: "keyup", ...backspace }, true);
	};

	const cancel = async () => {
		if (!done.current) await api("/discord/login/cancel", { method: "POST" }).catch(() => {});
		onCloseRef.current();
	};

	return (
		<dialog className="modal modal-wide" aria-label="Login Discord" ref={dialogRef} onCancel={(event) => {
			event.preventDefault();
			void cancel();
		}}>
			<div className="modal-head">
				<SectionHeading icon="lock" title="Masuk ke Discord" />
				<button type="button" className="btn ghost" onClick={cancel}>{done.current || failed ? "Tutup" : "Batal"}</button>
			</div>
			<p className={`login-status ${failed ? "bad" : state === "connected" ? "ok" : ""}`} role="status" data-testid="login-status" data-state={state}>
				{error || STATUS_TEXT[state] || state}
				{state === "failed" && reason ? ` ${FAIL_TEXT[reason] || reason}` : ""}
			</p>
			<div className={`screencast-wrap ${!hasFrame ? "waiting" : ""}`}>
				<canvas
					ref={canvasRef}
					className={`screencast ${active ? "active" : ""}`}
					data-testid="login-canvas"
					tabIndex={active ? 0 : -1}
					aria-label="Jendela login Discord"
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerUp}
					onPointerCancel={(e) => { if (touch.current?.id === e.pointerId) touch.current = null; }}
					onWheel={onWheel}
					onKeyDown={onKeyDown}
					onKeyUp={onKeyUp}
					onPaste={onPaste}
					onContextMenu={(e) => e.preventDefault()}
				/>
				{!hasFrame && (
					<div className="screencast-wait">
						<EmptyState icon={failed ? "alert" : "live"} title={failed ? "Jendela Discord tidak tersedia" : "Menunggu jendela Discord…"}>
							{failed && "Tutup jendela ini dan buka lagi login Discord untuk mencoba ulang."}
						</EmptyState>
					</div>
				)}
			</div>
			{active && hasFrame && (
				<>
					<p className="hint screencast-keyboard-hint">Klik jendela Discord untuk mulai mengetik. Gunakan Ctrl+V atau ⌘V untuk menempel teks.</p>
					<form className="form screencast-touch-controls" onSubmit={sendTouchText} aria-label="Input sentuh Discord">
						<p className="hint">Ketuk kolom di jendela Discord, lalu ketik dan kirim teks di sini.</p>
						<label>
							Teks untuk Discord
							<input ref={touchInput} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={1000} />
						</label>
						<div className="row gap wrap">
							<button className="btn primary" type="submit">Kirim teks</button>
							<button className="btn" type="button" onClick={eraseRemoteCharacter}>Hapus karakter</button>
						</div>
					</form>
				</>
			)}
		</dialog>
	);
}
