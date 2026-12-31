import { DeleteAccountModal } from "./deleteModal";
import { Menu, Notice, Platform, Plugin, TAbstractFile, TFile, WorkspaceLeaf, getLanguage } from "obsidian";
import { ApiError, LinvauApi, isAuthLost, type AskStatus, type AudioStatus, type Billing, type RemoteNote } from "./api";
import { CreditsController } from "./credits";
import { ChoiceModal } from "./choiceModal";
import { Logger } from "./logger";
import { LinvauLogView, LOG_VIEW_TYPE } from "./logView";
import { ConfirmModal, LinvauSettingTab } from "./settings";
import { SyncEngine } from "./sync";
import {
	DEFAULT_API_BASE, DEFAULT_SETTINGS, LEGACY_API_BASES, LatencySample, MAX_NOTE_BYTES, MAX_LATENCY_SAMPLES, NoteRecord, PluginData,
} from "./types";
import { ago, errMsg, fmtMs, percentile } from "./util";
import { ContentBuilder, assetsOverLimit, formatsHint, leftOutFiles, type BuildOptions, type Payload } from "./content";
import { EmbedsModal } from "./embedsModal";
import { AskModal } from "./ask";
import { LEGACY_TOKEN_KEY, Session } from "./session";
import { ConnectModal, connectedNotice } from "./connectModal";
import { PasswordModal } from "./passwordModal";
import { ReviewModal } from "./reviewModal";
import { HistoryModal } from "./historyModal";
import { ThemeModal } from "./themeModal";
import { QrModal } from "./qrModal";
import { ScheduleModal } from "./scheduleModal";
import { UpgradeModal, openExternal } from "./plan";

/** How long a removed file may stay away before its link is paused (sync tools replace files as delete + create). */
const DELETE_GRACE_MS = 5 * 60_000;
/** How long to wait for the vault sync to bring a newer version from another device before asking the author. */
const CONFLICT_WAIT_MS = 10 * 60_000;
const CONFLICT_RECHECK_MS = 60_000;
const REGISTRY_INTERVAL_MS = 5 * 60_000;
/** After a file disappears, ask the account soon: a rename on another device is then recognised in seconds. */
const DELETE_REGISTRY_CHECK_MS = 30_000;
const CREATE_REGISTRY_CHECK_MS = 3_000;
/** "Waiting for the vault sync" is logged once, then at most every 5 minutes. */
const WAIT_LOG_EVERY_MS = 5 * 60_000;

export default class LinvauPlugin extends Plugin {
	data!: PluginData;
	logger = new Logger();
	api!: LinvauApi;
	session!: Session;
	/** Last known plan of the account (API 0.9.0). Null until asked, or when disconnected. */
	plan: Billing | null = null;
	/** Whether "Review before publishing" is switched on for this account (API 0.18.0). Null until asked, or when disconnected. */
	askStatus: AskStatus | null = null;
	/** Whether "Listen" (text to audio) is available, and how many conversions the account has left (API 0.19.0). Null until asked, or when disconnected. */
	audioStatus: AudioStatus | null = null;
	/** Credit wallet and manual audio (API 0.35.0). */
	readonly credits = new CreditsController(this);
	private lastPlanNotice = 0;
	private proWatchUntil = 0;
	private proWatchTimer: number | null = null;
	private connecting: Promise<boolean> | null = null;
	private authLostNotified = false;
	private lastNotConnectedHint = 0;
	/** Files that disappeared: the link is paused only if they do not come back within the grace period. */
	private pendingDeletes = new Map<string, number>();
	private registryRun: Promise<void> | null = null;
	/** Last answer of the account's note list (all devices and vaults). Null until the first successful read. */
	accountNotes: RemoteNote[] | null = null;
	private settingTab: LinvauSettingTab | null = null;
	accountCheckedAt: number | null = null;
	private lastRegistrySummary = "";
	private lastConflictNotice = new Map<string, number>();
	private lastWaitLog = new Map<string, number>();
	private registrySoon: number | null = null;
	/** Pause/resume requests per note run one after the other, so a late pause never wins over a resume. */
	private linkOps = new Map<string, Promise<unknown>>();
	private logSaveTimer: number | null = null;
	sync!: SyncEngine;
	builder!: ContentBuilder;
	/** note path → files its published content depends on (attachments, approved embedded notes). */
	private deps = new Map<string, Set<string>>();
	private lastSkipped = new Map<string, string>();
	private statusEl: HTMLElement | null = null;
	private uiQueued = false;

	async onload() {
		await this.loadState();
		this.logger.entries = [...(this.data.log ?? [])];
		this.logger.verbose = this.data.settings.verbose;
		// 0.1.9: the log is saved a few seconds after each entry, so diagnostics survive closing the app.
		this.register(this.logger.onChange(() => {
			if (this.logSaveTimer !== null) return;
			this.logSaveTimer = window.setTimeout(() => { this.logSaveTimer = null; void this.saveState(); }, 3000);
		}));
		this.api = new LinvauApi(() => this.apiBase());
		this.session = new Session(this.app, this.api, (level, msg) => this.logger[level](msg));
		this.api.tokens = this.session;
		// 0.22.0: everything remembered about an account (plan, credits, features) is dropped when the account or the server changes.
		let account = this.session.email;
		this.register(this.session.onChange(() => {
			if (this.session.email !== account) {
				account = this.session.email;
				this.plan = null;
				this.askStatus = null;
				this.audioStatus = null;
				this.accountNotes = null;
				this.credits.reset();
				if (account) { void this.refreshAsk(); void this.refreshAudio(); }
			}
			this.refreshUi();
			if (this.session.connected && !this.plan) void this.refreshPlan();
		}));
		// 0.1.5: the fixed early-access token is replaced by an account; remove it from this device.
		if (this.app.loadLocalStorage(LEGACY_TOKEN_KEY)) {
			this.app.saveLocalStorage(LEGACY_TOKEN_KEY, null);
			this.logger.info("legacy token removed from this device; connect with your email to publish");
		}
		this.sync = new SyncEngine(this);
		this.builder = new ContentBuilder(this.app);
		this.checkLinks(); // starting point for the addresses of linked notes

		this.settingTab = new LinvauSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);
		this.registerView(LOG_VIEW_TYPE, (leaf: WorkspaceLeaf) => new LinvauLogView(leaf, this));
		this.addRibbonIcon("radio", "LINVAU panel", () => void this.openLogView());

		if (!Platform.isMobile) {
			this.statusEl = this.addStatusBarItem();
			this.statusEl.addClass("mod-clickable", "linvau-status");
			this.registerDomEvent(this.statusEl, "click", () => void this.openLogView());
		}

		this.registerCommands();

		this.registerEvent(this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
			if (file instanceof TFile && file.extension === "md") this.addMenuItems(menu, file);
		}));
		this.registerEvent(this.app.workspace.on("editor-menu", (menu: Menu, _editor, info) => {
			if (info.file instanceof TFile && info.file.extension === "md") this.addMenuItems(menu, info.file);
		}));

		this.registerEvent(this.app.workspace.on("file-open", (f) => {
			this.refreshUi();
			this.hintIfNotConnected(f);
		}));
		this.registerInterval(window.setInterval(() => this.refreshUi(), 30_000));
		this.registerDomEvent(window, "online", () => {
			this.logger.info("back online");
			this.sync.flushAllPending("online");
		});
		this.registerDomEvent(window, "offline", () => this.logger.warn("device went offline"));
		this.registerDomEvent(activeDocument, "visibilitychange", () => {
			if (!Platform.isMobile) return;
			if (activeDocument.visibilityState === "hidden") {
				this.sync.flushNow("app to background");
				void this.saveState();
			} else {
				this.sync.markHeldInBackground();
				this.sync.flushAllPending("app to foreground");
			}
		});

		// Vault events are only registered after the layout is ready, so the initial vault
		// indexing (which fires "create" for every file) is not mistaken for user edits.
		this.app.workspace.onLayoutReady(() => {
			this.registerVaultEvents();
			void this.syncRegistry("startup").then(() => this.reconcile());
			void this.ensureLogView();
			// AI review availability: at startup and every 10 minutes (it can change without the author doing anything).
			void this.refreshPlan();
			void this.refreshAsk();
			void this.refreshAudio();
			this.registerInterval(window.setInterval(() => { void this.refreshPlan(); void this.refreshAsk(); void this.refreshAudio(); }, 10 * 60_000));
			// Other devices may publish, rename or unpublish notes: refresh the shared registry regularly.
			this.registerInterval(window.setInterval(() => void this.syncRegistry("periodic"), REGISTRY_INTERVAL_MS));
		});

		this.logger.info(`LINVAU ${this.manifest.version} loaded (${this.platformName()})`);
	}

	onunload() {
		void this.saveState();
		this.sync?.unload();
	}

	// ─────────────────────────────── State

	async loadState() {
		const raw = (await this.loadData()) as Partial<PluginData> | null;
		this.data = {
			settings: { ...DEFAULT_SETTINGS, ...(raw?.settings ?? {}) },
			notes: raw?.notes ?? {},
			// Samples from 0.0.1 measured from the first save of a session; they are not comparable.
			latencies: (raw?.latencies ?? [])
				.filter((l) => typeof (l).sinceLastSave === "number")
				// Samples recorded before 0.0.5 had no cause. Anything slower than a minute cannot be a
				// normal online publish (max wait is ≤ 120 s but applies to session length, not to this
				// measure), so it is kept but reported apart instead of silently dropped.
				.map((l) => (!l.cause && raw?.log === undefined && l.sinceLastSave > 60_000 ? { ...l, cause: "legacy-outlier" as const } : l)),
			log: raw?.log ?? [],
		};
		// 0.1.8: the server address is built in. A stored copy of it is dropped so future defaults apply.
		const stored = this.data.settings.apiBase.trim().replace(/\/+$/, "");
		// 0.1.12: the API moved to api.linvau.com; the old workers.dev address is the same server.
		this.data.settings.apiBase = stored === DEFAULT_API_BASE || LEGACY_API_BASES.includes(stored) ? "" : stored;
	}

	/** The server this device talks to: the built-in one unless a development URL is set. */
	apiBase(): string {
		return this.data.settings.apiBase || DEFAULT_API_BASE;
	}

	async saveState() {
		if (this.sync) this.checkLinks();
		this.data.log = this.logger.entries.slice(-200);
		await this.saveData(this.data);
	}

	// ─────────────────────────────── Account (PRD 2.4: account at the first publish, login with an emailed code)

	/** Resolves true when this device has a session, asking the author to connect if needed. */
	ensureConnected(reason: string | null = null): Promise<boolean> {
		if (this.session.connected) return Promise.resolve(true);
		if (this.connecting) return this.connecting;
		this.connecting = new Promise<boolean>((resolve) => {
			new ConnectModal(this.app, this.api, this.deviceInfo(), reason, (r) => {
				this.connecting = null;
				if (!r) { resolve(false); return; }
				this.session.start(r);
				this.authLostNotified = false;
				this.logger.info(`connected this device (${r.device.name})${r.claimedNotes ? `; ${r.claimedNotes} earlier note(s) moved to the account` : ""}`);
				connectedNotice(r);
				// Link notes published from other devices, then send what could not sync while disconnected.
				void this.syncRegistry("connected").then(() => this.syncAll());
				resolve(true);
			}).open();
		});
		return this.connecting;
	}

	// ── Plan and payment (API 0.9.0). Payment happens on Creem's page; this plugin only opens it.

	/** The API refused because the Free plan is full (HTTP 402). Says so once a minute, with a way to upgrade. */
	handlePlanLimit(e: unknown): boolean {
		if (!(e instanceof ApiError) || e.code !== "plan_limit") return false;
		this.logger.warn(`plan limit reached: ${e.message}`);
		if (Date.now() - this.lastPlanNotice > 60_000) {
			this.lastPlanNotice = Date.now();
			const limit = typeof e.body.limit === "number" ? e.body.limit : 3;
			const frag = createFragment((el) => {
				el.appendText(`LINVAU: the Free plan allows ${limit} active shared notes. Pause or unpublish one, or `);
				const a = el.createEl("a", { text: "upgrade to Pro", href: "#" });
				a.addEventListener("click", (ev) => { ev.preventDefault(); void this.openUpgrade(); });
				el.appendText(".");
			});
			new Notice(frag, 15_000);
		}
		return true;
	}

	/** Reads the plan from the server. Returns null (and keeps the last known plan) if it cannot. */
	async refreshPlan(): Promise<Billing | null> {
		if (!this.session.connected) { this.plan = null; return null; }
		try {
			const before = this.plan?.plan;
			const b = await this.api.billing();
			this.plan = b;
			if (before && before !== "pro" && b.plan === "pro") {
				new Notice("LINVAU: Pro is active. Thank you!");
				void this.syncRegistry("plan changed");
			}
			this.refreshUi();
			void this.refreshAsk();
			void this.refreshAudio();
			return b;
		} catch (e) {
			this.logger.warn(`could not read the plan: ${errMsg(e)}`);
			return null;
		}
	}

	/** Keeps the property linvau-audio, when the author wrote it, in step with a choice made in the panel. */
	async keepAudioProperty(file: TFile, on: boolean) {
		if (this.app.metadataCache.getFileCache(file)?.frontmatter?.["linvau-audio"] === undefined) return;
		await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => { fm["linvau-audio"] = on; });
	}

	/** Asks the server whether the AI review is available. An old server (404) or any error just hides the feature. */
	async refreshAsk(): Promise<void> {
		if (!this.session.connected) { this.askStatus = null; return; }
		try { this.askStatus = await this.api.askStatus(); }
		catch (e) { this.askStatus = null; this.logger.warn(`AI review status: ${errMsg(e)}`); }
	}

	/** Asks the server whether "Listen" is available. An old server (404) or any error just hides it. */
	async refreshAudio(): Promise<void> {
		void this.credits.refresh();
		if (!this.session.connected) { this.audioStatus = null; return; }
		try { this.audioStatus = await this.api.audioStatus(); }
		catch (e) { this.audioStatus = null; this.logger.warn(`Listen status: ${errMsg(e)}`); }
		this.refreshUi();
	}

	/** Turns "Listen" on or off for a note. If the note already has the property linvau-audio, it is kept in step so the next save does not undo the choice. */
	async toggleAudio(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		const next = !rec.audioEnabled;
		try {
			await this.api.setAudio(rec.noteId, next);
			rec.audioEnabled = next;
			await this.saveState();
			if (this.app.metadataCache.getFileCache(file)?.frontmatter?.["linvau-audio"] !== undefined) {
				await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => { fm["linvau-audio"] = next; });
			}
			this.logger.info(`listen ${next ? "on" : "off"}: ${file.path}`);
			new Notice(next ? "LINVAU: readers can now listen to this note." : "LINVAU: listening is off for this note. The saved audio was removed.");
			void this.refreshAudio();
		} catch (e) {
			new Notice(e instanceof ApiError && e.code === "audio_disabled" ? "LINVAU: listening is not available yet." : `LINVAU: ${errMsg(e)}`);
		}
		this.refreshUi();
	}

	/** Opens the public link of a note in the browser. */
	openLink(rec: NoteRecord | undefined) {
		if (rec?.url) openExternal(rec.url);
	}

	async openAsk(file: TFile) {
		await this.refreshAsk();
		if (!this.askStatus?.available) { new Notice("LINVAU: the AI review is not available right now."); return; }
		const md = await this.app.vault.cachedRead(file);
		new AskModal(this, file, md).open();
	}

	/** After opening the payment page: ask for the plan every few seconds for up to 10 minutes. */
	watchForPro() {
		this.proWatchUntil = Date.now() + 10 * 60_000;
		if (this.proWatchTimer !== null) return;
		this.proWatchTimer = window.setInterval(() => {
			if (Date.now() > this.proWatchUntil || this.plan?.plan === "pro") {
				if (this.proWatchTimer !== null) window.clearInterval(this.proWatchTimer);
				this.proWatchTimer = null;
				return;
			}
			void this.refreshPlan();
		}, 6000);
		this.registerInterval(this.proWatchTimer);
	}

	async openUpgrade() {
		if (!(await this.ensureConnected("Connect your LINVAU account to upgrade."))) return;
		await this.refreshPlan();
		if (this.plan?.plan === "pro") { new Notice("LINVAU: this account is already on Pro. Use “Manage subscription” to change or cancel it."); return; }
		new UpgradeModal(this).open();
	}

	/** The web portal: custom domain, audio, credits, billing and account. It asks for its own sign-in (email and code). */
	openWebPortal() {
		const base = this.data.settings.apiBase;
		window.open(base ? `${base.replace(/\/+$/, "")}/app` : "https://app.linvau.com/app");
	}

	async openPortal() {
		if (!(await this.ensureConnected("Connect your LINVAU account to manage your subscription."))) return;
		try {
			const { url } = await this.api.portal();
			openExternal(url);
		} catch (e) {
			if (e instanceof ApiError && e.code === "no_subscription") { new Notice("LINVAU: this account has no subscription yet. Use “Upgrade to Pro”."); return; }
			new Notice(`LINVAU: ${errMsg(e)}`);
		}
	}

	confirmDeleteAccount() {
		if (!this.session.connected) { new Notice("LINVAU: this device is not connected."); return; }
		new DeleteAccountModal(this).open();
	}

	/** After the server erased the account: forget the session and the local link records. Vault files are never touched. */
	async afterAccountDeleted(notes: number) {
		this.session.clear("account deleted by the author");
		this.data.notes = {};
		this.accountNotes = null;
		this.plan = null;
		this.credits.reset();
		await this.saveState();
		this.refreshPanels();
		new Notice(`LINVAU: your account was deleted${notes ? ` (${notes} published note${notes === 1 ? "" : "s"} removed)` : ""}. Your notes in Obsidian were not changed.`, 10000);
	}

	confirmDisconnect() {
		if (!this.session.connected) { new Notice("LINVAU: this device is not connected."); return; }
		this.confirm("Disconnect this device?",
			"Links you published stay online. This device stops updating your links until you connect it again.",
			"Disconnect", () => void this.disconnect());
	}

	async disconnect() {
		try { await this.api.logout(); } catch (e) { this.logger.warn(`logout request failed (${errMsg(e)}); the session is removed from this device anyway`); }
		this.session.clear("disconnected by the author");
		this.accountNotes = null;
		this.plan = null;
		this.credits.reset();
		this.refreshPanels();
		new Notice("LINVAU: this device is disconnected.");
	}

	/** Redraws what is on screen after the account changes, so no old data stays visible. */
	private refreshPanels() {
		if (this.settingTab?.containerEl.isShown()) this.settingTab.display();
		this.refreshUi();
	}

	/** Called by the sync engine when the server says this device has no valid session. */
	onAuthLost(code?: string) {
		// The server no longer accepts this device: forget the session so the UI shows "not connected".
		if (code && code !== "not_connected") this.session.clear(code);
		if (this.authLostNotified) return;
		this.authLostNotified = true;
		this.notify("LINVAU: this device is no longer connected, so changes are not being published. Run “LINVAU: Connect this device”.");
	}

	/**
	 * Mobile has no status bar: when a published note is opened on a device without a session,
	 * say so (at most every 10 minutes) so edits are not silently left unpublished.
	 */
	private hintIfNotConnected(f: TFile | null) {
		if (!f || this.session.connected || !this.data.notes[f.path]) return;
		const rec = this.data.notes[f.path];
		if (rec.state === "SUSPENDED" || rec.state === "ORPHAN") return;
		if (Date.now() - this.lastNotConnectedHint < 10 * 60_000) return;
		this.lastNotConnectedHint = Date.now();
		new Notice("LINVAU: this device is not connected, so edits to this note are not published. Run “LINVAU: Connect this device”.", 8000);
	}

	// ─────────────────────────────── Shared registry (T-1 / D-59): the server knows every published note

	/** Notes published from other devices become known here; renames and unpublishes are mirrored. */
	syncRegistry(reason: string): Promise<void> {
		if (!this.session.connected) return Promise.resolve();
		if (this.registryRun) return this.registryRun;
		this.registryRun = this.doSyncRegistry(reason).finally(() => { this.registryRun = null; });
		return this.registryRun;
	}

	private async doSyncRegistry(reason: string) {
		let remote: RemoteNote[];
		try {
			remote = (await this.api.listNotes()).notes;
		} catch (e) {
			this.logger.warn(`could not read the account's notes (${reason}): ${errMsg(e)}`);
			return;
		}
		const byId = new Map(remote.map((n) => [n.noteId, n]));
		let adopted = 0, removed = 0, moved = 0;

		for (const rec of Object.values(this.data.notes)) {
			const r = byId.get(rec.noteId);
			if (!r) {
				// Unpublished from another device (or deleted on the server).
				delete this.data.notes[rec.path];
				this.sync.cancel(rec.path);
				this.clearDeleteGrace(rec.path);
				removed++;
				this.logger.info(`no longer published (unpublished from another device): ${rec.path}`);
				continue;
			}
			// Password set or removed on another device (servers before 0.4.0 do not report it).
			if (typeof r.protected === "boolean") rec.protected = r.protected;
			// Review mode and pending version, possibly changed on another device (API 0.5.0).
			if (r.mode) rec.mode = r.mode;
			if (typeof r.audioEnabled === "boolean") rec.audioEnabled = r.audioEnabled;
			if (r.theme !== undefined) rec.theme = r.theme;
			if (r.publishAt !== undefined) rec.publishAt = r.publishAt;
			if (r.unpublishAt !== undefined) rec.unpublishAt = r.unpublishAt;
			if (r.pendingVersion !== undefined) rec.pendingVersion = r.pendingVersion;
			// A revision published from another device with the content this device already has.
			if (r.hash && r.hash === rec.hash && r.version > rec.version) rec.version = r.version;
			if (r.path !== rec.path && !this.data.notes[r.path]) {
				const f = this.app.vault.getAbstractFileByPath(r.path);
				if (f instanceof TFile) {
					// Renamed on another device: the sync delivered it here as delete + create.
					delete this.data.notes[rec.path];
					this.clearDeleteGrace(rec.path);
					this.sync.rename(rec.path, r.path);
					rec.path = r.path;
					this.data.notes[r.path] = rec;
					moved++;
					this.logger.info(`renamed on another device, link kept (nothing paused): ${r.path}`);
					if (rec.state === "ORPHAN" && rec.autoPaused) void this.autoResume(f);
				}
			}
			if (rec.state === "ORPHAN" && r.state === "ACTIVE" && this.app.vault.getAbstractFileByPath(rec.path) instanceof TFile) {
				// Reactivated on another device and the file is here again: follow it.
				rec.state = "ACTIVE";
				delete rec.autoPaused;
				this.clearDeleteGrace(rec.path);
				this.logger.info(`link active again (file back on this device): ${rec.path}`);
			} else if (rec.state === "SUSPENDED" && r.state === "ACTIVE") {
				// Resumed from another device: publish what was edited here while it was paused.
				rec.state = "ACTIVE";
				this.logger.info(`link resumed from another device: ${rec.path}`);
				if (this.app.vault.getAbstractFileByPath(rec.path) instanceof TFile) {
					this.sync.markDirty(rec.path, "resumed elsewhere");
					this.sync.schedule(rec.path, 0);
				}
			}
			else if (rec.state === "ACTIVE" && r.state === "SUSPENDED") {
				rec.state = "SUSPENDED";
				this.sync.cancel(rec.path);
				this.logger.info(`link paused from another device: ${rec.path}`);
			}
		}

		const known = new Set(Object.values(this.data.notes).map((n) => n.noteId));
		for (const r of remote) {
			if (known.has(r.noteId) || this.data.notes[r.path]) continue;
			const f = this.app.vault.getAbstractFileByPath(r.path);
			if (!(f instanceof TFile)) continue;
			this.data.notes[r.path] = this.recordFromRemote(r, true);
			adopted++;
			this.logger.info(`linked note published from another device: ${r.path} (v${r.version})`);
		}

		if (adopted || removed || moved) {
			await this.saveState();
			this.logger.info(`registry (${reason}): ${adopted} linked, ${moved} renamed, ${removed} removed`);
			if (adopted) new Notice(`LINVAU: ${adopted} note(s) published from your other devices are now linked here.`, 15_000);
		}

		this.accountNotes = remote;
		this.accountCheckedAt = Date.now();
		const here = new Set(Object.values(this.data.notes).map((n) => n.noteId));
		const inVault = remote.filter((r) => here.has(r.noteId)).length;
		const summary = `${remote.length} in the account, ${inVault} in this vault, ${remote.length - inVault} elsewhere`;
		// Every read is logged, except periodic ones that found nothing new (they run every 5 min).
		if (reason !== "periodic" || summary !== this.lastRegistrySummary) this.logger.info(`registry (${reason}): ${summary}`);
		this.lastRegistrySummary = summary;
		this.refreshUi();
	}

	/** Notes of the account that are not in this vault: published from other devices or vaults. */
	otherNotes(): RemoteNote[] {
		if (!this.accountNotes) return [];
		const here = new Set(Object.values(this.data.notes).map((n) => n.noteId));
		return this.accountNotes.filter((r) => !here.has(r.noteId));
	}

	// ── Control of links whose file is not on this device (D-54: pause or unpublish any link from any device)

	private setRemoteState(noteId: string, state: string | null) {
		if (!this.accountNotes) return;
		this.accountNotes = state === null
			? this.accountNotes.filter((r) => r.noteId !== noteId)
			: this.accountNotes.map((r) => (r.noteId === noteId ? { ...r, state, updatedAt: new Date().toISOString() } : r));
		this.refreshUi();
	}

	async remoteSuspend(r: RemoteNote) {
		try {
			await this.api.suspend(r.noteId);
			this.setRemoteState(r.noteId, "SUSPENDED");
			this.logger.info(`link paused from this device (file on another device): ${r.path}`);
			new Notice("LINVAU: link paused. Readers now see “paused by the author”.");
		} catch (e) { this.remoteFailed(r, e); }
	}

	async remoteResume(r: RemoteNote) {
		try {
			const res = await this.api.resume(r.noteId);
			this.setRemoteState(r.noteId, res.state);
			this.logger.info(`link resumed from this device (file on another device): ${r.path}`);
			new Notice("LINVAU: link active again. It shows the last published version; new edits come from the device that has the file.");
		} catch (e) { this.remoteFailed(r, e); }
	}

	confirmRemoteUnpublish(r: RemoteNote) {
		this.confirm("Unpublish this note?",
			`“${r.path}” is published from another device. The link stops working for everyone and its files are deleted from LINVAU. The note itself stays on that device. If that device edits it again, it will not be republished unless someone publishes it again.`,
			"Unpublish", () => void this.remoteUnpublish(r));
	}

	async remoteUnpublish(r: RemoteNote) {
		try {
			await this.api.remove(r.noteId);
		} catch (e) {
			if (!(e instanceof ApiError && e.status === 404)) { this.remoteFailed(r, e); return; }
		}
		this.setRemoteState(r.noteId, null);
		this.logger.info(`unpublished from this device (file on another device): ${r.path}`);
		new Notice("LINVAU: note unpublished.");
	}

	private remoteFailed(r: RemoteNote, e: unknown) {
		if (e instanceof ApiError && e.status === 404) {
			this.setRemoteState(r.noteId, null);
			new Notice("LINVAU: this note was already unpublished.");
			return;
		}
		if (isAuthLost(e)) this.onAuthLost((e as ApiError).code);
		if (this.handlePlanLimit(e)) return;
		new Notice(`LINVAU: ${errMsg(e)}`);
	}

	async copyRemoteLink(r: RemoteNote) {
		try {
			await navigator.clipboard.writeText(r.url);
			new Notice(`LINVAU: link copied — v${r.version}, ${r.state.toLowerCase()}`);
		} catch {
			new Notice(`LINVAU link: ${r.url}`, 10_000);
		}
	}

	private recordFromRemote(r: RemoteNote, awaitLocalEdit: boolean): NoteRecord {
		return {
			noteId: r.noteId, shareId: r.shareId, url: r.url, path: r.path,
			state: r.state === "SUSPENDED" ? "SUSPENDED" : "ACTIVE",
			version: r.version, hash: r.hash, lastSyncAt: Date.parse(r.updatedAt) || null,
			assetsEnabled: true, approvedEmbeds: [], pendingEmbeds: [],
			...(awaitLocalEdit ? { awaitLocalEdit: true } : {}),
		};
	}

	private async findRemote(path: string): Promise<RemoteNote | null> {
		try {
			const { notes } = await this.api.listNotes();
			return notes.find((n) => n.path === path) ?? null;
		} catch (e) {
			this.logger.warn(`could not check the account's notes: ${errMsg(e)}`);
			return null;
		}
	}

	private async adoptAndPublish(file: TFile, remote: RemoteNote) {
		const rec = this.recordFromRemote(remote, false);
		rec.path = file.path;
		this.data.notes[file.path] = rec;
		await this.saveState();
		this.logger.info(`using the existing link for ${file.path} (v${remote.version})`);
		if (rec.state === "SUSPENDED") {
			new Notice("LINVAU: linked to the existing link, which is paused. Use “Resume link” to reactivate it.");
		} else {
			this.sync.markDirty(file.path, "publish");
			await this.sync.flush(file.path);
		}
		await this.copyLink(rec);
		this.refreshUi();
	}

	// ─────────────────────────────── Deleted files: wait before pausing (sync tools replace files)

	private startDeleteGrace(path: string) {
		this.clearDeleteGrace(path);
		this.logger.info(`file gone from this device (renamed by the vault sync, or deleted): checking; the link is paused only if it is still missing in ${DELETE_GRACE_MS / 60000} min: ${path}`);
		const t = window.setTimeout(() => void this.finishDelete(path), DELETE_GRACE_MS);
		this.pendingDeletes.set(path, t);
		this.checkRegistrySoon("file removed", DELETE_REGISTRY_CHECK_MS);
		this.refreshUi();
	}

	/** One account check shortly after files disappear or appear (renames from other devices arrive as delete + create). */
	private checkRegistrySoon(reason: string, delayMs: number) {
		if (this.registrySoon !== null) window.clearTimeout(this.registrySoon);
		this.registrySoon = window.setTimeout(() => {
			this.registrySoon = null;
			void this.syncRegistry(reason).then(() => {
				// Grace periods of files the registry already resolved (renamed elsewhere) are no longer needed.
				for (const p of [...this.pendingDeletes.keys()]) {
					if (!this.data.notes[p]) {
						this.clearDeleteGrace(p);
					}
				}
				this.refreshUi();
			});
		}, delayMs);
	}

	private clearDeleteGrace(path: string) {
		const t = this.pendingDeletes.get(path);
		if (t !== undefined) window.clearTimeout(t);
		this.pendingDeletes.delete(path);
	}

	private async finishDelete(path: string) {
		this.pendingDeletes.delete(path);
		const before = this.data.notes[path];
		if (!before) return;
		const noteId = before.noteId;
		// A rename on another device arrives as delete + create: the registry knows the new path.
		await this.syncRegistry("file removed");
		const rec = Object.values(this.data.notes).find((n) => n.noteId === noteId);
		if (!rec || rec.state === "ORPHAN") return;
		if (this.app.vault.getAbstractFileByPath(rec.path) instanceof TFile) return;
		rec.state = "ORPHAN";
		rec.autoPaused = true;
		const paused = await this.serial(rec.noteId, async () => {
			try {
				await this.api.suspend(rec.noteId);
				return true;
			} catch (e) {
				this.logger.error(`could not pause link on server: ${errMsg(e)}`);
				return false;
			}
		});
		await this.saveState();
		// The file may have come back (restored, or delivered by the sync) while the pause was on its way.
		const here = this.app.vault.getAbstractFileByPath(rec.path);
		const back = here instanceof TFile ? here : this.findRestored(rec);
		if (back instanceof TFile) {
			if (rec.state === "ORPHAN") await this.autoResume(back);
			this.refreshUi();
			return;
		}
		if (paused) this.logger.warn(`file still missing after ${DELETE_GRACE_MS / 60000} min → link paused: ${rec.path}`);
		this.notify(`LINVAU: “${rec.path.split("/").pop()}” was deleted, so its link was paused. It reactivates by itself if the file comes back.`);
		this.refreshUi();
	}

	/** Runs pause/resume calls of one note in order. */
	private serial<T>(noteId: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.linkOps.get(noteId) ?? Promise.resolve();
		const next = prev.catch(() => undefined).then(fn);
		this.linkOps.set(noteId, next);
		void next.finally(() => { if (this.linkOps.get(noteId) === next) this.linkOps.delete(noteId); }).catch(() => undefined);
		return next;
	}

	/**
	 * A deleted note restored to another folder (e.g. moved back from the trash by hand): if exactly one paused
	 * note with the same file name is missing, it is the same note — its link follows the file.
	 */
	/** Looks for a paused note's file in another folder (same file name, not tracked by another note). */
	private findRestored(rec: NoteRecord): TFile | null {
		const name = rec.path.split("/").pop();
		const tracked = new Set(Object.keys(this.data.notes));
		const same = this.app.vault.getMarkdownFiles().filter((f) => f.name === name && !tracked.has(f.path));
		return same.length === 1 && this.restoredElsewhere(same[0]) === rec ? same[0] : null;
	}

	private restoredElsewhere(f: TFile): NoteRecord | undefined {
		if (f.extension !== "md") return undefined;
		const name = f.path.split("/").pop();
		const candidates = Object.values(this.data.notes).filter((n) =>
			n.state === "ORPHAN" && n.path.split("/").pop() === name && !(this.app.vault.getAbstractFileByPath(n.path) instanceof TFile));
		if (candidates.length !== 1) return undefined;
		const rec = candidates[0];
		const old = rec.path;
		delete this.data.notes[old];
		rec.path = f.path;
		this.data.notes[f.path] = rec;
		this.logger.info(`restored in another folder: ${old} → ${f.path} (same link)`);
		this.api.updatePath(rec.noteId, f.path).catch((e) => this.logger.warn(`could not update path on server: ${errMsg(e)}`));
		return rec;
	}

	private async autoResume(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			await this.serial(rec.noteId, () => this.api.resume(rec.noteId));
			rec.state = "ACTIVE";
			delete rec.autoPaused;
			await this.saveState();
			this.logger.info(`file is back → link reactivated: ${file.path}`);
			new Notice(`LINVAU: “${file.basename}” is back, so its link is active again.`);
			this.sync.markDirty(file.path, "restored");
			await this.sync.flush(file.path);
		} catch (e) {
			this.logger.error(`could not reactivate link: ${errMsg(e)}`);
		}
		this.refreshUi();
	}

	// ─────────────────────────────── Newer version from another device (D-60)

	onNewerVersion(rec: NoteRecord, e: ApiError) {
		const now = Date.now();
		rec.serverVersion = Number(e.body.serverVersion) || rec.serverVersion;
		rec.serverHash = (e.body.serverHash as string | null | undefined) ?? rec.serverHash ?? null;
		// Phones have no status bar: say once that the note is waiting.
		if (!rec.conflictSince && Platform.isMobile) new Notice("LINVAU: waiting for your vault to sync the latest version from another device.", 8_000);
		rec.conflictSince ??= now;
		if (now - rec.conflictSince < CONFLICT_WAIT_MS) {
			if (rec.state !== "CONFLICT") rec.state = "ACTIVE";
			const lastLog = this.lastWaitLog.get(rec.path) ?? 0;
			if (now - lastLog >= WAIT_LOG_EVERY_MS) {
				this.lastWaitLog.set(rec.path, now);
				this.logger.info(`v${rec.serverVersion} was published from another device; waiting for the vault sync before publishing this copy (up to ${CONFLICT_WAIT_MS / 60000} min): ${rec.path}`);
			}
			this.sync.schedule(rec.path, CONFLICT_RECHECK_MS);
		} else {
			rec.state = "CONFLICT";
			this.logger.error(`conflict: this device's copy still differs from v${rec.serverVersion} published from another device: ${rec.path}`);
			const last = this.lastConflictNotice.get(rec.path) ?? 0;
			if (now - last > 30 * 60_000) {
				this.lastConflictNotice.set(rec.path, now);
				this.notify(`LINVAU: “${rec.path.split("/").pop()}” was changed on another device and differs from this copy. Run “LINVAU: Resolve conflict” to choose which version stays published.`);
			}
		}
		this.refreshUi();
	}

	resolveConflict(rec: NoteRecord, how: "synced" | "keep-published" | "publish-local") {
		this.lastWaitLog.delete(rec.path);
		if (how === "publish-local") {
			rec.forcePublish = true;
			rec.state = "ACTIVE";
			this.logger.info(`conflict: the author chose this device's version: ${rec.path}`);
			this.sync.markDirty(rec.path, "conflict");
			void this.sync.flush(rec.path);
		} else {
			rec.version = rec.serverVersion ?? rec.version;
			rec.hash = rec.serverHash ?? rec.hash;
			rec.state = "ACTIVE";
			delete rec.conflictSince; delete rec.serverVersion; delete rec.serverHash; delete rec.forcePublish;
			this.logger.info(how === "synced"
				? `in sync with v${rec.version} from another device: ${rec.path}`
				: `conflict: the author kept the published v${rec.version}: ${rec.path}`);
		}
		void this.saveState();
		this.refreshUi();
	}

	openConflict(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec || rec.state !== "CONFLICT") return;
		new ChoiceModal(this.app, "Which version stays published?", [
			`Another device published version ${rec.serverVersion ?? "?"} of “${file.basename}”, and this device's copy is different.`,
			"Usually the vault sync settles it on its own. If it did not, choose: keeping the published version leaves the link as readers see it now; publishing this copy replaces it.",
		], [
			{ label: "Keep the published version", run: () => this.resolveConflict(rec, "keep-published") },
			{ label: "Publish this device's copy", cta: true, run: () => this.resolveConflict(rec, "publish-local") },
		]).open();
	}

	deviceInfo(): { name: string; platform: string; lang: string } {
		const platform = Platform.isIosApp ? "ios" : Platform.isAndroidApp ? "android" : Platform.isMacOS ? "macos" : Platform.isWin ? "windows" : Platform.isLinux ? "linux" : "unknown";
		const lang = (getLanguage() || navigator.language || "en").slice(0, 2);
		return { name: `${this.platformName()} · ${this.app.vault.getName()}`.slice(0, 60), platform, lang };
	}

	recordLatency(s: LatencySample) {
		this.data.latencies.push(s);
		if (this.data.latencies.length > MAX_LATENCY_SAMPLES) {
			this.data.latencies.splice(0, this.data.latencies.length - MAX_LATENCY_SAMPLES);
		}
	}

	notify(msg: string) {
		new Notice(msg, 8000);
	}

	// ─────────────────────────────── Vault API events

	private registerVaultEvents() {
		const { vault, metadataCache } = this.app;

		this.registerEvent(vault.on("modify", (f) => {
			if (!(f instanceof TFile)) return;
			const rec = this.data.notes[f.path];
			if (rec?.awaitLocalEdit) {
				delete rec.awaitLocalEdit;
				this.logger.info(`first edit on this device of a note linked from another device: ${f.path}`);
			}
			this.sync.markDirty(f.path, "modify");
			this.markDependents(f.path);
		}));

		// Fires after the metadata cache is updated (e.g. title property changed).
		this.registerEvent(metadataCache.on("changed", (f) => this.sync.markDirty(f.path, "metadata")));

		this.registerEvent(vault.on("rename", (f, oldPath) => {
			this.markDependents(oldPath);
			// Approvals follow the embedded note when it is renamed or moved.
			for (const r of Object.values(this.data.notes)) {
				const i = r.approvedEmbeds?.indexOf(oldPath) ?? -1;
				if (i >= 0) r.approvedEmbeds![i] = f.path;
				const j = r.approvedLinks?.indexOf(oldPath) ?? -1;
				if (j >= 0) r.approvedLinks![j] = f.path;
			}
			const rec = this.data.notes[oldPath];
			if (!rec) return;
			delete this.data.notes[oldPath];
			rec.path = f.path;
			this.data.notes[f.path] = rec;
			this.sync.rename(oldPath, f.path);
			this.deps.delete(oldPath);
			this.logger.info(`renamed: ${oldPath} → ${f.path} (link unchanged)`);
			void this.saveState();
			this.api.updatePath(rec.noteId, f.path)
				.catch((e) => this.logger.warn(`could not update path on server: ${errMsg(e)}`));
			// A rename can change the title (basename) → republish.
			this.sync.markDirty(f.path, "rename");
		}));

		this.registerEvent(vault.on("delete", (f) => {
			this.markDependents(f.path);
			const rec = this.data.notes[f.path];
			if (!rec || rec.state === "ORPHAN") return;
			this.sync.cancel(f.path);
			this.startDeleteGrace(f.path);
		}));

		this.registerEvent(vault.on("create", (f) => {
			if (!(f instanceof TFile)) return;
			const pending = this.pendingDeletes.get(f.path);
			if (pending !== undefined) {
				window.clearTimeout(pending);
				this.pendingDeletes.delete(f.path);
				this.logger.info(`file is back within the grace period, link untouched: ${f.path}`);
				this.sync.markDirty(f.path, "restored");
				this.refreshUi();
				return;
			}
			const rec = this.data.notes[f.path] ?? this.restoredElsewhere(f);
			if (rec?.state === "ORPHAN") {
				if (rec.autoPaused) void this.autoResume(f);
				else {
					this.logger.info(`file restored: ${f.path} — run “Resume link” to reactivate`);
					this.refreshUi();
				}
				return;
			}
			// A new file while others are missing may be a rename from another device: ask the account now.
			if (!rec && f.extension === "md" && this.pendingDeletes.size) this.checkRegistrySoon("file appeared", CREATE_REGISTRY_CHECK_MS);
		}));
	}

	/** A file that a published note shows (an image, an approved embedded note) changed: republish that note. */
	private markDependents(path: string) {
		// A new subtitle file is not a dependency yet: look for the video it belongs to.
		const video = /\.vtt$/i.test(path) ? path.replace(/(\.[a-z]{2,3}(-[a-z]{2,4})?)?\.vtt$/i, ".").toLowerCase() : null;
		for (const [notePath, files] of this.deps) {
			const hit = files.has(path) || (video !== null && [...files].some((f) => f.toLowerCase().startsWith(video) && /^(mp4|webm|mov)$/i.test(f.slice(video.length))));
			if (hit) this.sync.markDirty(notePath, "dependency");
		}
	}

	buildOptions(rec: Pick<NoteRecord, "assetsEnabled" | "approvedEmbeds" | "approvedLinks">): BuildOptions {
		return {
			assetsEnabled: rec.assetsEnabled !== false,
			approvedEmbeds: new Set(rec.approvedEmbeds ?? []),
			approvedLinks: new Set(rec.approvedLinks ?? []),
			publishedUrl: (p) => this.publishedUrl(p),
			stylesEnabled: this.data.settings.publishStyles !== false,
			publishedNoteId: (p) => {
				const r = this.data.notes[p];
				return r && (r.state === "ACTIVE" || r.state === "PUBLISHING") ? r.noteId : null;
			},
		};
	}

	private publishedUrl(path: string): string | null {
		const r = this.data.notes[path];
		return r && r.url && (r.state === "ACTIVE" || r.state === "PUBLISHING") ? r.url : null;
	}

	/** Address last seen for each note's approved links, so a change in a target republishes the notes that link to it. */
	private linkSigs = new Map<string, string>();

	private checkLinks() {
		for (const [path, rec] of Object.entries(this.data.notes)) {
			if (!rec.approvedLinks?.length) continue;
			const sig = rec.approvedLinks.map((p) => this.publishedUrl(p) ?? "").join("|");
			const before = this.linkSigs.get(path);
			this.linkSigs.set(path, sig);
			// The first look only records the starting point; unchanged content is not sent again.
			if (before !== undefined && before !== sig) this.sync.markDirty(path, "dependency");
		}
	}

	/** Builds what will be published for a note and keeps the author informed about what is left out. */
	async buildFor(file: TFile, rec: NoteRecord): Promise<Payload> {
		const payload = await this.builder.build(file, this.buildOptions(rec));
		this.deps.set(rec.path, new Set(payload.deps));

		const known = new Set(rec.pendingEmbeds ?? []);
		const fresh = payload.pendingEmbeds.filter((p) => !known.has(p));
		rec.pendingEmbeds = payload.pendingEmbeds;
		if (fresh.length) {
			this.logger.warn(`${fresh.length} embedded note(s) not published until you approve them: ${rec.path}`);
			this.notify(`LINVAU: ${fresh.length} embedded note(s) in “${file.basename}” are not published. Right-click the note → “Embedded content and links…” to approve them.`);
		}
		const sig = payload.skipped.join(" | ");
		if (sig && this.lastSkipped.get(rec.path) !== sig) {
			payload.skipped.forEach((m) => this.logger.warn(`not published — ${m}`));
		}
		this.lastSkipped.set(rec.path, sig);
		this.warnLeftOut(file, rec, payload.skipped);
		return payload;
	}

	/** A file that exists but cannot go with the note: tell the author once, until the list changes. */
	private warnLeftOut(file: TFile, rec: NoteRecord, skipped: string[]) {
		const files = leftOutFiles(skipped);
		const sig = files.join(" | ");
		if (sig !== (rec.leftOut ?? []).join(" | ")) {
			rec.leftOut = files;
			void this.saveState();
			this.refreshUi();
		}
		if (sig === (rec.skippedSig ?? "")) return;
		rec.skippedSig = sig;
		if (files.length) new Notice(`LINVAU: not published from “${file.basename}”. ${files.join(". ")}. ${formatsHint(files) ? `${formatsHint(files)} ` : ""}The rest of the note is up to date.`, 12_000);
		void this.saveState();
	}

	/** Startup reconciliation: catch changes made while the plugin was not running (other devices, git, external editors). */
	async reconcile() {
		const t0 = Date.now();
		const recs = Object.values(this.data.notes);
		if (!recs.length) return;
		if (!this.session.connected) {
			this.logger.warn("reconcile skipped: this device is not connected to LINVAU");
			return;
		}
		let changed = 0, missing = 0, drift = 0;
		for (const [i, rec] of recs.entries()) {
			let file = this.app.vault.getAbstractFileByPath(rec.path);
			if (!(file instanceof TFile) && rec.state === "ORPHAN" && rec.autoPaused) {
				// Restored into another folder while the plugin was not running (e.g. dragged back from the trash).
				file = this.findRestored(rec);
			}
			if (!(file instanceof TFile)) {
				if (rec.state !== "ORPHAN" && !this.pendingDeletes.has(rec.path)) {
					missing++;
					this.logger.warn(`reconcile: file missing locally: ${rec.path}`);
					this.startDeleteGrace(rec.path);
				}
				continue;
			}
			if (rec.state === "ORPHAN" && rec.autoPaused) {
				// The file came back while the plugin was not running (restored, or delivered by the vault sync).
				await this.autoResume(file);
				continue;
			}
			if (rec.state === "SUSPENDED" || rec.state === "ORPHAN" || rec.awaitLocalEdit) continue;
			try {
				const payload = await this.buildFor(file, rec);
				if (payload.hash !== rec.hash || rec.state !== "ACTIVE") {
					changed++;
					this.sync.markDirty(rec.path, "reconcile");
					this.sync.schedule(rec.path, 1000 + i * 300);
				}
				const remote = await this.api.getNote(rec.noteId);
				if (remote.version !== rec.version || remote.state !== rec.state) {
					drift++;
					this.logger.warn(`reconcile: server has v${remote.version}/${remote.state}, device has v${rec.version}/${rec.state}: ${rec.path}`);
				}
			} catch (e) {
				this.logger.warn(`reconcile check failed for ${rec.path}: ${errMsg(e)}`);
			}
		}
		this.logger.info(`reconcile: ${recs.length} note(s), ${changed} changed offline, ${missing} missing, ${drift} drift — ${fmtMs(Date.now() - t0)}`);
		this.refreshUi();
	}

	// ─────────────────────────────── Commands

	private registerCommands() {
		const withActive = (fn: (f: TFile) => void, needsRecord = false) => (checking: boolean) => {
			const f = this.app.workspace.getActiveFile();
			if (!f || f.extension !== "md") return false;
			if (needsRecord && !this.data.notes[f.path]) return false;
			if (!checking) fn(f);
			return true;
		};

		this.addCommand({ id: "ask-review", name: "Review current note before publishing (AI)…", icon: "sparkles",
			checkCallback: (checking) => {
				const f = this.app.workspace.getActiveFile();
				if (!f || f.extension !== "md" || !this.askStatus?.available) return false;
				if (!checking) void this.openAsk(f);
				return true;
			} });
		this.addCommand({ id: "publish-current", name: "Publish current note (or update it now)", icon: "radio",
			checkCallback: withActive((f) => void this.publish(f)) });
		this.addCommand({ id: "copy-link", name: "Copy link of current note", icon: "link",
			checkCallback: withActive((f) => void this.copyLink(this.data.notes[f.path]), true) });
		this.addCommand({ id: "suspend-current", name: "Pause link of current note", icon: "pause",
			checkCallback: withActive((f) => void this.suspend(f), true) });
		this.addCommand({ id: "resume-current", name: "Resume link of current note", icon: "play",
			checkCallback: withActive((f) => void this.resume(f), true) });
		this.addCommand({ id: "regenerate-current", name: "Regenerate link of current note (old link stops working)", icon: "rotate-ccw",
			checkCallback: withActive((f) => this.confirmRegenerate(f), true) });
		this.addCommand({ id: "unpublish-current", name: "Unpublish current note", icon: "x-circle",
			checkCallback: withActive((f) => this.confirmUnpublish(f), true) });
		const recOf = (f: TFile | null) => (f ? this.data.notes[f.path] : undefined);
		const when = (ok: (rec: NoteRecord) => boolean, fn: (f: TFile) => void) => (checking: boolean) => {
			const f = this.app.workspace.getActiveFile();
			const rec = recOf(f);
			if (!f || !rec || !ok(rec)) return false;
			if (!checking) fn(f);
			return true;
		};
		const usable = (r: NoteRecord) => r.state === "ACTIVE" || r.state === "ERROR" || r.state === "PUBLISHING";
		this.addCommand({ id: "show-qr", name: "QR code of current note…", icon: "qr-code",
			checkCallback: when((r) => r.state !== "ORPHAN", (f) => this.showQr(f)) });
		this.addCommand({ id: "mode-review", name: "Switch current note to Review mode (changes wait for approval)", icon: "eye",
			checkCallback: when((r) => usable(r) && r.mode !== "REVIEW", (f) => void this.setMode(f, "REVIEW")) });
		this.addCommand({ id: "mode-live", name: "Switch current note to Live mode", icon: "radio",
			checkCallback: when((r) => usable(r) && r.mode === "REVIEW", (f) => void this.setMode(f, "LIVE")) });
		this.addCommand({ id: "publish-revision", name: "Publish revision of current note…", icon: "send",
			checkCallback: when((r) => r.mode === "REVIEW" && r.state !== "ORPHAN", (f) => void this.openReview(f)) });
		this.addCommand({ id: "reader-theme", name: "Reader theme of current note\u2026", icon: "palette",
			checkCallback: when((r) => r.state === "ACTIVE", (f) => void this.openThemes(f)) });
		this.addCommand({ id: "version-history", name: "Version history of current note…", icon: "history",
			checkCallback: when((r) => r.state !== "ORPHAN", (f) => void this.openHistory(f)) });
		this.addCommand({ id: "discard-pending", name: "Discard pending changes of current note", icon: "undo-2",
			checkCallback: when((r) => r.mode === "REVIEW" && !!r.pendingVersion, (f) => this.confirmDiscard(f)) });
		this.addCommand({ id: "schedule-current", name: "Schedule current note…", icon: "calendar-clock",
			checkCallback: withActive((f) => this.openSchedule(f), true) });
		this.addCommand({ id: "set-password", name: "Set or change password of current note…", icon: "lock",
			checkCallback: withActive((f) => this.openPassword(f), true) });
		this.addCommand({ id: "remove-password", name: "Remove password of current note", icon: "unlock",
			checkCallback: (checking: boolean) => {
				const f = this.app.workspace.getActiveFile();
				if (!f || !this.data.notes[f.path]?.protected) return false;
				if (!checking) this.confirmRemovePassword(f);
				return true;
			} });
		this.addCommand({ id: "embedded-content", name: "Embedded content and links of current note…", icon: "layers",
			checkCallback: withActive((f) => void this.openEmbeds(f), true) });
		this.addCommand({ id: "open-panel", name: "Open panel", icon: "radio", callback: () => void this.openLogView() });
		this.addCommand({ id: "sync-all", name: "Update all published notes", icon: "refresh-cw", callback: () => this.syncAll() });
		this.addCommand({ id: "resolve-conflict", name: "Resolve conflict of current note", icon: "git-compare",
			checkCallback: (checking: boolean) => {
				const f = this.app.workspace.getActiveFile();
				if (!f || this.data.notes[f.path]?.state !== "CONFLICT") return false;
				if (!checking) this.openConflict(f);
				return true;
			} });
		this.addCommand({ id: "upgrade", name: "Upgrade to Pro…", icon: "sparkles", callback: () => void this.openUpgrade() });
		this.addCommand({ id: "web-portal", name: "Open web portal (domain, credits, account)", icon: "external-link", callback: () => this.openWebPortal() });
		this.addCommand({ id: "manage-subscription", name: "Manage subscription (billing portal)", icon: "credit-card", callback: () => void this.openPortal() });
		this.addCommand({ id: "connect", name: "Connect this device", icon: "log-in",
			callback: () => void this.ensureConnected() });
		this.addCommand({ id: "disconnect", name: "Disconnect this device", icon: "log-out",
			callback: () => this.confirmDisconnect() });
		this.addCommand({ id: "copy-diagnostics", name: "Copy diagnostics to clipboard", icon: "clipboard-copy",
			callback: () => void this.copyDiagnostics() });
	}

	private confirm(title: string, body: string, cta: string, fn: () => void) {
		new ConfirmModal(this.app, title, body, cta, fn).open();
	}

	confirmRegenerate(f: TFile) {
		this.confirm("Regenerate link?",
			"The current link (and any QR code printed with it) will stop working immediately. A new link will be created.",
			"Regenerate", () => void this.regenerate(f));
	}

	confirmUnpublish(f: { path: string }) {
		this.confirm("Unpublish note?",
			"The link will stop working and all published versions will be removed from LINVAU. Your local note is not touched.",
			"Unpublish", () => void this.unpublish(f));
	}

	/** Context menu (file explorer, tab header and editor right-click). Options depend on the link state. */
	/**
	 * Context menu (file explorer, tab header and editor right-click): one "LINVAU" entry with a submenu,
	 * like Obsidian's own "Copy path ›". The header shows the live version (P8); options depend on the link
	 * state and are grouped (publishing · sharing · access · link). Without submenu support (older versions,
	 * some mobile builds) the same items are listed flat under that header.
	 */
	private addMenuItems(menu: Menu, file: TFile) {
		const rec = this.data.notes[file.path];
		const review = rec?.mode === "REVIEW" ? ` · review${rec.pendingVersion ? ` (v${rec.pendingVersion} pending)` : ""}` : "";
		const header = rec ? `LINVAU · v${rec.version} · ${rec.state.toLowerCase()}${review}` : "LINVAU";
		let sub: Menu | null = null;
		menu.addItem((i) => {
			i.setSection("linvau").setTitle(header).setIcon("radio");
			const make = (i as unknown as { setSubmenu?: () => Menu }).setSubmenu;
			if (typeof make === "function") sub = make.call(i);
			else i.setDisabled(true);
		});
		const target: Menu = sub ?? menu;
		const flat = !sub;
		const add = (group: string, title: string, icon: string, fn: () => void, warning = false) =>
			target.addItem((i) => {
				i.setSection(flat ? "linvau" : group).setTitle(flat ? `LINVAU: ${title}` : title.charAt(0).toUpperCase() + title.slice(1)).setIcon(icon).onClick(fn);
				if (warning) i.setWarning(true);
			});
		const info = (text: string) => { if (!flat) target.addItem((i) => i.setSection("info").setTitle(text).setIcon("info").setDisabled(true)); };

		if (this.askStatus?.available) add("publish", "review before publishing (AI)…", "sparkles", () => void this.openAsk(file));
		if (!rec) {
			add("publish", "publish note", "radio", () => void this.publish(file));
			add("panel", "open panel", "activity", () => void this.openLogView());
			return;
		}
		info(`Updated ${ago(rec.lastSyncAt)}${rec.protected ? " · password" : ""}`);

		if (rec.state === "CONFLICT") {
			add("publish", "resolve conflict…", "git-compare", () => this.openConflict(file));
			add("share", "copy link", "link", () => void this.copyLink(rec));
		} else if (rec.state === "ORPHAN") {
			add("link", "resume link", "play", () => void this.resume(file));
		} else if (rec.state === "SUSPENDED") {
			add("share", "copy link", "link", () => void this.copyLink(rec));
			add("share", "QR code…", "qr-code", () => this.showQr(file));
			add("link", "resume link", "play", () => void this.resume(file));
		} else {
			if (rec.mode === "REVIEW") {
				add("publish", `publish revision…${rec.pendingVersion ? ` (v${rec.pendingVersion})` : ""}`, "send", () => void this.openReview(file));
				if (rec.pendingVersion) add("publish", "discard pending changes…", "undo-2", () => this.confirmDiscard(file));
				add("publish", "switch to Live mode", "radio", () => void this.setMode(file, "LIVE"));
				add("publish", "version history…", "history", () => void this.openHistory(file));
				add("publish", "reader theme…", "palette", () => void this.openThemes(file));
			} else {
				add("publish", "publish now", "refresh-cw", () => void this.publish(file));
				add("publish", "version history…", "history", () => void this.openHistory(file));
				add("publish", "reader theme…", "palette", () => void this.openThemes(file));
				add("publish", "switch to Review mode", "eye", () => void this.setMode(file, "REVIEW"));
			}
			const n = rec.pendingEmbeds?.length ?? 0;
			add("publish", `embedded content and links…${n ? ` (${n} pending)` : ""}`, "layers", () => void this.openEmbeds(file));
			add("share", "open link", "external-link", () => this.openLink(rec));
			add("share", "copy link", "link", () => void this.copyLink(rec));
			add("share", "QR code…", "qr-code", () => this.showQr(file));
			add("link", "pause link", "pause", () => void this.suspend(file));
		}
		if (rec.state !== "CONFLICT") {
			add("access", rec.protected ? "change password…" : "protect with a password…", "lock", () => this.openPassword(file));
			if (rec.protected) add("access", "remove password…", "unlock", () => this.confirmRemovePassword(file));
			add("access", "schedule…", "calendar-clock", () => this.openSchedule(file));
		}
		add("link", "regenerate link…", "rotate-ccw", () => this.confirmRegenerate(file));
		add("link", "unpublish…", "x-circle", () => this.confirmUnpublish(file), true);
		if (this.plan?.plan === "free" && this.plan.enforced) add("pro", "go Pro…", "crown", () => void this.openUpgrade());
		add("panel", "open panel", "activity", () => void this.openLogView());
	}

	async publish(file: TFile) {
		if (!(await this.ensureConnected("Publishing needs a free LINVAU account."))) return;
		const existing = this.data.notes[file.path];
		if (existing && existing.state !== "ORPHAN") {
			if (existing.state === "SUSPENDED") {
				new Notice("LINVAU: this link is paused. Use “Resume link” first.");
				return;
			}
			this.sync.markDirty(file.path, "manual");
			await this.sync.flush(file.path);
			await this.copyLink(existing);
			return;
		}
		// The note may already be published from another device: offer its link instead of a second one.
		const remote = await this.findRemote(file.path);
		if (remote) {
			new ChoiceModal(this.app, "This note already has a link", [
				`It was published from another device of your account (version ${remote.version}${remote.state === "SUSPENDED" ? ", paused" : ""}).`,
				"Use the same link so readers keep a single address and this device updates it too.",
			], [
				{ label: "Create a new link", run: () => void this.publishNew(file) },
				{ label: "Use the existing link", cta: true, run: () => void this.adoptAndPublish(file, remote) },
			]).open();
			return;
		}
		await this.publishNew(file);
	}

	private async publishNew(file: TFile) {
		try {
			// Look at what the note contains before anything leaves the device.
			const scan = await this.builder.build(file, this.buildOptions({}));
			if (scan.assets.length || scan.pendingEmbeds.length || scan.linkedNotes.length || scan.panel.length || scan.skipped.length) {
				new EmbedsModal(this.app, this, file, { assetsEnabled: true, approvedEmbeds: [], approvedLinks: [] }, "publish",
					(choice) => void this.createAndPublish(file, choice)).open();
			} else {
				await this.createAndPublish(file, { assetsEnabled: true, approvedEmbeds: [], approvedLinks: [] });
			}
		} catch (e) {
			this.logger.error(`publish failed: ${errMsg(e)}`);
			new Notice(`LINVAU: ${errMsg(e)}`);
		}
	}

	private async createAndPublish(file: TFile, choice: { assetsEnabled: boolean; approvedEmbeds: string[]; approvedLinks: string[] }) {
		try {
			// Too large (P-10): say so before creating a link that could never show the note.
			const preview = await this.builder.build(file, this.buildOptions(choice));
			if (preview.bytes > MAX_NOTE_BYTES) {
				const msg = `“${file.basename}” is ${Math.round(preview.bytes / 1024)} KB; the limit is ${MAX_NOTE_BYTES / 1024} KB (about 200 pages). Split it into several notes to publish it.`;
				this.logger.warn(`not published, too large: ${file.path} (${Math.round(preview.bytes / 1024)} KB)`);
				new Notice(`LINVAU: ${msg}`, 12_000);
				return;
			}
			const tooHeavy = assetsOverLimit(preview.assets);
			if (tooHeavy) {
				this.logger.warn(`not published, attachments too large: ${file.path}`);
				new Notice(`LINVAU: ${tooHeavy}`, 15_000);
				return;
			}
			const created = await this.api.createNote(file.path, file.basename);
			const rec: NoteRecord = {
				noteId: created.noteId, shareId: created.shareId, url: created.url, path: file.path,
				state: "PUBLISHING", version: 0, hash: null, lastSyncAt: null,
				assetsEnabled: choice.assetsEnabled, approvedEmbeds: choice.approvedEmbeds, approvedLinks: choice.approvedLinks,
				// Embeds the author just saw in the dialog and left unchecked need no second notice.
				pendingEmbeds: preview.pendingEmbeds,
				// The dialog already listed what stays out.
				skippedSig: leftOutFiles(preview.skipped).join(" | "),
				leftOut: leftOutFiles(preview.skipped),
			};
			this.data.notes[file.path] = rec;
			await this.saveState();
			this.logger.info(`published new note: ${file.path}`);
			this.sync.markDirty(file.path, "publish");
			await this.sync.flush(file.path);
			await this.copyLink(rec);
		} catch (e) {
			if (this.handlePlanLimit(e)) return;
			this.logger.error(`publish failed: ${errMsg(e)}`);
			new Notice(`LINVAU: ${errMsg(e)}`);
		}
	}

	/** Review what a published note brings along: attachments, embedded notes, side panel. */
	openEmbeds(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		new EmbedsModal(this.app, this, file,
			{ assetsEnabled: rec.assetsEnabled !== false, approvedEmbeds: rec.approvedEmbeds ?? [], approvedLinks: rec.approvedLinks ?? [] }, "manage",
			(choice) => {
				// Turning a link off does not take its address back from anyone who already has it.
				const turnedOff = (rec.approvedLinks ?? []).filter((p) => {
					const target = this.data.notes[p];
					return !choice.approvedLinks.includes(p) && !!target && target.state !== "SUSPENDED";
				});
				if (turnedOff.length) {
					const names = turnedOff.map((p) => `“${p.split("/").pop()!.replace(/\.md$/, "")}”`).join(", ");
					const one = turnedOff.length === 1;
					new Notice(`LINVAU: readers of this note no longer get a link to ${names}. ${one ? "That note is" : "Those notes are"} still published: anyone who already has the address can open ${one ? "it" : "them"}. To cut access, pause ${one ? "it" : "them"} or replace the link.`, 15_000);
				}
				rec.assetsEnabled = choice.assetsEnabled;
				rec.approvedEmbeds = choice.approvedEmbeds;
				rec.approvedLinks = choice.approvedLinks;
				this.linkSigs.delete(file.path);
				this.logger.info(`embedded content updated (${choice.approvedEmbeds.length} note(s) approved, attachments ${choice.assetsEnabled ? "on" : "off"}): ${file.path}`);
				void this.saveState();
				this.sync.markDirty(file.path, "embeds");
				void this.sync.flush(file.path);
			}).open();
	}

	async copyLink(rec: NoteRecord | undefined) {
		if (!rec) return;
		try {
			await navigator.clipboard.writeText(rec.url);
			new Notice(`LINVAU: link copied — v${rec.version}, ${rec.state.toLowerCase()}${rec.protected ? ", password-protected" : ""}`);
		} catch {
			new Notice(`LINVAU link: ${rec.url}`, 10_000);
		}
	}

	async suspend(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			const t0 = Date.now();
			await this.api.suspend(rec.noteId);
			this.sync.cancel(file.path);
			rec.state = "SUSPENDED";
			await this.saveState();
			this.logger.info(`link paused in ${fmtMs(Date.now() - t0)} (server ack): ${file.path}`);
			new Notice("LINVAU: link paused. Readers now see “paused by the author”.");
		} catch (e) {
			new Notice(`LINVAU: ${errMsg(e)}`);
		}
		this.refreshUi();
	}

	async resume(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			await this.api.resume(rec.noteId);
			rec.state = "ACTIVE";
			delete rec.autoPaused;
			await this.saveState();
			this.logger.info(`link resumed: ${file.path}`);
			this.sync.markDirty(file.path, "resume");
			await this.sync.flush(file.path);
			new Notice("LINVAU: link active again (same link and QR).");
		} catch (e) {
			if (!this.handlePlanLimit(e)) new Notice(`LINVAU: ${errMsg(e)}`);
		}
		this.refreshUi();
	}

	// ─────────────────────────────── Review mode and QR (plugin 0.3.0, API 0.5.0)

	showQr(file: TFile) {
		const rec = this.data.notes[file.path];
		if (rec) new QrModal(this.app, file.basename, file.path, rec.url).open();
	}

	async setMode(file: TFile, mode: "LIVE" | "REVIEW", pending?: "publish" | "discard") {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		if (mode === "LIVE" && !pending && rec.mode === "REVIEW") {
			// Upload the last save first, so the choice is about the real pending text.
			if (this.sync.isDirty(file.path) || this.sync.isInFlight(file.path)) await this.sync.flush(file.path);
			if (rec.pendingVersion) {
				new ChoiceModal(this.app, "Switch to Live mode?", [
					`Version ${rec.pendingVersion} is waiting for review. Readers still see version ${rec.version}.`,
					"In Live mode every save is published right away.",
				], [
					{ label: "Discard and switch", warning: true, run: () => void this.setMode(file, "LIVE", "discard") },
					{ label: `Publish v${rec.pendingVersion} and switch`, cta: true, run: () => void this.setMode(file, "LIVE", "publish") },
				]).open();
				return;
			}
		}
		try {
			const res = await this.api.setMode(rec.noteId, mode, pending);
			rec.mode = mode;
			if (mode === "LIVE") {
				if (res.published) rec.version = res.published.version;
				rec.pendingVersion = null;
			}
			await this.saveState();
			this.logger.info(`mode ${mode.toLowerCase()}${res.published ? ` (published v${res.published.version})` : pending === "discard" ? " (pending changes discarded)" : ""}: ${file.path}`);
			new Notice(mode === "REVIEW"
				? "LINVAU: Review mode. Your saves wait as a pending version; readers see it only after “Publish revision”."
				: `LINVAU: Live mode. Every save is published right away.${res.published ? ` Version ${res.published.version} is live.` : ""}`);
			if (mode === "LIVE") {
				// Anything edited after the discarded or published version goes live now.
				this.sync.markDirty(file.path, "live mode");
				this.sync.schedule(file.path, 0);
			}
		} catch (e) {
			new Notice(e instanceof ApiError && e.status === 404 && !e.code
				? "LINVAU: the server does not support Review mode yet (needs API 0.5.0)."
				: `LINVAU: ${errMsg(e)}`);
		}
		this.refreshUi();
	}

	async openReview(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			if (this.sync.isDirty(file.path) || this.sync.isInFlight(file.path)) await this.sync.flush(file.path);
			const info = await this.api.review(rec.noteId);
			rec.pendingVersion = info.pending?.version ?? null;
			if (!info.pending) {
				new Notice(`LINVAU: nothing to publish. Readers already see your latest version (v${rec.version}).`);
				this.refreshUi();
				return;
			}
			new ReviewModal(this.app, file.basename, info, {
				publish: async () => {
					try {
						const res = await this.api.publishRevision(rec.noteId, info.pending!.hash);
						rec.version = res.version;
						rec.pendingVersion = null;
						rec.lastSyncAt = Date.now();
						await this.saveState();
						this.logger.info(`revision published: v${res.version} live: ${file.path}`);
						new Notice(`LINVAU: version ${res.version} published. Readers with the page open see it within seconds.`);
						this.refreshUi();
						return true;
					} catch (e) {
						if (e instanceof ApiError && e.code === "pending_changed") {
							new Notice("LINVAU: the note changed while you were reviewing it. Showing the new changes.");
							window.setTimeout(() => void this.openReview(file), 300);
							return true;
						}
						new Notice(`LINVAU: ${errMsg(e)}`);
						return false;
					}
				},
				discard: () => this.confirmDiscard(file),
			}).open();
		} catch (e) {
			new Notice(e instanceof ApiError && e.status === 404 && !e.code
				? "LINVAU: the server does not support Review mode yet (needs API 0.5.0)."
				: `LINVAU: ${errMsg(e)}`);
		}
	}

	/** Version history (API 0.23.0). Restoring never touches the file in the vault: only the published copy changes. */
	/** Reader theme of a note (API 0.25.0, Pro): opens the picker; the choice is a setting of the note, not a new version. */
	async openThemes(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			const catalog = await this.api.themes();
			new ThemeModal(this.app, file.basename, catalog, rec.theme ?? null, async (theme) => {
				try {
					await this.api.setTheme(rec.noteId, theme);
					rec.theme = theme;
					await this.saveState();
					const name = theme ? catalog.themes.find((t) => t.id === theme)?.names.en ?? theme : "My own style";
					this.logger.info(`reader theme ${theme ?? "default"}: ${file.path}`);
					new Notice(`LINVAU: theme \u201c${name}\u201d applied. Readers see it within seconds.`);
					this.refreshUi();
					return true;
				} catch (e) {
					new Notice(e instanceof ApiError && e.code === "pro_only" ? "LINVAU: themes are a Pro feature."
						: e instanceof ApiError && e.status === 404 && !e.code ? "LINVAU: the server does not support themes yet (needs API 0.25.0)."
						: `LINVAU: ${errMsg(e)}`);
					return false;
				}
			}).open();
		} catch (e) {
			new Notice(e instanceof ApiError && e.status === 404 && !e.code
				? "LINVAU: the server does not support themes yet (needs API 0.25.0)."
				: `LINVAU: ${errMsg(e)}`);
		}
	}

	async openHistory(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			if (this.sync.isDirty(file.path) || this.sync.isInFlight(file.path)) await this.sync.flush(file.path);
			const list = await this.api.versions(rec.noteId);
			new HistoryModal(this.app, file.basename, list, rec.mode === "REVIEW", {
				text: async (n) => {
					try { return (await this.api.versionText(rec.noteId, n)).markdown; }
					catch (e) { new Notice(`LINVAU: ${errMsg(e)}`); return null; }
				},
				restore: async (n) => {
					try {
						const res = await this.api.restoreVersion(rec.noteId, n);
						if (res.pending) rec.pendingVersion = res.pending.version;
						else rec.pendingVersion = null;
						// The published copy moved on; keep the device in step so its next save is not seen as a conflict.
						if (!res.pending || res.unchanged) rec.version = res.version;
						rec.lastSyncAt = Date.now();
						await this.saveState();
						this.logger.info(`restored v${n}${res.pending ? ` as pending v${res.pending.version}` : ` as v${res.version}`}: ${file.path}`);
						new Notice(res.unchanged ? `LINVAU: v${n} is already what readers see.`
							: res.pending ? `LINVAU: v${n} restored as a pending change. Publish it from \u201cpublish revision\u201d.`
							: `LINVAU: v${n} restored as version ${res.version}. Your note in Obsidian is unchanged; your next edit publishes your local text.`);
						this.refreshUi();
						return true;
					} catch (e) {
						new Notice(e instanceof ApiError && e.code === "assets_missing"
							? "LINVAU: some attachments of that version no longer exist, so it cannot be restored."
							: e instanceof ApiError && e.status === 404 && !e.code
								? "LINVAU: the server does not support version history yet (needs API 0.23.0)."
								: `LINVAU: ${errMsg(e)}`);
						return false;
					}
				},
			}).open();
		} catch (e) {
			new Notice(e instanceof ApiError && e.status === 404 && !e.code
				? "LINVAU: the server does not support version history yet (needs API 0.23.0)."
				: `LINVAU: ${errMsg(e)}`);
		}
	}

	confirmDiscard(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		this.confirm("Discard pending changes?",
			`Readers keep version ${rec.version}. Your note in Obsidian is not changed: your next edit creates a new pending version.`,
			"Discard", () => void this.discardPending(file));
	}

	async discardPending(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			await this.api.discardPending(rec.noteId);
			rec.pendingVersion = null;
			await this.saveState();
			this.logger.info(`pending changes discarded (readers keep v${rec.version}): ${file.path}`);
			new Notice("LINVAU: pending changes discarded.");
		} catch (e) {
			new Notice(`LINVAU: ${errMsg(e)}`);
		}
		this.refreshUi();
	}

	openSchedule(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		// Free accounts can still remove dates set while they were on Pro.
		if (this.plan?.plan === "free" && this.plan.enforced && !rec.publishAt && !rec.unpublishAt) {
			new Notice("LINVAU: scheduling is a Pro feature.");
			void this.openUpgrade();
			return;
		}
		new ScheduleModal(this.app, file.basename, { publishAt: rec.publishAt ?? null, unpublishAt: rec.unpublishAt ?? null }, async (publishAt, unpublishAt) => {
			try {
				const s = await this.api.setSchedule(rec.noteId, publishAt, unpublishAt);
				rec.publishAt = s.publishAt;
				rec.unpublishAt = s.unpublishAt;
				await this.saveState();
				this.logger.info(`schedule: opens ${s.publishAt ?? "now"}, closes ${s.unpublishAt ?? "never"}: ${file.path}`);
				new Notice(s.publishAt || s.unpublishAt ? "LINVAU: schedule saved." : "LINVAU: dates removed. The link is not scheduled.");
				this.refreshUi();
				return null;
			} catch (e) {
				if (e instanceof ApiError && e.status === 404 && e.code === undefined) return "The server does not support scheduling yet (needs API 0.30.0).";
				return errMsg(e);
			}
		}).open();
	}

	openPassword(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		new PasswordModal(this.app, file.basename, !!rec.protected, async (password) => {
			try {
				await this.api.setPassword(rec.noteId, password);
				const changed = !!rec.protected;
				rec.protected = true;
				await this.saveState();
				this.logger.info(`password ${changed ? "changed" : "set"}: ${file.path}`);
				new Notice(changed
					? "LINVAU: password changed. Readers must enter the new one."
					: "LINVAU: the link now asks for a password. Share it separately from the link.");
				this.refreshUi();
				return true;
			} catch (e) {
				const code = e instanceof ApiError ? e.code : undefined;
				new Notice(code === undefined && e instanceof ApiError && e.status === 404
					? "LINVAU: the server does not support passwords yet (needs API 0.4.0)."
					: `LINVAU: ${errMsg(e)}`);
				return false;
			}
		}).open();
	}

	confirmRemovePassword(file: TFile) {
		this.confirm("Remove the password?",
			"Anyone who has the link will be able to open the note again, without a password.",
			"Remove password", () => void this.removePassword(file));
	}

	async removePassword(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			await this.api.removePassword(rec.noteId);
			rec.protected = false;
			await this.saveState();
			this.logger.info(`password removed: ${file.path}`);
			new Notice("LINVAU: password removed. The link opens for anyone who has it.");
		} catch (e) {
			new Notice(`LINVAU: ${errMsg(e)}`);
		}
		this.refreshUi();
	}

	async regenerate(file: TFile) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			const res = await this.api.regenerate(rec.noteId);
			this.logger.info(`link regenerated (old share id ${rec.shareId} revoked): ${file.path}`);
			rec.shareId = res.shareId;
			rec.url = res.url;
			await this.saveState();
			await this.copyLink(rec);
		} catch (e) {
			new Notice(`LINVAU: ${errMsg(e)}`);
		}
	}

	/** Works by path, so links whose local file was deleted (ORPHAN) can still be removed. */
	async unpublish(file: { path: string }) {
		const rec = this.data.notes[file.path];
		if (!rec) return;
		try {
			await this.api.remove(rec.noteId);
		} catch (e) {
			if (!(e instanceof ApiError && e.status === 404)) {
				new Notice(`LINVAU: ${errMsg(e)}`);
				return;
			}
		}
		this.sync.cancel(file.path);
		delete this.data.notes[file.path];
		await this.saveState();
		this.logger.info(`unpublished: ${file.path}`);
		new Notice("LINVAU: note unpublished.");
		this.refreshUi();
	}

	syncAll() {
		const paths = Object.values(this.data.notes).filter((n) => n.state !== "SUSPENDED" && n.state !== "ORPHAN").map((n) => n.path);
		paths.forEach((p, i) => {
			this.sync.markDirty(p, "sync-all");
			this.sync.schedule(p, 300 * i);
		});
		this.logger.info(`sync all: ${paths.length} note(s) queued`);
	}

	// ─────────────────────────────── Diagnostics (exported manually by the author; no telemetry)

	async copyDiagnostics() {
		const normal = this.data.latencies.filter((s) => !s.cause);
		const delayed = this.data.latencies.filter((s) => s.cause);
		const since = normal.map((s) => s.sinceLastSave);
		const session = normal.map((s) => s.sinceFirstSave);
		const api = this.data.latencies.map((s) => s.api);
		const byCause: Record<string, { count: number; max: number }> = {};
		for (const d of delayed) {
			const c = (byCause[d.cause!] ??= { count: 0, max: 0 });
			c.count++;
			c.max = Math.max(c.max, d.sinceLastSave);
		}
		const diag = {
			generatedAt: new Date().toISOString(),
			plugin: this.manifest.version,
			platform: this.platformName(),
			online: navigator.onLine,
			settings: {
				apiBase: this.apiBase(), customApi: !!this.data.settings.apiBase, debounceSeconds: this.data.settings.debounceSeconds,
				maxWaitSeconds: this.data.settings.maxWaitSeconds, connected: this.session.connected,
			},
			latency: {
				samples: since.length,
				afterLastSaveP50: percentile(since, 50), afterLastSaveP95: percentile(since, 95), afterLastSaveMax: since.length ? Math.max(...since) : null,
				sessionP95: percentile(session, 95),
				delayedByCause: byCause,
				apiP50: percentile(api, 50), apiP95: percentile(api, 95),
			},
			notes: Object.values(this.data.notes).map((n) => ({
				path: n.path, state: n.state, version: n.version, lastSync: ago(n.lastSyncAt), lastError: n.lastError ?? null,
				attachments: n.assetsEnabled !== false, approvedEmbeds: n.approvedEmbeds?.length ?? 0, pendingEmbeds: n.pendingEmbeds?.length ?? 0,
			})),
			log: this.logger.entries.slice(-200).map((e) => `${new Date(e.ts).toISOString()} ${e.level.toUpperCase()} ${e.msg}`),
		};
		try {
			await navigator.clipboard.writeText(JSON.stringify(diag, null, 2));
			new Notice("LINVAU: diagnostics copied to clipboard.");
		} catch (e) {
			new Notice(`LINVAU: could not copy (${errMsg(e)})`);
		}
	}

	async clearDiagnostics() {
		this.data.latencies = [];
		this.logger.clear();
		await this.saveState();
	}

	platformName(): string {
		if (Platform.isIosApp) return "iOS";
		if (Platform.isAndroidApp) return "Android";
		if (Platform.isMacOS) return "macOS";
		if (Platform.isWin) return "Windows";
		if (Platform.isLinux) return "Linux";
		return "unknown";
	}

	// ─────────────────────────────── UI

	/**
	 * Keeps the sync panel available in the right sidebar without opening it. On phones the
	 * sidebar's view list is the main way to reach it, and a view only appears there once it exists.
	 */
	private async ensureLogView() {
		// When the plugin is updated or re-enabled, a panel saved in the workspace takes a moment to
		// come back. Checking too early would not see it and would add a second one.
		await new Promise((r) => window.setTimeout(r, 2000));
		const leaves = this.app.workspace.getLeavesOfType(LOG_VIEW_TYPE);
		leaves.slice(1).forEach((l) => l.detach());   // also cleans up duplicates left by 0.1.1
		if (leaves.length) return;
		const leaf = this.app.workspace.getRightLeaf(false);
		if (leaf) await leaf.setViewState({ type: LOG_VIEW_TYPE, active: false });
	}

	async openLogView() {
		const existing = this.app.workspace.getLeavesOfType(LOG_VIEW_TYPE)[0];
		if (existing) {
			void this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: LOG_VIEW_TYPE, active: true });
		void this.app.workspace.revealLeaf(leaf);
	}

	refreshUi() {
		if (this.uiQueued) return;
		this.uiQueued = true;
		window.setTimeout(() => {
			this.uiQueued = false;
			this.updateStatusBar();
			for (const leaf of this.app.workspace.getLeavesOfType(LOG_VIEW_TYPE)) {
				(leaf.view as LinvauLogView).requestRender?.();
			}
		}, 100);
	}

	/** PRD principle P8: the author always knows which version is live. */
	private updateStatusBar() {
		if (!this.statusEl) return;
		const f = this.app.workspace.getActiveFile();
		const rec = f ? this.data.notes[f.path] : undefined;
		if (!f || !rec) {
			this.statusEl.setText("");
			this.statusEl.toggle(false);
			return;
		}
		this.statusEl.toggle(true);
		let text: string;
		if (!this.session.connected) text = `LINVAU · not connected · v${rec.version} live`;
		else if (this.sync.isInFlight(f.path)) text = "LINVAU · publishing…";
		else if (rec.state === "SUSPENDED") text = `LINVAU · paused · v${rec.version}`;
		else if (this.pendingDeletes.has(f.path)) text = "LINVAU · file removed · waiting before pausing";
		else if (rec.state === "ORPHAN") text = "LINVAU · file was deleted · link paused";
		else if (rec.state === "CONFLICT") text = "LINVAU · conflict · choose which version stays";
		else if (rec.conflictSince) text = `LINVAU · waiting for the vault sync (v${rec.serverVersion} from another device)`;
		else if (rec.state === "ERROR") text = `LINVAU · error · v${rec.version} live`;
		else if (rec.mode === "REVIEW") text = `LINVAU · v${rec.version} live · review${this.sync.isDirty(f.path) ? " · saving changes" : rec.pendingVersion ? ` · v${rec.pendingVersion} pending` : " · up to date"}`;
		else if (this.sync.isDirty(f.path)) text = `LINVAU · v${rec.version} live · changes pending`;
		else text = `LINVAU · v${rec.version} · ${ago(rec.lastSyncAt)}`;
		const pending = rec.pendingEmbeds?.length ?? 0;
		if (pending && rec.state !== "ORPHAN") text += ` · ${pending} embed${pending > 1 ? "s" : ""} pending`;
		this.statusEl.setText(text);
		this.statusEl.setAttr("aria-label", rec.lastError ?? rec.url);
	}
}
