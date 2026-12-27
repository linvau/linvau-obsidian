import { Notice, Platform, TFile } from "obsidian";
import type LinvauPlugin from "./main";
import { ApiError, isAuthLost } from "./api";
import { errMsg, fmtMs } from "./util";
import { MAX_ASSETS_PER_NOTE, MAX_NOTE_BYTES, type NoteRecord } from "./types";
import { assetsOverLimit } from "./content";

/** Obsidian's "Strict line breaks" option (Settings → Editor). Off by default: a single newline then shows as a line break. */
function strictLineBreaks(app: unknown): boolean {
	try {
		const v = (app as { vault?: { getConfig?: (k: string) => unknown } }).vault?.getConfig?.("strictLineBreaks");
		return v === true;
	} catch { return false; }
}

const RETRY_DELAYS_MS = [5_000, 15_000, 60_000];

/**
 * Per-note debounced sync.
 * - Every save of a published note marks it dirty and (re)starts its debounce timer.
 * - On flush, the content is hashed; if the hash equals the last published one, nothing is sent.
 * - One request in flight per note; edits during a request trigger a follow-up flush.
 * - Offline: the note stays dirty and is flushed on the window "online" event.
 */
export class SyncEngine {
	private timers = new Map<string, number>();
	private dirtySince = new Map<string, number>();
	private inFlight = new Set<string>();
	private rerun = new Set<string>();
	private retries = new Map<string, number>();
	/** Saves that happen while a request is in flight start a new latency window. */
	private dirtyDuringFlight = new Map<string, number>();
	/** Time of the most recent save — the SLA is measured from here ("I stopped editing" → readers see it). */
	private lastSave = new Map<string, number>();
	/** Notes whose next publish was delayed by something other than the debounce. */
	private delayCause = new Map<string, "offline" | "retry" | "reconcile" | "background" | "upload">();

	constructor(private plugin: LinvauPlugin) {}

	isDirty(path: string) { return this.dirtySince.has(path); }
	isInFlight(path: string) { return this.inFlight.has(path); }
	pendingCount() { return this.dirtySince.size; }

	markDirty(path: string, reason: string) {
		const rec = this.plugin.data.notes[path];
		if (!rec || rec.state === "SUSPENDED" || rec.state === "ORPHAN") return;
		const now = Date.now();
		this.lastSave.set(path, now);
		if (reason === "reconcile") this.delayCause.set(path, "reconcile");
		if (this.inFlight.has(path) && !this.dirtyDuringFlight.has(path)) {
			this.dirtyDuringFlight.set(path, Date.now());
		} else if (!this.dirtySince.has(path)) {
			this.dirtySince.set(path, Date.now());
			this.plugin.logger.debug(`dirty (${reason}): ${path}`);
		}
		this.schedule(path, this.nextDelay(path, now));
		this.plugin.refreshUi();
	}

	/**
	 * Debounce with a ceiling: wait `debounceSeconds` after the last save, but never let a
	 * continuous editing session go more than `maxWaitSeconds` without publishing.
	 */
	private nextDelay(path: string, now: number): number {
		const { debounceSeconds, maxWaitSeconds } = this.plugin.data.settings;
		const debounce = debounceSeconds * 1000;
		// Mobile systems suspend the app shortly after it goes to the background, so a debounce
		// timer would not fire until the author comes back. Publish right away instead.
		if (Platform.isMobile && activeDocument.visibilityState === "hidden") return 0;
		// While a request is in flight, the ceiling belongs to the session being published: just debounce.
		if (this.inFlight.has(path)) return debounce;
		const first = this.dirtySince.get(path) ?? now;
		const ceiling = first + maxWaitSeconds * 1000 - now;
		return Math.max(0, Math.min(debounce, ceiling));
	}

	schedule(path: string, delayMs: number) {
		const t = this.timers.get(path);
		if (t !== undefined) window.clearTimeout(t);
		this.timers.set(path, window.setTimeout(() => {
			this.timers.delete(path);
			void this.flush(path);
		}, delayMs));
	}

	cancel(path: string) {
		const t = this.timers.get(path);
		if (t !== undefined) window.clearTimeout(t);
		this.timers.delete(path);
		this.dirtySince.delete(path);
		this.retries.delete(path);
		this.rerun.delete(path);
		this.dirtyDuringFlight.delete(path);
		this.lastSave.delete(path);
		this.delayCause.delete(path);
	}

	rename(oldPath: string, newPath: string) {
		const since = this.dirtySince.get(oldPath);
		const saved = this.lastSave.get(oldPath);
		this.cancel(oldPath);
		if (saved !== undefined) this.lastSave.set(newPath, saved);
		if (since !== undefined) {
			this.dirtySince.set(newPath, since);
			this.schedule(newPath, this.plugin.data.settings.debounceSeconds * 1000);
		}
	}

	/** App went to the background (mobile): publish pending notes now, before the system suspends us. */
	flushNow(reason: string) {
		const paths = [...this.dirtySince.keys()];
		if (!paths.length) return;
		this.plugin.logger.info(`${reason}: publishing ${paths.length} pending note(s) immediately`);
		paths.forEach((p) => this.schedule(p, 0));
	}

	/** App came back to the foreground: anything still pending was held by the system, not by us. */
	markHeldInBackground() {
		for (const p of this.dirtySince.keys()) if (!this.delayCause.has(p)) this.delayCause.set(p, "background");
	}

	flushAllPending(reason: string) {
		const paths = [...this.dirtySince.keys()];
		if (!paths.length) return;
		this.plugin.logger.info(`${reason}: flushing ${paths.length} pending note(s)`);
		paths.forEach((p, i) => this.schedule(p, 250 * i));
	}

	unload() {
		this.timers.forEach((t) => window.clearTimeout(t));
		this.timers.clear();
	}

	/** Pro link options from the note's properties. Applied when they change; a refusal is reported once per session. */
	private linkNotified = new Set<string>();
	private async applyLink(rec: NoteRecord, link: { slug: string | null; indexable: boolean }) {
		const sig = JSON.stringify(link);
		const wanted = rec.linkSig === undefined ? (link.slug || link.indexable) : sig !== rec.linkSig;
		if (!wanted) return;
		try {
			const body: { slug?: string | null; indexable?: boolean } = {};
			const before = rec.linkSig ? JSON.parse(rec.linkSig) as { slug: string | null; indexable: boolean } : { slug: null, indexable: false };
			if (link.slug !== before.slug) body.slug = link.slug;
			if (link.indexable !== before.indexable) body.indexable = link.indexable;
			if (!Object.keys(body).length) { rec.linkSig = sig; return; }
			await this.plugin.api.setLink(rec.noteId, body);
			rec.linkSig = sig;
			this.linkNotified.delete(rec.noteId);
			const note = await this.plugin.api.getNote(rec.noteId).catch(() => null);
			if (note?.url) rec.url = note.url;
			this.plugin.logger.info(`link options applied (${link.slug ?? "no custom name"}, ${link.indexable ? "indexable" : "not indexed"}): ${rec.path}`);
			new Notice(link.slug ? `LINVAU: custom link ready — ${rec.url}` : "LINVAU: link options updated.");
		} catch (e) {
			const code = e instanceof ApiError ? e.code : "";
			this.plugin.logger.warn(`link options not applied (${errMsg(e)}): ${rec.path}`);
			if (this.linkNotified.has(rec.noteId)) return;
			this.linkNotified.add(rec.noteId);
			new Notice(code === "pro_required"
				? "LINVAU: a custom link name and search indexing are Pro features. Your note stays published with its normal link."
				: `LINVAU: ${errMsg(e)}`, 12_000);
			// Not Pro: try again on the next save. Any other refusal (name taken, invalid) waits for the property to change.
			if (code !== "pro_required") rec.linkSig = sig;
		}
	}

	/** The property linvau-audio, when the author wrote it, sets "Listen" for the note. A refusal is logged once per value. */
	private audioFailed = new Map<string, string>();
	private async applyAudio(rec: NoteRecord, want: boolean | null) {
		if (want === null || want === !!rec.audioEnabled) return;
		if (this.audioFailed.get(rec.noteId) === String(want)) return;
		try {
			await this.plugin.api.setAudio(rec.noteId, want);
			rec.audioEnabled = want;
			this.audioFailed.delete(rec.noteId);
			this.plugin.logger.info(`listen ${want ? "on" : "off"}: ${rec.path}`);
			void this.plugin.refreshAudio();
		} catch (e) {
			this.audioFailed.set(rec.noteId, String(want));
			this.plugin.logger.warn(`listen not applied (${errMsg(e)}): ${rec.path}`);
		}
	}

	private settleDirty(path: string) {
		const next = this.dirtyDuringFlight.get(path);
		this.dirtyDuringFlight.delete(path);
		if (next !== undefined) this.dirtySince.set(path, next);
		else this.dirtySince.delete(path);
	}

	async flush(path: string): Promise<void> {
		const { plugin } = this;
		const rec = plugin.data.notes[path];
		if (!rec || rec.state === "SUSPENDED" || rec.state === "ORPHAN") {
			this.dirtySince.delete(path);
			return;
		}
		// A note linked from another device is published only after an edit on this one (avoids pushing a stale copy).
		if (rec.awaitLocalEdit) { this.dirtySince.delete(path); return; }
		if (this.inFlight.has(path)) {
			this.rerun.add(path);
			return;
		}
		if (!navigator.onLine) {
			this.delayCause.set(path, "offline");
			plugin.logger.warn(`offline — keeping changes pending: ${path}`);
			plugin.refreshUi();
			return;
		}
		const file = plugin.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			this.dirtySince.delete(path);
			return;
		}

		this.inFlight.add(path);
		plugin.refreshUi();
		try {
			const payload = await plugin.buildFor(file, rec);
			// Waiting on a newer version from another device: done as soon as the vault sync brings it here.
			if (rec.conflictSince && !rec.forcePublish && payload.hash === rec.serverHash) {
				plugin.resolveConflict(rec, "synced");
				this.settleDirty(path);
				return;
			}
			if (rec.state === "CONFLICT" && !rec.forcePublish) {
				this.settleDirty(path);
				return;
			}
			await this.applyLink(rec, payload.link);
			await this.applyAudio(rec, payload.audio);
			if (payload.hash === rec.hash && rec.state === "ACTIVE") {
				plugin.logger.debug(`no content change (hash equal), skipped: ${path}`);
				this.settleDirty(path);
				this.delayCause.delete(path);
				return;
			}
			if (payload.bytes > MAX_NOTE_BYTES) {
				throw new ApiError(413, `This note is ${Math.round(payload.bytes / 1024)} KB; the limit is ${MAX_NOTE_BYTES / 1024} KB (about 200 pages). Split it into several notes.`, "note_too_large");
			}
			const t0 = Date.now();
			const savedAt = this.lastSave.get(path) ?? t0;
			const burstStart = this.dirtySince.get(path) ?? savedAt;

			// Too many embedded files: say so now, before uploading dozens of files that could never be published.
			const uniqueAssets = new Set(payload.assets.map((a) => a.hash)).size;
			if (uniqueAssets > MAX_ASSETS_PER_NOTE) {
				throw new ApiError(413, `This note has ${uniqueAssets} embedded files and the most LINVAU publishes per note is ${MAX_ASSETS_PER_NOTE}. Remove some embeds or split the note into two, then save again.`, "too_many_assets");
			}

			const tooHeavy = assetsOverLimit(payload.assets);
			if (tooHeavy) throw new ApiError(413, `${tooHeavy} Readers still see the last published version.`, "assets_too_large");

			// Attachments first: upload only the files the server does not have, then publish the
			// version that refers to them. Readers never see a version with missing images.
			let uploaded = 0;
			if (payload.assets.length) {
				const { missing } = await plugin.api.checkAssets(rec.noteId, payload.assets.map((a) => a.hash));
				for (const h of missing) {
					const ref = payload.assets.find((a) => a.hash === h)!;
					// Rendered diagrams and drawings travel from memory; everything else is read from the vault.
					let data = ref.data;
					if (!data) {
						const f = plugin.app.vault.getAbstractFileByPath(ref.path);
						if (!(f instanceof TFile)) continue;
						data = await plugin.app.vault.readBinary(f);
					}
					await plugin.api.putAsset(rec.noteId, ref.hash, ref.ext, data);
					uploaded += ref.bytes;
				}
				if (uploaded && !this.delayCause.has(path)) this.delayCause.set(path, "upload");
			}

			const res = await plugin.api.publishVersion(rec.noteId, {
				title: payload.title, markdown: payload.markdown, hash: payload.hash,
				assets: payload.assets.map((a) => a.hash), panel: payload.panel, ...(payload.style ? { style: payload.style } : {}), ...(payload.lang ? { lang: payload.lang } : {}),
				baseVersion: rec.version, ...(rec.forcePublish ? { force: true } : {}),
				...(strictLineBreaks(plugin.app) ? { strictBreaks: true } : {}),
			});
			const now = Date.now();
			const api = now - t0;
			const sinceLastSave = now - savedAt;
			const sinceFirstSave = now - burstStart;

			// The record may have been renamed while the request was in flight.
			const current = plugin.data.notes[path] ?? rec;
			current.version = res.version;
			current.hash = payload.hash;
			// Servers before 0.5.0 do not send "pending": the save went live.
			current.pendingVersion = res.pending?.version ?? null;
			current.lastSyncAt = now;
			current.state = "ACTIVE";
			delete current.lastError;
			delete current.conflictSince; delete current.serverVersion; delete current.serverHash; delete current.forcePublish;
			this.settleDirty(path);
			this.retries.delete(path);
			const cause = this.delayCause.get(path);
			this.delayCause.delete(path);

			if (res.unchanged) {
				plugin.logger.info(`server already had this content (v${res.version}${res.pending ? `, pending v${res.pending.version}` : ""}): ${path}`);
			} else if (res.pending) {
				// Review mode: not live, so it does not count for the sync latency metric.
				plugin.logger.info(`pending v${res.pending.version} saved for review (readers still see v${res.version}), API ${fmtMs(api)}: ${path}`);
			} else {
				plugin.recordLatency({ ts: now, sinceLastSave, sinceFirstSave, api, bytes: payload.bytes, ...(cause ? { cause } : {}) });
				const burst = sinceFirstSave - sinceLastSave > 1000 ? ` (editing session ${fmtMs(sinceFirstSave)})` : "";
				const why = cause ? ` [delayed: ${cause}]` : "";
				const files = payload.assets.length
					? `, ${payload.assets.length} attachment(s)${uploaded ? ` (${(uploaded / 1e6).toFixed(1)} MB uploaded)` : ""}`
					: "";
				const side = payload.panel.length ? `, panel ${payload.panel.length}` : "";
				plugin.logger.info(`v${res.version} live — ${fmtMs(sinceLastSave)} after last save${burst}${why}, API ${fmtMs(api)}${files}${side}: ${path}`);
			}
			await plugin.saveState();
		} catch (e) {
			const status = e instanceof ApiError ? e.status : 0;
			// A server-side failure (5xx) is never shown raw: the server's own calm message when it sent one,
			// otherwise a plain sentence. 503 comes from the hosting platform when a publish exceeds its processing limits.
			const serverSide = status >= 500 && !(e instanceof ApiError && e.code === "server_error");
			const msg = status === 503
				? "LINVAU could not process this note just now (it may be very large or complex). It will retry on its own."
				: serverSide ? "LINVAU could not process this note just now. It will retry on its own." : errMsg(e);
			if (e instanceof ApiError && e.code === "server_error") {
				const ref = e.body.ref;
				plugin.logger.warn(`server error ref ${typeof ref === "string" ? ref : "—"}: ${path}`);
			}
			if (e instanceof ApiError && e.code === "newer_version") {
				// Not an error: another device is ahead. Wait for the vault sync instead of overwriting it.
				this.retries.delete(path);
				plugin.onNewerVersion(rec, e);
				await plugin.saveState();
				return;
			}
			// A limit the author has to fix: say it on screen, once until the message changes.
			if (status === 413 && rec.lastError !== msg) plugin.notify(`LINVAU: “${path.split("/").pop()!.replace(/\.md$/, "")}” was not updated. ${msg}`);
			rec.state = "ERROR";
			rec.lastError = msg;
			if (plugin.handlePlanLimit(e)) { this.retries.delete(path); await plugin.saveState(); return; }
			if (isAuthLost(e)) {
				// No session on this device: keep the note pending and wait for the author to connect.
				this.retries.delete(path);
				plugin.logger.warn(`not published, device not connected: ${path}`);
				plugin.onAuthLost((e as ApiError).code);
				await plugin.saveState();
				return;
			}
			const permanent = status === 402 || status === 401 || status === 403 || status === 404 || status === 410 || status === 413;
			const attempt = (this.retries.get(path) ?? 0) + 1;
			if (!permanent && attempt <= RETRY_DELAYS_MS.length) {
				this.retries.set(path, attempt);
				this.delayCause.set(path, "retry");
				const delay = RETRY_DELAYS_MS[attempt - 1];
				plugin.logger.warn(`publish failed (${msg}); retry ${attempt}/${RETRY_DELAYS_MS.length} in ${delay / 1000}s: ${path}`);
				this.schedule(path, delay);
			} else {
				this.retries.delete(path);
				plugin.logger.error(`publish failed, giving up (${msg}): ${path}`);
				plugin.notify(`LINVAU: could not publish “${file.basename}”. ${msg}`);
			}
			await plugin.saveState();
		} finally {
			this.inFlight.delete(path);
			const again = this.rerun.delete(path);
			if (this.dirtyDuringFlight.has(path)) {
				// Failed request with a newer save pending: keep the oldest start time.
				if (!this.dirtySince.has(path)) this.dirtySince.set(path, this.dirtyDuringFlight.get(path)!);
				this.dirtyDuringFlight.delete(path);
			}
			if (again) this.schedule(path, this.nextDelay(path, Date.now()));
			plugin.refreshUi();
		}
	}
}
