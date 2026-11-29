// The one websocket: JSON events in, binary login-screencast frames in, small JSON messages out. Reconnects with
// backoff. Real user input in the page (pointer / key) sends an "activity" ping at most once a minute: an open tab
// alone does not keep the session alive.
type Handler = (data: any) => void;
type FrameHandler = (blob: Blob) => void;

class Socket {
	private ws: WebSocket | null = null;
	private handlers = new Map<string, Set<Handler>>();
	private frameHandler: FrameHandler | null = null;
	private retry = 0;
	private closedByUs = false;
	private lastActivityPing = 0;
	private pending: string[] = [];
	connected = false;
	onAuthLost: (() => void) | null = null;
	onConnection: ((up: boolean) => void) | null = null;

	connect() {
		this.closedByUs = false;
		if (this.ws && this.ws.readyState <= 1) return;
		const proto = location.protocol === "https:" ? "wss:" : "ws:";
		const ws = new WebSocket(`${proto}//${location.host}/ws`);
		ws.binaryType = "blob";
		this.ws = ws;
		ws.onopen = () => {
			this.retry = 0;
			this.connected = true;
			this.onConnection?.(true);
			// Pages refetch what they show: pushes sent while the socket was down (a server restart) are not replayed.
			for (const h of this.handlers.get("__open") || []) h(null);
			for (const msg of this.pending.splice(0)) ws.send(msg);
		};
		ws.onmessage = (ev) => {
			if (typeof ev.data !== "string") {
				this.frameHandler?.(ev.data as Blob);
				return;
			}
			try {
				const msg = JSON.parse(ev.data) as { type: string; data: unknown };
				for (const h of this.handlers.get(msg.type) || []) h(msg.data);
			} catch {
				// ignore malformed
			}
		};
		ws.onclose = (ev) => {
			this.connected = false;
			this.onConnection?.(false);
			this.ws = null;
			if (ev.code === 4401) {
				this.onAuthLost?.();
				return;
			}
			if (this.closedByUs) return;
			const delay = Math.min(15000, 500 * 2 ** this.retry++);
			setTimeout(() => this.connect(), delay);
		};
	}

	close() {
		this.closedByUs = true;
		this.ws?.close();
		this.ws = null;
	}

	on(type: string, handler: Handler) {
		if (!this.handlers.has(type)) this.handlers.set(type, new Set());
		this.handlers.get(type)!.add(handler);
		return () => {
			this.handlers.get(type)?.delete(handler);
		};
	}

	setFrameHandler(fn: FrameHandler | null) {
		this.frameHandler = fn;
	}

	send(type: string, data: unknown = {}) {
		const msg = JSON.stringify({ type, data });
		if (this.ws && this.ws.readyState === 1) this.ws.send(msg);
		else if (type.startsWith("login.")) this.pending.push(msg);
	}

	activity() {
		const now = Date.now();
		if (now - this.lastActivityPing < 60_000) return;
		this.lastActivityPing = now;
		this.send("activity");
	}
}

export const socket = new Socket();

for (const ev of ["pointerdown", "keydown", "wheel"]) {
	window.addEventListener(ev, () => socket.activity(), { passive: true, capture: true });
}
