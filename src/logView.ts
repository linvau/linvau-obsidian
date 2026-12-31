import { formatsHint } from "./content";
import { ItemView, TFile, WorkspaceLeaf, setIcon, setTooltip } from "obsidian";
import { aiNotice } from "./ai";
import type LinvauPlugin from "./main";
import { LOGO_FOR_DARK, LOGO_FOR_LIGHT } from "./brandLogo";
import { scheduleState, type NoteRecord } from "./types";
import { ago, fmtMs, percentile } from "./util";

export const LOG_VIEW_TYPE = "linvau-log";

const SLA_SYNC_P95_MS = 15_000;

interface ButtonSpec {
	label: string;
	icon: string;
	/** What the button does, in a sentence. Shown as a tooltip on hover. */
	tip: string;
	onClick: () => void | Promise<void>;
	cls?: string;
}

/**
 * LINVAU panel: the account and plan, the actions of the open note, AI tools, the notes published from this vault and
 * from other devices, and (folded away) the sync metrics and the event log. DOM API only, no innerHTML; theme variables only.
 */
export class LinvauLogView extends ItemView {
	private off: (() => void) | null = null;
	private pending = false;

	constructor(leaf: WorkspaceLeaf, private plugin: LinvauPlugin) {
		super(leaf);
	}

	getViewType() { return LOG_VIEW_TYPE; }
	getDisplayText() { return "LINVAU"; }
	getIcon() { return "radio"; }

	onOpen(): Promise<void> {
		this.off = this.plugin.logger.onChange(() => this.requestRender());
		this.registerInterval(window.setInterval(() => this.requestRender(), 30_000));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.requestRender()));
		this.render();
		if (this.plugin.session.connected) void this.plugin.refreshPlan(); // the panel shows the plan, so make sure it is current
		return Promise.resolve();
	}

	onClose(): Promise<void> {
		this.off?.();
		return Promise.resolve();
	}

	requestRender() {
		if (this.pending) return;
		this.pending = true;
		window.setTimeout(() => {
			this.pending = false;
			this.render();
		}, 200);
	}

	// ───────────────────────────── building blocks

	private button(parent: HTMLElement, s: ButtonSpec): HTMLButtonElement {
		const b = parent.createEl("button", { cls: `linvau-btn${s.cls ? ` ${s.cls}` : ""}`, attr: { "aria-label": s.label } });
		setIcon(b.createSpan({ cls: "linvau-btn-icon" }), s.icon);
		b.createSpan({ text: s.label });
		setTooltip(b, s.tip, { delay: 300 });
		b.addEventListener("click", () => {
			b.disabled = true;
			void (async () => {
				try { await s.onClick(); } finally { b.disabled = false; }
			})();
		});
		return b;
	}

	/** An on/off switch with a label. `tone` colours it when on (review mode uses orange). */
	private toggle(parent: HTMLElement, o: { label: string; icon: string; tip: string; on: boolean; tone?: "review"; disabled?: boolean; onClick: () => void | Promise<void> }): HTMLButtonElement {
		const b = parent.createEl("button", {
			cls: `linvau-btn linvau-toggle${o.tone ? ` is-${o.tone}` : ""}${o.on ? " is-on" : ""}`,
			attr: { role: "switch", "aria-checked": String(o.on), "aria-label": o.label },
		});
		setIcon(b.createSpan({ cls: "linvau-btn-icon" }), o.icon);
		b.createSpan({ cls: "linvau-toggle-label", text: o.label });
		b.createSpan({ cls: "linvau-switch" });
		b.disabled = !!o.disabled;
		setTooltip(b, o.tip, { delay: 300 });
		b.addEventListener("click", () => {
			b.disabled = true;
			void (async () => {
				try { await o.onClick(); } finally { b.disabled = !!o.disabled; }
			})();
		});
		return b;
	}

	private section(parent: HTMLElement, icon: string, title: string, tip?: string): HTMLElement {
		const head = parent.createDiv({ cls: "linvau-sec-head" });
		setIcon(head.createSpan({ cls: "linvau-sec-icon" }), icon);
		head.createEl("h4", { text: title });
		if (tip) {
			const info = head.createSpan({ cls: "linvau-sec-info", attr: { tabindex: "0", "aria-label": tip } });
			setIcon(info, "info");
			setTooltip(info, tip, { delay: 200 });
		}
		head.createDiv({ cls: "linvau-sec-line" });
		return head;
	}

	private badge(parent: HTMLElement, state: string, icon?: string): HTMLElement {
		const el = parent.createSpan({ cls: `linvau-badge state-${state.toLowerCase()}` });
		if (icon) setIcon(el.createSpan({ cls: "linvau-badge-icon" }), icon);
		el.createSpan({ text: state });
		return el;
	}

	private stateOf(n: NoteRecord): string {
		const { plugin } = this;
		return plugin.sync.isInFlight(n.path) ? "PUBLISHING" : plugin.sync.isDirty(n.path) && n.state === "ACTIVE" ? "PENDING" : n.state;
	}

	// ───────────────────────────── sections

	private renderAccount(root: HTMLElement) {
		const { plugin } = this;
		const logo = root.createDiv({ cls: "linvau-logo" });
		logo.createEl("img", { cls: "linvau-logo-light", attr: { src: LOGO_FOR_LIGHT, alt: "Linvau.com" } });
		logo.createEl("img", { cls: "linvau-logo-dark", attr: { src: LOGO_FOR_DARK, alt: "" } });

		const acct = root.createDiv({ cls: `linvau-account ${plugin.session.connected ? "is-ok" : "is-bad"}` });
		if (!plugin.session.connected) {
			acct.createSpan({ text: "Not connected. Edits are not published." });
			this.button(acct, { label: "Connect", icon: "log-in", tip: "Sign in with your email to publish notes.", cls: "mod-cta", onClick: () => { void plugin.ensureConnected(); } });
			return;
		}
		setIcon(acct.createSpan({ cls: "linvau-account-icon" }), "user");
		const who = acct.createDiv({ cls: "linvau-account-who" });
		who.createDiv({ cls: "linvau-muted", text: "Connected as" });
		who.createDiv({ cls: "linvau-account-email", text: plugin.session.email ?? "" });
		const portal = who.createEl("a", { cls: "linvau-portal-link", text: "Open web portal", href: "#" });
		setIcon(portal.createSpan(), "external-link");
		setTooltip(portal, "Custom domain, audio, credits, billing and account, in your browser.", { delay: 300 });
		portal.addEventListener("click", (e) => { e.preventDefault(); plugin.openWebPortal(); });
		const b = plugin.plan;
		if (b && b.plan !== "pilot") acct.createSpan({ cls: `linvau-plan${b.plan === "pro" ? " is-pro" : ""}`, text: b.plan === "pro" ? "PRO" : "FREE" });

		if (!b) return;
		if (b.plan === "free" && b.enforced) {
			const up = root.createDiv({ cls: "linvau-upsell" });
			up.createSpan({ text: `${b.usage.activeNotes} of ${b.limit ?? "∞"} active notes on the Free plan.` });
			this.button(up, { label: "Go Pro", icon: "crown", tip: "Unlimited active notes, your own domain and custom link names. The payment page opens in your browser.", cls: "mod-cta", onClick: () => plugin.openUpgrade() });
		} else if (b.plan === "pro" && b.currentPeriodEnd) {
			const d = new Date(b.currentPeriodEnd).toLocaleDateString();
			root.createDiv({ cls: "linvau-muted linvau-plan-note", text: b.cancelAtPeriodEnd ? `Pro ends on ${d}.` : `Pro renews on ${d}.` });
		}
	}

	private renderCurrentNote(root: HTMLElement, file: TFile | null) {
		const { plugin } = this;
		this.section(root, "file-text", "Current note");
		const card = root.createDiv({ cls: "linvau-card" });
		if (!file || file.extension !== "md") {
			card.createDiv({ cls: "linvau-muted", text: "Open a note to see its options." });
			return;
		}
		const rec = plugin.data.notes[file.path];
		if (!rec) {
			card.createDiv({ cls: "linvau-card-title", text: file.path });
			card.createDiv({ cls: "linvau-muted", text: "This note is not published." });
			const row = card.createDiv({ cls: "linvau-actions" });
			this.button(row, { label: "Publish note", icon: "upload", tip: "Publishes this note and creates its public link. You can pause or unpublish it at any time.", cls: "mod-cta", onClick: () => plugin.publish(file) });
			return;
		}

		const state = this.stateOf(rec);
		const review = rec.mode === "REVIEW";
		card.createDiv({ cls: "linvau-card-title", text: file.path });
		const meta = card.createDiv({ cls: "linvau-card-meta" });
		const due = state === "ACTIVE" ? scheduleState(rec) : null;
		this.badge(meta, due ?? (state === "ACTIVE" ? "LIVE" : state), due ? "calendar-clock" : state === "ACTIVE" ? "radio" : state === "SUSPENDED" ? "pause" : undefined);
		if (review) this.badge(meta, "REVIEW", "eye");
		meta.createSpan({ cls: "linvau-muted", text: `v${rec.version} · ${ago(rec.lastSyncAt)}${rec.protected ? " · password" : ""}` });
		if (rec.state !== "ORPHAN") {
			this.button(meta, { label: "Visit", icon: "external-link", tip: "Opens the public link in your browser, as a reader sees it.", cls: "linvau-open linvau-small", onClick: () => plugin.openLink(rec) });
		}
		const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
		const ahead = (iso: string | null | undefined): iso is string => !!iso && Date.parse(iso) > Date.now();
		if (ahead(rec.publishAt)) card.createDiv({ cls: "linvau-muted", text: `Opens ${when(rec.publishAt)}` });
		if (ahead(rec.unpublishAt)) card.createDiv({ cls: "linvau-muted", text: `Closes ${when(rec.unpublishAt)}` });
		if (due === "CLOSED") card.createDiv({ cls: "linvau-muted", text: "The closing date has passed. Readers cannot open this link." });
		if (review) {
			card.createDiv({
				cls: "linvau-review-note",
				text: rec.pendingVersion ? `Changes saved but not published. Readers see v${rec.version}.` : "Review mode: your saves wait for your approval before readers see them.",
			});
		}
		// Limits the author can fix are a calm notice with a red dot; anything else stays an error.
		if (rec.lastError) {
			const limit = /\blimit\b|the most LINVAU/.test(rec.lastError);
			card.createDiv({ cls: limit ? "linvau-notice" : "linvau-error", text: rec.lastError });
		}
		if (rec.leftOut?.length) {
			const box = card.createDiv({ cls: "linvau-notice" });
			box.createDiv({ text: "Not published with this note:" });
			for (const item of rec.leftOut) box.createDiv({ cls: "linvau-muted", text: item });
			const hint = formatsHint(rec.leftOut);
			if (hint) box.createDiv({ cls: "linvau-muted linvau-formats", text: hint });
		}

		const group = (label: string) => {
			const g = card.createDiv({ cls: "linvau-group" });
			if (label) g.createDiv({ cls: "linvau-group-label", text: label });
			return g.createDiv({ cls: "linvau-actions" });
		};

		if (rec.state === "CONFLICT") {
			this.button(group(""), { label: "Resolve conflict…", icon: "git-compare", tip: "Another device published a different version. Choose which one stays.", cls: "mod-cta", onClick: () => plugin.openConflict(file) });
		}
		if (rec.state === "ORPHAN") {
			this.button(group(""), { label: "Resume link", icon: "play", tip: "The file is back: make the link live again, with the same link and QR code.", onClick: () => plugin.resume(file) });
		}
		const live = rec.state !== "ORPHAN" && rec.state !== "CONFLICT";

		if (rec.state !== "ORPHAN") {
			const links = group("Link");
			this.button(links, { label: "Copy link", icon: "link", tip: "Copies the public link to the clipboard so you can share it.", onClick: () => plugin.copyLink(rec) });
			this.button(links, { label: "QR code", icon: "qr-code", tip: "Shows a QR code of the link, to print or show on a screen.", onClick: () => plugin.showQr(file) });
			if (rec.state === "SUSPENDED") this.button(links, { label: "Resume link", icon: "play", tip: "Makes the note visible again to anyone with the link.", onClick: () => plugin.resume(file) });
			else if (live) this.button(links, { label: "Pause link", icon: "pause", tip: "Hides the note for now: readers see a notice that it is paused. Nothing is deleted.", onClick: () => plugin.suspend(file) });
			this.button(links, { label: "Regenerate link…", icon: "rotate-ccw", tip: "Creates a new link. The old one, and any QR printed with it, stops working.", onClick: () => { plugin.confirmRegenerate(file); } });
		}

		if (live && rec.state !== "SUSPENDED") {
			const pub = group("Publishing");
			if (review) {
				this.button(pub, { label: rec.pendingVersion ? `Publish revision… (v${rec.pendingVersion})` : "Publish revision…", icon: "send", tip: "Compare your pending changes with the published version and publish them.", onClick: () => plugin.openReview(file) });
				if (rec.pendingVersion) this.button(pub, { label: "Discard pending…", icon: "undo-2", tip: "Throws away the saved changes that are not published. Your local note is not touched.", cls: "mod-warning", onClick: () => { plugin.confirmDiscard(file); } });
			} else {
				this.button(pub, { label: "Publish now", icon: "refresh-cw", tip: "Sends the latest version of the note now, without waiting.", onClick: () => plugin.publish(file) });
			}
			this.toggle(pub, {
				label: "Review mode", icon: "eye", on: review, tone: "review",
				tip: review
					? "Review mode is on: your changes are saved as a draft and published only when you confirm. Press to go back to publishing on every save."
					: "Press to turn on review mode: your changes wait for your approval instead of being published on every save.",
				onClick: () => plugin.setMode(file, review ? "LIVE" : "REVIEW"),
			});
			const n = rec.pendingEmbeds?.length ?? 0;
			this.button(pub, { label: n ? `Embedded content and links… (${n})` : "Embedded content and links…", icon: "layers", tip: "Choose which linked notes readers can open, and which embedded notes, files or web pages are shown in the reader's side panel.", onClick: () => { plugin.openEmbeds(file); } });
			this.button(pub, { label: rec.protected ? "Change password…" : "Protect with a password…", icon: "lock", tip: "Readers need a password to open the note. Only people who have it can read it.", onClick: () => { plugin.openPassword(file); } });
			this.button(pub, { label: "Schedule…", icon: "calendar-clock", tip: "Choose when the link opens and when it closes (Pro).", onClick: () => { plugin.openSchedule(file); } });
			if (rec.protected) this.button(pub, { label: "Remove password…", icon: "unlock", tip: "Anyone with the link can read the note again.", onClick: () => { plugin.confirmRemovePassword(file); } });
		}

		this.button(group(""), { label: "Unpublish…", icon: "trash-2", tip: "Removes the note from the web: the link stops working and the stored text is erased from LINVAU. Your file in Obsidian is not touched.", cls: "mod-warning", onClick: () => { plugin.confirmUnpublish(file); } });
	}

	/** Own section for the AI tools: reviewing a note before publishing, and listening to it. Hidden when neither is available. */
	private renderAi(root: HTMLElement, file: TFile | null) {
		const { plugin } = this;
		const ask = plugin.askStatus?.available ? plugin.askStatus : null;
		const audio = plugin.audioStatus?.available ? plugin.audioStatus : null;
		const credits = plugin.credits;
		if (credits.enabled && plugin.session.connected) {
			this.section(root, "coins", "Credits");
			credits.renderBalance(root.createDiv({ cls: "linvau-card" }));
		}
		if (!ask && !audio) return;
		this.section(root, "sparkles", "Artificial intelligence");
		const card = root.createDiv({ cls: "linvau-card" });
		const isMd = !!file && file.extension === "md";

		if (ask) {
			const row = card.createDiv({ cls: "linvau-ai-row" });
			const text = row.createDiv({ cls: "linvau-ai-text" });
			text.createDiv({ cls: "linvau-ai-title", text: "Review before publishing" });
			text.createDiv({ cls: "linvau-muted", text: "An assistant reads the note and flags sensitive data or unclear passages." });
			const b = this.button(row, { label: credits.enabled ? "Review with AI… · 1 credit" : "Review with AI…", icon: "sparkles", tip: "Analyses this note before you publish it. Its text is sent to our AI service provider to answer and is not stored.", onClick: () => { if (file) void plugin.openAsk(file); } });
			b.disabled = !isMd;
		}

		if (audio && credits.enabled) {
			credits.renderAudio(card, file);
		} else if (audio) {
			const rec = file ? plugin.data.notes[file.path] : undefined;
			const usable = !!rec && rec.state !== "ORPHAN" && rec.state !== "CONFLICT";
			const row = card.createDiv({ cls: "linvau-ai-row" });
			const text = row.createDiv({ cls: "linvau-ai-text" });
			text.createDiv({ cls: "linvau-ai-title", text: "Listen to note" });
			text.createDiv({ cls: "linvau-muted", text: usable ? "Readers get a button to hear the note read aloud." : "Available once the note is published." });
			this.toggle(row, {
				label: rec?.audioEnabled ? "On" : "Off", icon: "volume-2", on: !!rec?.audioEnabled, disabled: !usable,
				tip: usable
					? "Turns the Listen button on or off for the readers of this note. The audio is created the first time someone asks and saved; it is deleted when the note changes."
					: "Publish the note to turn this on.",
				onClick: () => { if (file) return plugin.toggleAudio(file); },
			});
			if (usable) {
				const pro = plugin.plan?.plan === "pro";
				card.createDiv({
					cls: "linvau-muted linvau-quota",
					text: pro ? "Included in Pro during the promotion." : `${audio.remaining} of ${audio.limit} free conversions left on your account. Playing a saved audio does not use one.`,
				});
			}
		}
		aiNotice(card, "AI results, voice and translation can make mistakes.");
	}

	private renderNotes(root: HTMLElement) {
		const { plugin } = this;
		const notes = Object.values(plugin.data.notes);
		this.section(root, "layers", `Published notes in this vault (${notes.length})`);
		if (!notes.length) {
			root.createDiv({ cls: "linvau-muted", text: "None yet. Open a note and run “LINVAU: Publish current note”." });
			return;
		}
		const list = root.createDiv({ cls: "linvau-notes" });
		for (const n of notes.sort((a, b) => (b.lastSyncAt ?? 0) - (a.lastSyncAt ?? 0))) {
			const row = list.createDiv({ cls: "linvau-note-row" });
			const state = this.stateOf(n);
			const due = state === "ACTIVE" ? scheduleState(n) : null;
			this.badge(row, due ?? (state === "ACTIVE" ? "LIVE" : state), due ? "calendar-clock" : state === "ACTIVE" ? "radio" : undefined);
			const link = row.createEl("a", { text: n.path, href: "#" });
			link.addEventListener("click", (ev) => {
				ev.preventDefault();
				void this.app.workspace.openLinkText(n.path, "", false);
			});
			row.createSpan({ cls: "linvau-muted", text: ` v${n.version} · ${ago(n.lastSyncAt)}${n.protected ? " · password" : ""}${n.mode === "REVIEW" ? ` · review${n.pendingVersion ? ` (v${n.pendingVersion} pending)` : ""}` : ""}` });
			if (n.leftOut?.length) row.createSpan({ cls: "linvau-dot", attr: { "aria-label": `Not published: ${n.leftOut.join(". ")}` } });
			if (n.lastError) row.createDiv({ cls: "linvau-error", text: n.lastError });
			if (n.state === "ORPHAN" && !this.app.vault.getAbstractFileByPath(n.path)) {
				const box = row.createDiv({ cls: "linvau-orphan" });
				box.createSpan({ cls: "linvau-muted", text: "Local file deleted; link paused. Restore the file and resume, or remove the link: " });
				this.button(box, { label: "Unpublish", icon: "trash-2", tip: "Removes the link and the stored text from LINVAU.", cls: "mod-warning", onClick: () => { plugin.confirmUnpublish({ path: n.path }); } });
			}
		}
	}

	/** Read-only view with link controls: the file is on another device, so content cannot change from here. */
	private renderOtherNotes(root: HTMLElement) {
		const { plugin } = this;
		const others = plugin.otherNotes();
		const tip = "Notes you published from another computer, phone or vault. They are not in this vault, so they can only be edited from the device that has the file. From here you can open their link, copy it, pause it or unpublish it.";
		const head = this.section(root, "laptop", plugin.accountNotes && others.length ? `Notes from your other devices (${others.length})` : "Notes from your other devices", tip);
		const refresh = head.createEl("button", { cls: "clickable-icon linvau-sec-action", attr: { "aria-label": "Refresh from your account" } });
		setIcon(refresh, "refresh-cw");
		setTooltip(refresh, "Checks your account again for notes published from other devices.", { delay: 300 });
		refresh.addEventListener("click", () => {
			refresh.disabled = true;
			void plugin.syncRegistry("manual").finally(() => { refresh.disabled = false; });
		});

		if (!plugin.accountNotes) {
			root.createDiv({ cls: "linvau-muted", text: "Not checked yet. Use the refresh button to check now." });
			return;
		}
		if (!others.length) {
			root.createDiv({ cls: "linvau-muted", text: "All your published notes are in this vault." });
			return;
		}
		const list = root.createDiv({ cls: "linvau-notes linvau-others" });
		for (const r of [...others].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))) {
			const row = list.createDiv({ cls: "linvau-note-row" });
			this.badge(row, r.state === "ACTIVE" ? "LIVE" : r.state);
			row.createSpan({ cls: "linvau-remote-path", text: r.path });
			row.createSpan({ cls: "linvau-muted", text: ` v${r.version} · ${ago(Date.parse(r.updatedAt) || null)}${r.protected ? " · password" : ""}${r.mode === "REVIEW" ? ` · review${r.pendingVersion ? ` (v${r.pendingVersion} pending)` : ""}` : ""}` });
			const actions = row.createDiv({ cls: "linvau-row-actions" });
			const act = (label: string, icon: string, tip: string, run: () => void | Promise<void>, warning = false) => {
				const b = this.button(actions, { label, icon, tip, onClick: run, cls: warning ? "mod-warning" : undefined });
				b.addClass("linvau-small");
			};
			if (r.state === "ACTIVE") act("Open", "external-link", "Opens the public link in your browser.", () => { window.open(r.url, "_blank"); });
			act("Copy link", "link", "Copies the public link.", () => plugin.copyRemoteLink(r));
			if (r.state === "SUSPENDED") act("Resume", "play", "Makes the note visible again.", () => plugin.remoteResume(r));
			else act("Pause", "pause", "Hides the note for now. Nothing is deleted.", () => plugin.remoteSuspend(r));
			act("Unpublish", "trash-2", "Removes the link and the stored text from LINVAU.", () => plugin.confirmRemoteUnpublish(r), true);
		}
	}

	/** Metrics, diagnostics and the event log: folded away, for when something needs a look. */
	private renderTechnical(root: HTMLElement) {
		const { plugin } = this;
		const details = root.createEl("details", { cls: "linvau-advanced" });
		details.createEl("summary", { text: "Technical details and diagnostics" });

		const all = plugin.data.latencies;
		const samples = all.filter((s) => !s.cause);
		const delayed = all.filter((s) => s.cause);
		const since = samples.map((s) => s.sinceLastSave);
		const session = samples.map((s) => s.sinceFirstSave);
		const api = all.map((s) => s.api);
		const p95 = percentile(since, 95);

		details.createEl("h4", { text: "Publish latency (last save → live)" });
		const grid = details.createDiv({ cls: "linvau-grid" });
		const stat = (label: string, value: string) => {
			const cell = grid.createDiv({ cls: "linvau-stat" });
			cell.createDiv({ cls: "linvau-stat-value", text: value });
			cell.createDiv({ cls: "linvau-stat-label", text: label });
		};
		stat("samples", String(samples.length));
		stat("P50", fmtMs(percentile(since, 50)));
		stat("P95", fmtMs(p95));
		stat("API P95", fmtMs(percentile(api, 95)));
		stat("Session P95", fmtMs(percentile(session, 95)));
		if (p95 !== null) {
			const ok = p95 < SLA_SYNC_P95_MS;
			details.createDiv({ cls: `linvau-sla ${ok ? "is-ok" : "is-bad"}`, text: ok ? "Within target (P95 < 15 s)" : "Above target (P95 ≥ 15 s)" });
		}
		details.createDiv({
			cls: "linvau-muted",
			text: `Includes the ${plugin.data.settings.debounceSeconds}s debounce (max ${plugin.data.settings.maxWaitSeconds}s while typing). Pending: ${plugin.sync.pendingCount()}. Online: ${navigator.onLine ? "yes" : "no"}.`,
		});
		if (delayed.length) {
			const counts: Record<string, number> = {};
			for (const d of delayed) counts[d.cause!] = (counts[d.cause!] ?? 0) + 1;
			const max = Math.max(...delayed.map((d) => d.sinceLastSave));
			details.createDiv({
				cls: "linvau-muted",
				text: `Not counted in the target — delayed publishes: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")} (longest ${fmtMs(max)}).`,
			});
		}

		const actions = details.createDiv({ cls: "linvau-actions" });
		this.button(actions, { label: "Copy diagnostics", icon: "clipboard-copy", tip: "Copies a technical summary to send to support if something fails.", onClick: () => plugin.copyDiagnostics() });
		this.button(actions, { label: "Publish all", icon: "refresh-cw", tip: "Updates every published note of this vault.", onClick: () => { plugin.syncAll(); } });
		this.button(actions, { label: "Clear", icon: "trash-2", tip: "Empties the event log and the metrics of this panel. Your notes are not affected.", onClick: () => plugin.clearDiagnostics() });

		details.createEl("h4", { text: "Event log" });
		const log = details.createDiv({ cls: "linvau-entries" });
		const entries = [...plugin.logger.entries].reverse();
		if (!entries.length) log.createDiv({ cls: "linvau-muted", text: "No events yet." });
		for (const e of entries) {
			const row = log.createDiv({ cls: `linvau-entry level-${e.level}` });
			row.createSpan({ cls: "linvau-time", text: new Date(e.ts).toLocaleTimeString() });
			row.createSpan({ text: ` ${e.msg}` });
		}
	}

	private render() {
		const { contentEl, plugin } = this;
		// Keep the technical section open or closed across refreshes (the log redraws often).
		const wasOpen = contentEl.querySelector<HTMLDetailsElement>("details.linvau-advanced")?.open ?? false;
		contentEl.empty();
		contentEl.addClass("linvau-log");

		this.renderAccount(contentEl);
		if (plugin.session.connected || Object.keys(plugin.data.notes).length) {
			const file = this.app.workspace.getActiveFile();
			this.renderCurrentNote(contentEl, file);
			this.renderAi(contentEl, file);
		}
		this.renderNotes(contentEl);
		if (plugin.session.connected) this.renderOtherNotes(contentEl);
		if (plugin.data.settings.showTechnical) this.renderTechnical(contentEl);
		if (wasOpen) contentEl.querySelector<HTMLDetailsElement>("details.linvau-advanced")?.setAttribute("open", "");
	}
}
