import { Modal, Notice, Setting, TFile, setIcon } from "obsidian";
import { ApiError, type AudioEstimate, type Credits, type VoiceLang } from "./api";
import type LinvauPlugin from "./main";
import { openExternal } from "./plan";
import { errMsg } from "./util";

/**
 * Credits and manual audio (API 0.35.0). Audio is only generated when the author asks. The panel redraws often, so the
 * player and the progress bar are kept here and re-attached: playback and animation are not interrupted.
 */
export class CreditsController {
	data: Credits | null = null;
	private estimates = new Map<string, { key: string; at: number; value?: AudioEstimate; error?: string }>();
	private players = new Map<string, { key: string; el: HTMLElement; url?: string }>();
	private working = new Map<string, HTMLElement>();
	private packsOpen = false;
	/** Voice the author is looking at, per note; unset = what the server proposes (the note's own language). */
	private voices = new Map<string, VoiceLang>();
	private watch: number | null = null;

	constructor(private plugin: LinvauPlugin) {}

	get enabled() { return !!this.data?.enabled; }

	reset() {
		this.data = null;
		this.voices.clear();
		this.estimates.clear();
		for (const p of this.players.values()) if (p.url) URL.revokeObjectURL(p.url);
		this.players.clear();
	}

	/** An older server (404) or credits switched off just hides everything and keeps the previous behaviour. */
	async refresh(): Promise<void> {
		if (!this.plugin.session.connected) { this.reset(); return; }
		try {
			const before = this.data?.balance;
			this.data = await this.plugin.api.credits();
			if (before !== this.data.balance) this.estimates.clear();
		} catch (e) {
			this.data = null;
			if (!(e instanceof ApiError && e.status === 404)) this.plugin.logger.warn(`credits: ${errMsg(e)}`);
		}
		this.plugin.refreshUi();
	}

	// ───────────── balance card

	renderBalance(card: HTMLElement) {
		const c = this.data;
		if (!c?.enabled) return;
		const n = card.createDiv({ cls: "linvau-cr-big" });
		n.createSpan({ text: String(c.balance) });
		n.createEl("small", { text: c.balance === 1 ? " credit" : " credits" });
		const total = c.included.limit + c.purchased.remaining;
		bar(card, total ? Math.round(Math.min(1, c.balance / total) * 100) : 0);
		const lines = card.createDiv({ cls: "linvau-muted" });
		if (c.plan === "pro") lines.createDiv({ text: `${c.included.remaining} monthly${c.included.renewsAt ? ` · renew ${day(c.included.renewsAt)}` : ""}` });
		else lines.createDiv({ text: `${c.included.remaining} trial credits (one time)` });
		if (c.purchased.remaining > 0) lines.createDiv({ text: `${c.purchased.remaining} purchased${c.purchased.expiresAt ? ` · valid until ${day(c.purchased.expiresAt, true)}` : ""}` });
		if (c.canBuy) {
			button(card, this.packsOpen ? "Hide packs" : "Get credits", "plus-circle", () => { this.packsOpen = !this.packsOpen; this.plugin.refreshUi(); });
			if (this.packsOpen) this.renderPacks(card);
		} else {
			card.createDiv({ cls: "linvau-muted", text: "Credit packs are available on Pro." });
			button(card, "Upgrade to Pro", "crown", () => this.plugin.openUpgrade());
		}
	}

	private renderPacks(parent: HTMLElement) {
		const box = parent.createDiv({ cls: "linvau-cr-packs" });
		for (const p of this.data?.packs ?? []) button(box, `Buy ${p.credits} credits · US$ ${p.usd}`, "credit-card", () => this.buy(p.credits), "mod-cta");
		parent.createDiv({ cls: "linvau-muted", text: "Checkout opens in your browser." });
	}

	private async buy(pack: number) {
		try {
			const { url } = await this.plugin.api.buyCredits(pack, this.plugin.deviceInfo().lang);
			openExternal(url);
			new Notice("LINVAU: payment page opened in your browser. Your balance updates here when it is done.", 8000);
			this.watchBalance();
		} catch (e) {
			new Notice(`LINVAU: ${errMsg(e)}`);
		}
	}

	/** After opening the payment page: ask for the balance every few seconds for up to 10 minutes. */
	private watchBalance() {
		const start = this.data?.balance ?? 0;
		const until = Date.now() + 10 * 60_000;
		if (this.watch !== null) window.clearInterval(this.watch);
		this.watch = window.setInterval(() => {
			if (Date.now() > until || (this.data?.balance ?? 0) > start) {
				if (this.watch !== null) window.clearInterval(this.watch);
				this.watch = null;
				this.packsOpen = false;
				this.plugin.refreshUi();
				return;
			}
			void this.refresh();
		}, 6000);
		this.plugin.registerInterval(this.watch);
	}

	// ───────────── audio of the current note

	renderAudio(card: HTMLElement, file: TFile | null) {
		const rec = file ? this.plugin.data.notes[file.path] : undefined;
		const usable = !!rec && rec.state !== "ORPHAN" && rec.state !== "CONFLICT";
		const row = card.createDiv({ cls: "linvau-audio" });
		row.createDiv({ cls: "linvau-ai-title", text: "Listen to note" });
		if (!file || !rec || !usable) { row.createDiv({ cls: "linvau-muted", text: "Available once the note is published." }); return; }
		const id = rec.noteId;
		const busy = this.working.get(id);
		if (busy) { row.appendChild(busy); return; }

		const voice = this.voices.get(id);
		const key = `${rec.version}:${rec.hash ?? ""}:${rec.audioEnabled ? 1 : 0}:${voice ?? ""}`;
		let est = this.estimates.get(id);
		// Asked again after a minute (the audio may have been updated from the portal); the last answer stays on screen meanwhile.
		if (!est || est.key !== key || Date.now() - est.at > 60_000) {
			const entry: { key: string; at: number; value?: AudioEstimate; error?: string } = { key, at: Date.now(), value: est?.key === key ? est.value : undefined };
			this.estimates.set(id, entry);
			est = entry;
			this.plugin.api.audioEstimate(id, voice)
				.then((v) => { entry.value = v; entry.error = undefined; })
				.catch((e) => { entry.error = audioError(e); })
				.finally(() => this.plugin.refreshUi());
		}
		if (est.error) {
			row.createDiv({ cls: "linvau-muted", text: est.error });
			button(row, "Try again", "refresh-cw", () => { this.estimates.delete(id); this.plugin.refreshUi(); });
			return;
		}
		const a = est.value;
		if (!a) { row.createDiv({ cls: "linvau-muted", text: "Checking…" }); return; }
		if (a.languages) this.renderVoices(row, id, a);

		if (a.state === "ready") {
			row.createDiv({ cls: "linvau-chip is-ok", text: "Readers can listen" });
			row.appendChild(this.player(id, key, a.lang));
			button(row, "Remove audio", "trash-2", () => this.remove(file, a.lang));
			return;
		}
		if (a.state === "stale") {
			row.createDiv({ cls: "linvau-chip is-warn", text: "Out of date · readers can’t listen" });
			row.createDiv({ cls: "linvau-muted", text: a.credits ? `About ${plural(a.credits)} will be used.` : "No credits will be used." });
		} else {
			row.createDiv({ cls: "linvau-chip", text: "No audio yet" });
			row.createDiv({ cls: "linvau-muted", text: "Nothing is generated until you ask." });
		}
		if (!a.enough) {
			row.createDiv({ cls: "linvau-muted is-short", text: `This audio needs about ${plural(a.credits)} and you have ${a.balance}.` });
			if (this.data?.canBuy) this.renderPacks(row);
			else button(row, "Upgrade to Pro", "crown", () => this.plugin.openUpgrade());
			return;
		}
		if (a.translated) row.createDiv({ cls: "linvau-muted", text: "The note is translated and then read. The translation is not saved." });
		const verb = a.state === "stale" ? "Update audio" : "Generate audio";
		button(row, `${verb} · ${a.credits ? (a.credits === 1 ? "1 credit" : `about ${a.credits} credits`) : "no credits"}`, "volume-2", () => {
			if (!a.credits) return this.generate(file, a);
			new ConfirmAudioModal(this.plugin, a, verb, () => void this.generate(file, a)).open();
		}, "mod-cta");
	}

	private renderVoices(row: HTMLElement, id: string, a: AudioEstimate) {
		const box = row.createDiv({ cls: "linvau-voices", attr: { role: "group", "aria-label": "Audio language" } });
		for (const v of a.languages ?? []) {
			const on = v.lang === a.lang;
			const b = box.createEl("button", { cls: on ? "mod-cta" : "", text: `${v.lang === "es" ? "Spanish" : "English"}${v.state === "ready" ? " ✓" : ""}`, attr: { "aria-pressed": String(on) } });
			b.addEventListener("click", () => { this.voices.set(id, v.lang); this.plugin.refreshUi(); });
		}
	}

	private async generate(file: TFile, a: AudioEstimate) {
		const rec = this.plugin.data.notes[file.path];
		if (!rec || this.working.has(rec.noteId)) return;
		const id = rec.noteId;
		const progress = progressBar(a.chars);
		this.working.set(id, progress.el);
		this.plugin.refreshUi();
		try {
			const r = await this.plugin.api.audioGenerate(id, a.lang);
			await progress.done();
			rec.audioEnabled = true;
			await this.plugin.keepAudioProperty(file, true);
			await this.plugin.saveState();
			this.dropPlayer(id);
			new Notice(r.credits ? `LINVAU: audio ready. ${plural(r.credits)} used.` : "LINVAU: audio ready. No credits used.");
		} catch (e) {
			progress.stop();
			new Notice(`LINVAU: ${audioError(e)}`, 8000);
		}
		this.working.delete(id);
		this.estimates.delete(id);
		await this.refresh();
	}

	private async remove(file: TFile, lang?: VoiceLang) {
		const rec = this.plugin.data.notes[file.path];
		if (!rec) return;
		try {
			// With a language, only that audio goes; the note stays on while another one exists.
			const enabled = lang ? (await this.plugin.api.audioRemove(rec.noteId, lang)).enabled : (await this.plugin.api.setAudio(rec.noteId, false)).enabled;
			rec.audioEnabled = enabled;
			await this.plugin.keepAudioProperty(file, enabled);
			await this.plugin.saveState();
			this.dropPlayer(rec.noteId);
			this.estimates.delete(rec.noteId);
			new Notice("LINVAU: audio removed.");
		} catch (e) {
			new Notice(`LINVAU: ${errMsg(e)}`);
		}
		this.plugin.refreshUi();
	}

	private dropPlayer(id: string) {
		const p = this.players.get(id);
		if (p?.url) URL.revokeObjectURL(p.url);
		this.players.delete(id);
	}

	private player(id: string, key: string, lang?: VoiceLang): HTMLElement {
		const have = this.players.get(id);
		if (have && have.key === key) return have.el;
		this.dropPlayer(id);
		const el = createDiv({ cls: "linvau-player" });
		const p: { key: string; el: HTMLElement; url?: string } = { key, el };
		this.players.set(id, p);
		el.createDiv({ cls: "linvau-muted", text: "Loading audio…" });
		this.plugin.api.audioFile(id, lang).then((data) => {
			if (this.players.get(id) !== p) return;
			p.url = URL.createObjectURL(new Blob([data], { type: "audio/mpeg" }));
			el.empty();
			el.createEl("audio", { attr: { controls: "", preload: "metadata", src: p.url, "aria-label": "Listen to note" } });
		}).catch(() => {
			el.empty();
			el.createDiv({ cls: "linvau-muted", text: "The audio could not be loaded." });
			button(el, "Try again", "refresh-cw", () => { this.dropPlayer(id); this.plugin.refreshUi(); });
		});
		return el;
	}
}

class ConfirmAudioModal extends Modal {
	constructor(private plugin: LinvauPlugin, private a: AudioEstimate, private verb: string, private go: () => void) {
		super(plugin.app);
	}

	onOpen() {
		const { contentEl, a } = this;
		this.titleEl.setText(`${this.verb} for this note?`);
		const rows: [string, string][] = [...(a.lang ? [["Language", a.lang === "es" ? "Spanish" : "English"] as [string, string]] : []), ["New text", `${a.chars.toLocaleString("en")} characters`], ["Credits used", `about ${a.credits}`], ["Balance after", `around ${a.balanceAfter}`]];
		const t = contentEl.createDiv();
		for (const [k, v] of rows) {
			const r = t.createDiv({ cls: "linvau-cr-row" });
			r.createSpan({ text: k });
			r.createEl("strong", { text: v });
		}
		contentEl.createEl("p", { cls: "setting-item-description", text: "Readers listen free. The text is sent to Cloudflare Workers AI to translate it when needed and to create the voice." });
		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => b.setButtonText(this.verb).setCta().onClick(() => { this.close(); this.go(); }));
	}

	onClose() { this.contentEl.empty(); }
}

// ───────────── small pieces

const plural = (n: number) => (n === 1 ? "1 credit" : `${n} credits`);
const day = (iso: string, year = false) => new Date(iso).toLocaleDateString("en", { day: year ? undefined : "numeric", month: "short", year: year ? "numeric" : undefined, timeZone: "UTC" });

function button(parent: HTMLElement, label: string, icon: string, onClick: () => void | Promise<void>, cls?: string) {
	const b = parent.createEl("button", { cls: `linvau-btn linvau-wide${cls ? ` ${cls}` : ""}` });
	setIcon(b.createSpan({ cls: "linvau-btn-icon" }), icon);
	b.createSpan({ text: label });
	b.addEventListener("click", () => {
		b.disabled = true;
		void (async () => {
			try { await onClick(); } finally { b.disabled = false; }
		})();
	});
	return b;
}

function bar(parent: HTMLElement, pct: number) {
	const i = parent.createDiv({ cls: "linvau-bar" }).createDiv();
	i.style.width = `${pct}%`;
	return i;
}

/** The server answers once, at the end: the bar is an estimate from the length of the text and only fills when the audio arrives. */
function progressBar(chars: number) {
	const el = createDiv({ cls: "linvau-progress", attr: { role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-label": "Preparing the audio" } });
	const head = el.createDiv({ cls: "linvau-cr-row" });
	const text = head.createSpan();
	const pct = head.createEl("strong");
	const fill = bar(el, 0);
	const steps = ["Reading your note…", "Giving it a voice…", "Joining the paragraphs…", "Almost there…"];
	const secs = Math.max(6, chars / 350), t0 = Date.now();
	const set = (v: number) => { fill.style.width = `${v}%`; pct.setText(`${v}%`); el.setAttribute("aria-valuenow", String(v)); };
	const tick = () => {
		const v = Math.round(95 * (1 - Math.exp((-2 * (Date.now() - t0)) / 1000 / secs)));
		set(v);
		text.setText(steps[v < 25 ? 0 : v < 55 ? 1 : v < 80 ? 2 : 3]);
	};
	tick();
	const id = window.setInterval(tick, 300);
	return {
		el,
		stop: () => window.clearInterval(id),
		done: () => {
			window.clearInterval(id);
			set(100);
			text.setText("Done!");
			return new Promise<void>((r) => window.setTimeout(r, 500));
		},
	};
}

function audioError(e: unknown): string {
	const code = e instanceof ApiError ? e.code : undefined;
	const known: Record<string, string> = {
		no_credits: "You don’t have enough credits.",
		audio_lang: "Audio is available in English or Spanish.",
		audio_empty: "The note has too little text.",
		audio_too_long: "This note is too long to convert.",
		audio_budget: "Listen reached its limit for today. Try again tomorrow. No credits were used.",
		audio_disabled: "Listening is not available yet.",
		audio_busy: "The audio is already being prepared. Try again in a moment.",
		audio_changed: "The note changed while preparing the audio. No credits were used. Try again.",
		audio_failed: "The audio could not be prepared. No credits were used. Try again.",
		audio_timeout: "The audio could not be prepared. No credits were used. Try again.",
	};
	return (code && known[code]) || errMsg(e);
}
