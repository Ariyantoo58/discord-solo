export type ConnectionState =
	| "stopped"
	| "starting"
	| "connected"
	| "reconnecting"
	| "login_required"
	| "logging_in"
	| "wrong_account"
	| "offline"
	| "error";

export interface ReaderBlock {
	code: string;
	kind: string | null;
	status: number | null;
	discordCode: number | null;
	path: string | null;
	at: string;
}

export interface Snapshot {
	state: ConnectionState;
	desired: string;
	wrongAccount: { expected: string; actual: string } | null;
	lastError: string | null;
	retry: { at: number; attempt: number; reason: string } | null;
	login: { loginId: string; state: string; startedAt: number } | null;
	gateway: {
		phase: string;
		healthy: boolean;
		connections: number;
		disconnects: number;
		reloads: number;
		recreates: number;
		readies: number;
		resumes: number;
		startedAt: number | null;
		lastConnectedAt: number | null;
		lastClosedAt: number | null;
		lastFrameAt: number | null;
		lastReadyAt: number | null;
		lastResumedAt: number | null;
		lastDispatchAt: number | null;
		hasToken: boolean;
		hasClientHeaders: boolean;
		subscribedGuilds: string[];
		heartbeatIntervalMs: number | null;
		failedReason: string | null;
		offlineSince: number | null;
		offlineProbes: number;
		nextProbeAt: number | null;
		lastOfflineError: string | null;
		outages: number;
	} | null;
	reader: { requests: number; rateLimited: number; errors: number; lastAt: number | null };
	browser: { launched: boolean; launchedAt: number | null };
}

export interface Status {
	app: { name: string; version: string; testMode: boolean };
	account: {
		discordUserId: string | null;
		username: string | null;
		globalName: string | null;
		firstConnectedAt: string | null;
		lastLoginAt: string | null;
		lastReadyAt: string | null;
	};
	connection: Snapshot;
	lastEventAt: string | null;
	counts: { guilds: number; guilds_lost: number; dms: number; dm_requests?: number; channels: number; friends: number; watched: number; messages: number };
	lostGuilds: { id: string; name: string | null; lost_at: string | null; lost_reason: string | null }[];
	backfill: { runs: number; read: number; stored: number; lastAt: string | null; lastError: string | null };
	ai: AiInfo;
	leadFilter: { version?: string; model?: string; effort?: string | null; error?: string };
	leadsProblem: { code: string; at: string } | null;
	leads: LeadsStatus | null;
	readerBlock: ReaderBlock | null;
	readBudget?: ReadBudget;
	exportDefaults: { days: number };
	truckEnabled: boolean;
	storage?: StorageInfo | null;
	monitor?: MonitorInfo;
}

export interface ReadBudget {
	hour: number;
	day: number;
	perHour: number;
	perDay: number;
	exportPerHour?: number;
	exportPerDay?: number;
	resumeAt: number | null;
	monitor?: { hour: number; day: number; perHour: number; perDay: number; resumeAt: number | null };
}

export interface StorageInfo {
	state: "ok" | "pause" | "stop";
	reason: "disk_low" | "db_cap" | null;
	skipped: number;
	limits: { pauseFreeBytes: number; stopFreeBytes: number; maxDbBytes: number };
	storeAll: boolean;
	freeBytes?: number | null;
	totalBytes?: number | null;
	dbBytes?: number;
	messageBytes?: number;
	messages?: number;
	mediaBytes?: number;
	mediaFiles?: number;
	exportBytes?: number;
	at?: string;
}

export interface BigServersInfo {
	enabled: boolean;
	bigServers: number;
	targets: number;
	subscribed: number;
	waiting: { id: string; name: string | null; attempts: number; last: string | null }[];
	opensLastHour: number;
	maxOpensPerHour: number;
	threshold: number;
}

export interface MonitorInfo {
	storeAll: boolean;
	bigServers: BigServersInfo | null;
	catchup: {
		pending: number;
		in_progress: number;
		done_24h: number;
		fetched_24h: number;
		reads: number;
		stored: number;
		lastAt: string | null;
		lastError: string | null;
		pausedUntil: number | null;
		waitingFor: string | null;
		running: boolean;
	} | null;
	threads: { resolved: number; failed: number; pending: number; lastAt: string | null } | null;
	notStored: number;
	editsStored: number;
}

export interface LeadsStatus {
	quota: {
		hour: { used: number; cap: number };
		day: { used: number; cap: number };
		capped: boolean;
		cappedBy: "hour" | "day" | null;
		resumesAt: string | null;
	} | null;
	breaker: { until: string; failures: number; code: string; at: string } | null;
	queued: number;
	failed: number;
	lastProblem: { code: string; at: string } | null;
}

export interface ExportEstimate {
	messageLimit?: number;
	serverChannelLimit?: number;
	dms: number;
	channels: number;
	noAccess: number;
	threadParents: number;
	servers: number;
	minCalls: number;
	minMinutes: number;
	fullHistory: boolean;
	messages?: { known: number; likely: number };
	unknownChannels?: number;
	calls?: { min: number; likely: number; threadListings: number; mediaRefresh: number };
	media?: { known: number; likely: number; cached?: number; pending?: number; skipped?: number;
		knownDownloadBytes?: number; unknownDownloadSizes?: number; lowerBound?: boolean };
	duration?: { minMs: number; likelyMs: number; basis?: "estimated" | "minimum"; mediaMs?: number; buildMs?: number };
	caps?: { perHour: number; perDay: number; paceMs: number };
	observationHours?: number;
}

export interface AccessHelp {
	allowedOrigins: string[];
	open: string;
	tunnel: string;
	tunnelOpen: string;
}

export interface AiInfo {
	mode: "office" | "own";
	office: { configured: boolean; host: string | null; reachable?: boolean };
	own: { configured: boolean; baseUrl?: string | null; model?: string | null; keyLast4?: string | null };
	secretKeyConfigured: boolean;
}

export interface FeedItem {
	id: string;
	channelId: string;
	guildId: string | null;
	channelName: string | null;
	parentName: string | null;
	guildName: string | null;
	kind: string;
	authorId: string | null;
	authorName: string;
	authorBot: boolean;
	content: string;
	attachments: { name: string; size: number | null }[];
	embeds: number;
	forwarded: boolean;
	createdAt: string | null;
	self: boolean;
	source?: string;
	deleted?: boolean;
	editedAt?: string | null;
	watched?: boolean;
	parentId?: string | null;
	dmName?: string | null;
	messageRequest?: boolean;
	spam?: boolean;
	notStored?: boolean;
}

export interface ExportJob {
	id: string;
	status: "queued" | "running" | "done" | "failed" | "cancelled";
	phase: string | null;
	canRetryMedia?: boolean;
	options: {
		scope?: "latest" | "recent" | "range" | "all";
		days?: number;
		servers?: "none" | "selected" | "all";
		from?: string | null;
		to?: string | null;
		historyUntil?: string;
		includeMedia?: boolean;
		includeDms?: boolean;
		includeRequests?: boolean;
		preset?: string;
		guildIds?: string[] | null;
		estimate?: ExportEstimate;
	};
	progress: {
		phase?: string;
		channelsTotal?: number;
		channelsDone?: number;
		limitedChannels?: number;
		partialChannels?: number;
		threadParents?: number;
		threadParentsDone?: number;
		threadDiscovery?: { done: number; noAccess: number; failed: number };
		messages?: number;
		current?: { channelId: string; name?: string; fetched?: number; step?: string; pages?: number };
		media?: { done: number; pending?: number; failed: number; tooLarge: number; blocked: number };
		mediaRetry?: boolean;
		mediaRetryResult?: "updated" | "unchanged";
		build?: { chunksDone: number; chunksTotal: number };
		error?: string | null;
		flag?: { kind: string | null; status: number | null; discordCode: number | null };
		pausedFor?: string | null;
		incompleteChannels?: number;
		incompleteNames?: string[];
		retryAt?: string | null;
		counts?: Record<string, number>;
		reader?: { requests: number; rateLimited: number };
	};
	error: string | null;
	zip_name: string | null;
	zip_bytes: string | number | null;
	zip_sha256: string | null;
	created_at: string;
	started_at: string | null;
	finished_at: string | null;
}

export interface Lead {
	id: string;
	message_id: string;
	channel_id: string;
	guild_id: string | null;
	source: string;
	posted_at: string | null;
	url: string | null;
	server_name: string | null;
	channel_name: string | null;
	thread_title: string | null;
	author_is_bot: boolean | null;
	body: string;
	state: "queued" | "judging" | "judged" | "failed";
	verdict: "approved" | "rejected" | null;
	tier: number | null;
	reason: string | null;
	rev_share: boolean | null;
	non_dev: boolean | null;
	low_confidence: boolean | null;
	rate: string | null;
	engine: string | null;
	work_summary: string | null;
	nsfw: boolean | null;
	filter_version: string | null;
	model: string | null;
	author_name?: string | null;
	reused_from: string | null;
	error_code: string | null;
	error_detail: string | null;
	attempts: number;
	status: "new" | "contacted" | "ignored";
	judged_at: string | null;
	created_at: string;
}

export interface Structure {
	guilds: {
		id: string;
		name: string | null;
		member_count: number | null;
		large: boolean | null;
		present: boolean;
		lost_at: string | null;
		needsSubscription?: boolean;
		subscribed?: boolean;
	}[];
	channels: { id: string; guild_id: string; parent_id: string | null; type: number; name: string | null; position: number | null }[];
	dms: {
		id: string;
		type: number;
		name: string | null;
		recipient_names: string | null;
		last_message_id: string | null;
		message_request?: boolean;
		spam?: boolean;
	}[];
	watch: { channelId: string; guildId: string | null; leads: boolean; leadsSince?: string | null; filters?: string[] }[];
	filters?: AiFilter[];
	largeThreshold: number;
}

export interface AiFilter {
	id: string;
	name: string;
	instruction: string;
	enabled: boolean;
	created_at: string;
	updated_at: string;
	channels?: number;
	new_hits?: number;
}

export interface FilterHit {
	id: string;
	filter_id: string;
	filter_name: string;
	message_id: string;
	channel_id: string;
	guild_id: string | null;
	author_id: string | null;
	author_name: string | null;
	source: string;
	posted_at: string | null;
	url: string | null;
	server_name: string | null;
	channel_name: string | null;
	thread_title: string | null;
	body: string;
	state: "queued" | "judging" | "judged" | "failed";
	matched: boolean | null;
	reason: string | null;
	model: string | null;
	reused_from: string | null;
	error_code: string | null;
	error_detail: string | null;
	attempts: number;
	status: "new" | "handled" | "ignored";
	judged_at: string | null;
	created_at: string;
}
