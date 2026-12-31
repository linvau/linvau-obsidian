import { requestUrl } from "obsidian";

export class ApiError extends Error {
	body: Record<string, unknown> = {};
	constructor(public status: number, message: string, public code?: string, public retryAfter?: number, public attemptsLeft?: number) {
		super(message);
	}
}

/** The device has no valid session: the author has to connect it (again). */
export const AUTH_LOST_CODES = new Set(["not_connected", "session_expired", "device_revoked", "invalid_token"]);
export const isAuthLost = (e: unknown) => e instanceof ApiError && e.status === 401 && AUTH_LOST_CODES.has(e.code ?? "");

export interface CreatedNote { noteId: string; shareId: string; url: string; state: string; }
export interface PendingInfo { version: number; hash: string; at: string }
export interface PublishedVersion { version: number; publishedAt: string; url: string; unchanged?: boolean; renderMs?: number; assets?: number; panel?: number;
	/** API 0.5.0, Review mode: the save is waiting as this pending version (null: nothing pending). */
	pending?: PendingInfo | null; }
export interface VersionInfo { version: number; title: string; bytes: number; createdAt: string; current: boolean; pending: boolean }
export interface VersionList { current: number; pending: number | null; plan: { pro: boolean; maxVersions: number; days: number }; versions: VersionInfo[] }
export type NoteMode = "LIVE" | "REVIEW";
export interface ReviewInfo {
	mode: NoteMode;
	published: { version: number; title: string; markdown: string; publishedAt: string } | null;
	pending: { version: number; title: string; markdown: string; hash: string; at: string } | null;
	previewUrl: string | null;
}
export interface RemoteNote { noteId: string; shareId: string; url: string; state: string; version: number; hash: string | null; path: string; updatedAt: string; protected?: boolean; publishAt?: string | null; unpublishAt?: string | null; mode?: NoteMode; pendingVersion?: number | null; pendingHash?: string | null; audioEnabled?: boolean; theme?: string | null }
export interface Me { ok: boolean; owner: string; legacy: boolean; user: { id: string; email: string } | null; device: { id: string } | null }
export interface LoginResult {
	accessToken: string; accessExpiresAt: string; refreshToken: string; refreshExpiresAt: string;
	user: { id: string; email: string }; device: { id: string; name: string }; claimedNotes: number;
}
export interface RefreshResult { accessToken: string; accessExpiresAt: string; refreshExpiresAt: string }
export interface Billing {
	mode: "test" | "live"; enforced: boolean; freeNoteLimit: number; checkoutAvailable: boolean;
	/** "free", "pro", or "pilot" (the legacy token, never limited). */
	plan: "free" | "pro" | "pilot";
	status: string; interval?: "month" | "year" | null; currentPeriodEnd?: string | null; cancelAtPeriodEnd?: boolean;
	hasPortal?: boolean; limit: number | null; usage: { activeNotes: number }; pausedByPlan?: number;
}
/** API 0.18.0: "ask about this note" (author, Pro). Counters only; the server keeps no text. */
export type AskStatus =
	| { available: false; reason?: string }
	| { available: true; plan: "pro" | "free"; limit: number; used: number; remaining: number; trial: { limit: number; used: number; remaining: number }; maxTokens: number; resetsAt: string };
export type AskGoal = "client" | "team" | "public" | "students";
export interface AskReview {
	summary: string; verdict: "ok" | "review" | "no";
	/** API 0.20.0. An older server leaves these out. */
	readerSummary?: string; verdictReason?: string;
	clarity: { where: string; issue: string; suggestion: string }[];
	sensitive: { where: string; what: string; suggestion?: string }[];
}
export interface AskResult {
	ok: boolean; mode: "review" | "question"; partial: boolean; result?: AskReview; answer?: string;
	usage: { plan: "pro" | "free"; limit: number; remaining: number; trial: { limit: number; used: number; remaining: number } };
}
/** API 0.25.0: predefined reader themes. The catalog comes from the server. */
export interface Palette { bg: string; fg: string; muted: string; border: string; code: string; accent: string }
export interface ThemeInfo { id: string; names: { en: string; es: string; pt: string; de: string }; about: { en: string; es: string; pt: string; de: string }; font: string; light: Palette; dark: Palette }
export interface ThemeCatalog { themes: ThemeInfo[]; pro: boolean }

/** API 0.19.0: "Listen" (text to audio in the reader). Conversions are counted per author account. */
export type AudioStatus =
	| { available: false; reason?: string }
	| { available: true; limit: number; used: number; remaining: number; maxChars: number };
/** API 0.35.0: one wallet for AI and audio. { enabled: false } while the server has credits switched off. */
export interface Credits {
	enabled: boolean; plan: "pro" | "free"; balance: number;
	included: { limit: number; remaining: number; renewsAt: string | null };
	purchased: { remaining: number; expiresAt: string | null };
	canBuy: boolean; packs: { credits: number; usd: number }[];
}
export type VoiceLang = "es" | "en";
/** `lang`, `translated` and `languages` come from API 0.37.0; an older server sends none of them. */
export interface AudioEstimate { state: "none" | "ready" | "stale"; chars: number; credits: number; balance: number; balanceAfter: number; enough: boolean; lang?: VoiceLang; translated?: boolean; languages?: { lang: VoiceLang; state: "none" | "ready" | "stale" }[] }
export interface Device { id: string; name: string; platform: string; createdAt: string; lastSeenAt: string; current: boolean }

const voice = (lang?: VoiceLang) => (lang ? `?lang=${lang}` : "");

/** Supplies a valid access token (renewing it if needed) and can force a renewal. */
export interface TokenSource {
	accessToken(): Promise<string>;
	forceRenew(): Promise<string>;
}

type Raw = { status: number; json: unknown };

export class LinvauApi {
	tokens: TokenSource | null = null;

	constructor(private getBase: () => string) {}

	private base(): string {
		const b = this.getBase().replace(/\/+$/, "");
		if (!b) throw new ApiError(0, "API URL is not configured (Settings → LINVAU).");
		return b;
	}

	private async send(method: string, path: string, opts: { token?: string; body?: unknown; binary?: ArrayBuffer } = {}): Promise<Raw> {
		const headers: Record<string, string> = {};
		if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
		let res;
		try {
			res = await requestUrl({
				url: `${this.base()}${path}`,
				method,
				headers,
				...(opts.binary
					? { contentType: "application/octet-stream", body: opts.binary }
					: { contentType: "application/json", body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
				throw: false,
			});
		} catch (e) {
			throw new ApiError(0, `Network error: ${e instanceof Error ? e.message : String(e)}`);
		}
		let json: unknown = null;
		try { json = res.json; } catch { /* non-JSON body */ }
		return { status: res.status, json };
	}

	private fail(r: Raw): never {
		const j = (r.json ?? {}) as { error?: string; code?: string; retryAfter?: number; attemptsLeft?: number };
		const err = new ApiError(r.status, j.error ?? `HTTP ${r.status}`, j.code, j.retryAfter, j.attemptsLeft);
		err.body = (r.json ?? {}) as Record<string, unknown>;
		throw err;
	}

	/** Authenticated call: gets a token, and renews it once if the server says it expired. */
	private async authed<T>(method: string, path: string, opts: { body?: unknown; binary?: ArrayBuffer } = {}): Promise<T> {
		if (!this.tokens) throw new ApiError(401, "Not connected.", "not_connected");
		let r = await this.send(method, path, { ...opts, token: await this.tokens.accessToken() });
		if (r.status === 401 && (r.json as { code?: string } | null)?.code === "token_expired") {
			r = await this.send(method, path, { ...opts, token: await this.tokens.forceRenew() });
		}
		if (r.status >= 400) this.fail(r);
		return r.json as T;
	}

	private async open<T>(method: string, path: string, body?: unknown): Promise<T> {
		const r = await this.send(method, path, { body });
		if (r.status >= 400) this.fail(r);
		return r.json as T;
	}

	// ── public (no session)
	health() { return this.open<{ ok: boolean; service: string; version: string }>("GET", "/health"); }
	requestCode(email: string, lang: string) { return this.open<{ ok: boolean; resendAfter: number; expiresIn: number }>("POST", "/v1/auth/code", { email, lang }); }
	verifyCode(email: string, code: string, deviceName: string, platform: string) {
		return this.open<LoginResult>("POST", "/v1/auth/verify", { email, code, deviceName, platform });
	}
	refresh(refreshToken: string) { return this.open<RefreshResult>("POST", "/v1/auth/refresh", { refreshToken }); }

	// ── session
	me() { return this.authed<Me>("GET", "/v1/me"); }
	/** Irreversible. The email must be the account's own (typed by the author). API 0.10.0. */
	deleteAccount(email: string) { return this.authed<{ ok: boolean; deleted: { notes: number } }>("POST", "/v1/account/delete", { body: { email } }); }
	logout() { return this.authed<{ ok: boolean }>("POST", "/v1/auth/logout"); }
	devices() { return this.authed<{ devices: Device[] }>("GET", "/v1/devices"); }
	removeDevice(id: string) { return this.authed<{ ok: boolean }>("DELETE", `/v1/devices/${encodeURIComponent(id)}`); }

	// ── plan and payment (API 0.9.0). Payment happens on Creem's page, opened in the browser.
	billing() { return this.authed<Billing>("GET", "/v1/billing"); }
	checkout(interval: "month" | "year", lang: string) { return this.authed<{ url: string; interval: string; discount: boolean }>("POST", "/v1/billing/checkout", { body: { interval, lang } }); }
	portal() { return this.authed<{ url: string }>("POST", "/v1/billing/portal"); }

	// ── ask about this note (API 0.18.0)
	askStatus() { return this.authed<AskStatus>("GET", "/v1/ask/status"); }
	ask(body: { title: string; markdown: string; mode: "review" | "question"; question?: string; lang?: string; goal?: AskGoal }) { return this.authed<AskResult>("POST", "/v1/ask", { body }); }

	// ── reader themes (API 0.25.0, Pro)
	themes() { return this.authed<ThemeCatalog>("GET", "/v1/themes"); }
	setTheme(id: string, theme: string | null) { return this.authed<{ theme: string | null }>("PUT", `/v1/notes/${id}/theme`, { body: { theme } }); }

	// ── listen (API 0.19.0)
	audioStatus() { return this.authed<AudioStatus>("GET", "/v1/audio/status"); }
	setAudio(id: string, enabled: boolean) { return this.authed<{ enabled: boolean }>("PUT", `/v1/notes/${id}/audio`, { body: { enabled } }); }

	// ── credits and manual audio (API 0.35.0)
	credits() { return this.authed<Credits>("GET", "/v1/credits"); }
	buyCredits(pack: number, lang: string) { return this.authed<{ url: string }>("POST", "/v1/credits/checkout", { body: { pack, lang } }); }
	audioEstimate(id: string, lang?: VoiceLang) { return this.authed<AudioEstimate>("GET", `/v1/notes/${id}/audio${voice(lang)}`); }
	audioGenerate(id: string, lang?: VoiceLang) { return this.authed<{ ok: boolean; credits: number; balance: number }>("POST", `/v1/notes/${id}/audio${voice(lang)}`); }
	/** Removes the audio of one language (API 0.37.0). */
	audioRemove(id: string, lang: VoiceLang) { return this.authed<{ enabled: boolean }>("DELETE", `/v1/notes/${id}/audio${voice(lang)}`); }
	/** The MP3 of a note, for the author to listen in the panel. It never spends credits. */
	async audioFile(id: string, lang?: VoiceLang): Promise<ArrayBuffer> {
		if (!this.tokens) throw new ApiError(401, "Not connected.", "not_connected");
		const get = async (token: string) => requestUrl({ url: `${this.base()}/v1/notes/${id}/audio/file${voice(lang)}`, headers: { Authorization: `Bearer ${token}` }, throw: false });
		let res = await get(await this.tokens.accessToken());
		if (res.status === 401) res = await get(await this.tokens.forceRenew());
		if (res.status >= 400) throw new ApiError(res.status, `HTTP ${res.status}`);
		return res.arrayBuffer;
	}

	// ── notes
	createNote(path: string, title: string) { return this.authed<CreatedNote>("POST", "/v1/notes", { body: { path, title } }); }
	getNote(id: string) { return this.authed<RemoteNote>("GET", `/v1/notes/${id}`); }
	/** Every note of the account that is not deleted: the shared registry of all devices. */
	listNotes() { return this.authed<{ notes: RemoteNote[] }>("GET", "/v1/notes"); }
	updatePath(id: string, path: string) { return this.authed<{ ok: boolean }>("PATCH", `/v1/notes/${id}`, { body: { path } }); }
	publishVersion(id: string, p: { title: string; markdown: string; hash: string; assets: string[]; panel: unknown[]; baseVersion?: number; force?: boolean; style?: unknown; lang?: string; strictBreaks?: boolean }) {
		return this.authed<PublishedVersion>("POST", `/v1/notes/${id}/versions`, { body: p });
	}
	/** Which of these attachment hashes the server does not have yet. */
	checkAssets(id: string, hashes: string[]) {
		return this.authed<{ missing: string[] }>("POST", `/v1/notes/${id}/assets/check`, { body: { hashes } });
	}
	async putAsset(id: string, hash: string, ext: string, data: ArrayBuffer): Promise<void> {
		await this.authed<unknown>("PUT", `/v1/notes/${id}/assets/${hash}?ext=${encodeURIComponent(ext)}`, { binary: data });
	}
	suspend(id: string) { return this.authed<{ state: string }>("POST", `/v1/notes/${id}/suspend`); }
	resume(id: string) { return this.authed<{ state: string }>("POST", `/v1/notes/${id}/resume`); }
	regenerate(id: string) { return this.authed<{ shareId: string; url: string }>("POST", `/v1/notes/${id}/regenerate`); }
	remove(id: string) { return this.authed<{ ok: boolean }>("DELETE", `/v1/notes/${id}`); }
	/** API 0.4.0: readers must enter this password. Changing it signs out everyone who opened the note. */
	setPassword(id: string, password: string) { return this.authed<{ protected: boolean }>("PUT", `/v1/notes/${id}/password`, { body: { password } }); }
	/** API 0.30.0. Opening and closing dates of the link; null removes one. */
	setSchedule(id: string, publishAt: string | null, unpublishAt: string | null) {
		return this.authed<{ publishAt: string | null; unpublishAt: string | null }>("PUT", `/v1/notes/${id}/schedule`, { body: { publishAt, unpublishAt } });
	}
	/** API 0.5.0. Leaving Review with pending changes needs pending: "publish" or "discard". */
	setMode(id: string, mode: NoteMode, pending?: "publish" | "discard") {
		return this.authed<{ mode: NoteMode; published?: { version: number; publishedAt: string } }>("PUT", `/v1/notes/${id}/mode`, { body: { mode, ...(pending ? { pending } : {}) } });
	}
	review(id: string) { return this.authed<ReviewInfo>("GET", `/v1/notes/${id}/review`); }
	publishRevision(id: string, hash: string) { return this.authed<{ version: number; publishedAt: string; url: string }>("POST", `/v1/notes/${id}/publish-revision`, { body: { hash } }); }
	/** API 0.23.0: version history (author only). Restoring creates a NEW version, or a pending one in Review mode. */
	versions(id: string) { return this.authed<VersionList>("GET", `/v1/notes/${id}/versions`); }
	versionText(id: string, n: number) { return this.authed<{ version: number; title: string; markdown: string; createdAt: string; current: boolean }>("GET", `/v1/notes/${id}/versions/${n}`); }
	restoreVersion(id: string, n: number) {
		return this.authed<{ version: number; url: string; unchanged?: boolean; restoredFrom: number; pending?: { version: number; hash: string; at: string } | null }>("POST", `/v1/notes/${id}/versions/${n}/restore`);
	}
	discardPending(id: string) { return this.authed<{ ok: boolean }>("DELETE", `/v1/notes/${id}/pending`); }
	/** API 0.12.0 (Pro): custom link name and search indexing. */
	setLink(id: string, body: { slug?: string | null; indexable?: boolean }) { return this.authed<{ slug: string | null; indexable: boolean }>("PUT", `/v1/notes/${id}/link`, { body }); }
	removePassword(id: string) { return this.authed<{ protected: boolean }>("DELETE", `/v1/notes/${id}/password`); }
}
