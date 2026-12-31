import { App, Modal, Notice, Setting, TFile, setIcon } from "obsidian";
import { aiNotice } from "./ai";
import { forAi } from "./privacy";
import { ApiError, type AskGoal, type AskResult, type AskStatus } from "./api";
import type LinvauPlugin from "./main";
import { MAX_ASSET_BYTES } from "./content";
import { MAX_NOTE_BYTES } from "./types";
import { UpgradeModal } from "./plan";
import { errMsg } from "./util";

/** Automatic checks run on this device: the text does not leave the vault for them, and they cost nothing. */
export interface Finding { level: "ok" | "warn"; text: string }

// No lookbehind (unsupported on iOS < 16.4): the phone pattern consumes one leading non-word character instead; matches are only counted.
const SENSITIVE: { kind: string; re: RegExp; check?: (m: string) => boolean }[] = [
	{ kind: "email address", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
	{ kind: "bank account number (CBU / IBAN)", re: /\b(?:\d{22}|[A-Z]{2}\d{2}[A-Z0-9]{11,30})\b/g },
	{ kind: "tax id (CUIT / CUIL)", re: /\b\d{2}-?\d{8}-?\d\b/g },
	{ kind: "card number", re: /\b(?:\d[ -]?){13,19}\b/g, check: (m) => luhn(m.replace(/\D/g, "")) },
	{ kind: "phone number", re: /(?:^|[^\w.])\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?![\w.])/g, check: (m) => m.replace(/\D/g, "").length >= 9 && m.replace(/\D/g, "").length <= 15 },
	{ kind: "API key or token", re: /\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|xox[abp]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g },
	{ kind: "private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
	{ kind: "password written in the text", re: /\b(?:password|contraseña|clave|pass|pwd)\s*[:=]\s*\S{4,}/gi },
];

function luhn(d: string): boolean {
	if (d.length < 13 || d.length > 19) return false;
	let sum = 0, alt = false;
	for (let i = d.length - 1; i >= 0; i--) { let n = +d[i]; if (alt) { n *= 2; if (n > 9) n -= 9; } sum += n; alt = !alt; }
	return sum % 10 === 0;
}

export function runChecks(app: App, plugin: LinvauPlugin, file: TFile, md: string): Finding[] {
	const out: Finding[] = [];
	const warn = (text: string) => out.push({ level: "warn", text });
	const ok = (text: string) => out.push({ level: "ok", text });

	if (md.trim().length < 20) warn("The note has almost no text.");
	const bytes = new TextEncoder().encode(md).length;
	if (bytes > MAX_NOTE_BYTES) warn(`The note is ${Math.round(bytes / 1024)} KB; LINVAU publishes up to ${MAX_NOTE_BYTES / 1024} KB of text.`);

	const body = md.replace(/^---\n[\s\S]*?\n---\n?/, "");
	const heads = [...body.matchAll(/^(#{1,6})\s+\S.*$/gm)].map((m) => m[1].length);
	if (!heads.length) warn("The note has no headings: readers get no outline and the title comes from the file name.");
	else {
		if (!heads.includes(1)) warn("There is no top-level heading (#).");
		if (heads.some((h, i) => i > 0 && h - heads[i - 1] > 1)) warn("The heading levels skip a step (for example # followed by ###), which makes the outline uneven.");
	}

	const cache = app.metadataCache.getFileCache(file);
	const unshared = new Set<string>(), unresolved = new Set<string>(), bigFiles: string[] = [], noteEmbeds = new Set<string>();
	for (const l of cache?.links ?? []) {
		const dest = app.metadataCache.getFirstLinkpathDest(l.link.split("#")[0], file.path);
		if (!dest) { if (!/^[a-z]+:/i.test(l.link)) unresolved.add(l.link); continue; }
		if (dest.extension === "md" && dest.path !== file.path && !plugin.data.notes[dest.path]) unshared.add(dest.basename);
	}
	for (const e of cache?.embeds ?? []) {
		const dest = app.metadataCache.getFirstLinkpathDest(e.link.split("#")[0], file.path);
		if (!dest) { unresolved.add(e.link); continue; }
		if (dest.extension === "md") noteEmbeds.add(dest.basename);
		else if (dest.stat.size > MAX_ASSET_BYTES) bigFiles.push(dest.name);
	}
	const list = (s: Iterable<string>) => [...s].slice(0, 5).join(", ") + (new Set(s).size > 5 ? "…" : "");
	if (unshared.size) warn(`Links to notes that are not shared (readers see only the text): ${list(unshared)}.`);
	else if ((cache?.links?.length ?? 0) > 0) ok("Every linked note is shared, or the links point outside the vault. Turn links on in “Embedded content and links”.");
	if (unresolved.size) warn(`Links or embeds that do not resolve in your vault: ${list(unresolved)}.`);
	if (noteEmbeds.size) warn(`Embedded notes need your approval before readers see them (“Embedded content and links”): ${list(noteEmbeds)}.`);
	if (bigFiles.length) warn(`Attachments over ${MAX_ASSET_BYTES / 1e6} MB are not published: ${list(bigFiles)}.`);

	const hits = new Map<string, number>();
	for (const s of SENSITIVE) for (const m of body.matchAll(s.re)) if (!s.check || s.check(m[0])) hits.set(s.kind, (hits.get(s.kind) ?? 0) + 1);
	if (hits.size) warn(`Possible sensitive data: ${[...hits].map(([k, n]) => `${n} × ${k}`).join(", ")}. Check each one before publishing.`);
	else ok("No obvious sensitive patterns found. This is a pattern search, not a guarantee.");
	return out;
}

const GOALS: { id: AskGoal; chip: string; label: string }[] = [
	{ id: "client", chip: "Client", label: "a client" },
	{ id: "team", chip: "My team", label: "your team" },
	{ id: "public", chip: "General public", label: "the general public" },
	{ id: "students", chip: "Students", label: "students" },
];

const CONSENT = "Properties, comments and the names of linked notes and files are removed first. The remaining text is sent to LINVAU and processed by our AI service provider to produce the answer. LINVAU does not store the text or the answer and does not use them to train models.";

/** The title readers see: the `title` property, or the file name. */
function publicTitle(app: App, file: TFile): string {
	const title = app.metadataCache.getFileCache(file)?.frontmatter?.title as unknown;
	return typeof title === "string" && title.trim() ? title.trim() : file.basename;
}

/** "Review before publishing": automatic checks, an AI review and free questions about one note. Pro includes a monthly allowance. */
export class AskModal extends Modal {
	private status: AskStatus | null;
	private counter!: HTMLElement;
	private busy = false;
	private goal: AskGoal;

	constructor(private plugin: LinvauPlugin, private file: TFile, private md: string) {
		super(plugin.app);
		this.status = plugin.askStatus;
		this.goal = plugin.data.settings.askGoal ?? "public";
	}

	onOpen() {
		const { contentEl } = this;
		this.modalEl.addClass("linvau-ask");
		this.titleEl.setText(`Review before publishing · ${this.file.basename}`);

		contentEl.createEl("h4", { text: "1 · Who is this note for?" });
		const chips = contentEl.createDiv({ cls: "linvau-chips", attr: { role: "radiogroup", "aria-label": "Audience" } });
		contentEl.createEl("p", { cls: "setting-item-description", text: "The review adapts to this audience: what should not be shown to them and what they will find hard to follow." });
		const buttons = new Map<AskGoal, HTMLButtonElement>();

		contentEl.createEl("h4", { text: "2 · Automatic checks" });
		const findings = runChecks(this.app, this.plugin, this.file, this.md);
		const ul = contentEl.createEl("ul", { cls: "linvau-ask-list" });
		for (const f of findings) ul.createEl("li", { cls: f.level === "warn" ? "is-warn" : "is-ok", text: `${f.level === "warn" ? "⚠" : "✔"} ${f.text}` });

		contentEl.createEl("h4", { text: "3 · AI review" });
		aiNotice(contentEl);
		this.counter = contentEl.createEl("p", { cls: "setting-item-description" });
		this.renderCounter();
		const note = contentEl.createEl("p", { cls: "setting-item-description", text: CONSENT });
		const out = contentEl.createDiv({ cls: "linvau-ask-out" });

		const run = (mode: "review" | "question", question: string, btn: HTMLButtonElement) => void this.run(mode, question, btn, out, note);
		const setting = new Setting(contentEl).setName("Review this note").addButton((b) => b.setButtonText("Analyse with AI").setCta().onClick(() => run("review", "", b.buttonEl)));
		const sync = () => {
			const g = GOALS.find((x) => x.id === this.goal)!;
			setting.setDesc(`How ${g.label} will read it, and what looks sensitive for them.`);
			for (const [id, el] of buttons) { el.toggleClass("is-on", id === this.goal); el.setAttr("aria-checked", String(id === this.goal)); }
		};
		for (const g of GOALS) {
			const el = chips.createEl("button", { cls: "linvau-chip", text: g.chip, attr: { role: "radio" } });
			el.addEventListener("click", () => {
				if (this.busy || this.goal === g.id) return;
				this.goal = g.id;
				this.plugin.data.settings.askGoal = g.id;
				void this.plugin.saveState();
				out.empty();
				sync();
			});
			buttons.set(g.id, el);
		}
		sync();

		contentEl.createEl("h4", { text: "Ask about this note" });
		const ta = contentEl.createEl("textarea", { cls: "linvau-ask-q", attr: { rows: "2", maxlength: "500", placeholder: "For example: what is the main conclusion?" } });
		new Setting(contentEl).addButton((b) => b.setButtonText("Ask").onClick(() => {
			const q = ta.value.trim();
			if (q.length < 2) { new Notice("LINVAU: write a question first."); return; }
			run("question", q, b.buttonEl);
		}));
	}

	private renderCounter() {
		const s = this.status;
		if (!s?.available) { this.counter.setText(""); return; }
		const wallet = this.plugin.credits.data;
		if (wallet?.enabled) {
			this.counter.setText(`${wallet.balance} ${wallet.balance === 1 ? "credit" : "credits"} available. Each review or question uses 1 credit.`);
			return;
		}
		this.counter.setText(s.plan === "pro"
			? `${s.remaining} of ${s.limit} questions left this month.`
			: `Free trial: ${s.trial.remaining} of ${s.trial.limit} questions left. Pro includes ${s.limit} every month.`);
	}

	private async run(mode: "review" | "question", question: string, btn: HTMLButtonElement, out: HTMLElement, consentNote: HTMLElement) {
		if (this.busy) return;
		if (!this.plugin.data.settings.askConsent) {
			if (!await this.confirmConsent()) return;
			this.plugin.data.settings.askConsent = true;
			await this.plugin.saveState();
		}
		this.busy = true; btn.disabled = true;
		out.empty(); out.createEl("p", { cls: "setting-item-description", text: "Analysing…" });
		consentNote.addClass("linvau-hidden");
		try {
			const r = await this.plugin.api.ask({ title: publicTitle(this.app, this.file), markdown: forAi(this.md, this.file.basename), mode, question, lang: this.plugin.deviceInfo().lang, goal: this.goal });
			this.render(out, r);
			if (this.status?.available) {
				this.status = { ...this.status, plan: r.usage.plan, limit: r.usage.limit, remaining: r.usage.remaining, trial: r.usage.trial };
				this.plugin.askStatus = this.status;
				if (this.plugin.credits.enabled) await this.plugin.credits.refresh();
				this.renderCounter();
			}
		} catch (e) {
			out.empty();
			this.renderError(out, e);
		} finally {
			this.busy = false; btn.disabled = false;
		}
	}

	private confirmConsent(): Promise<boolean> {
		return new Promise((resolve) => {
			const m = new Modal(this.app);
			m.titleEl.setText("Send this note to the AI assistant?");
			m.modalEl.addClass("linvau-consent");
			m.contentEl.createEl("p", { text: CONSENT });
			m.contentEl.createEl("p").createEl("a", { text: "Privacy Policy", href: "https://linvau.com/privacy/" });
			aiNotice(m.contentEl);
			let done = false;
			const end = (v: boolean) => { if (done) return; done = true; resolve(v); m.close(); };
			new Setting(m.contentEl)
				.addButton((b) => b.setButtonText("Cancel").onClick(() => end(false)))
				.addButton((b) => b.setButtonText("I understand, continue").setCta().onClick(() => end(true)));
			m.onClose = () => end(false);
			m.open();
		});
	}

	private render(out: HTMLElement, r: AskResult) {
		out.empty();
		if (r.partial) out.createEl("p", { cls: "linvau-ask-partial", text: "The note is long: only its beginning and end were analysed." });
		if (r.mode === "question") { out.createDiv({ cls: "linvau-ask-answer", text: r.answer ?? "" }); aiNotice(out); return; }
		const v = r.result!;
		const g = GOALS.find((x) => x.id === this.goal)!;
		const nS = v.sensitive.length, nC = v.clarity.length;
		const sem = out.createDiv({ cls: `linvau-sem is-${v.verdict}` });
		setIcon(sem.createSpan({ cls: "linvau-sem-icon" }), v.verdict === "ok" ? "check-circle" : v.verdict === "no" ? "x-circle" : "alert-triangle");
		sem.createEl("b", { text: v.verdict === "ok" ? "Ready to publish" : v.verdict === "no" ? "Do not publish as it is" : "Review before publishing" });
		sem.createSpan({ text: v.verdictReason || (nS || nC ? `${nS} sensitive ${nS === 1 ? "item" : "items"} and ${nC} hard-to-follow ${nC === 1 ? "passage" : "passages"} for ${g.label}.` : `Nothing stood out for ${g.label}.`) });
		if (v.readerSummary) {
			out.createEl("h5", { text: "Suggested summary for readers" });
			out.createDiv({ cls: "linvau-ask-summary", text: v.readerSummary });
			new Setting(out).setDesc("Paste it at the top of your note. LINVAU does not change your note.").addButton((b) => b.setButtonText("Copy summary").onClick(async () => {
				try { await navigator.clipboard.writeText(v.readerSummary ?? ""); new Notice("LINVAU: summary copied."); } catch { new Notice("LINVAU: this device cannot copy text."); }
			}));
		} else if (v.summary) out.createEl("p", { text: v.summary });
		const block = (title: string, rows: { head: string; body: string; extra?: string }[], empty: string) => {
			out.createEl("h5", { text: title });
			if (!rows.length) { out.createEl("p", { cls: "setting-item-description", text: empty }); return; }
			const ul = out.createEl("ul", { cls: "linvau-ask-list" });
			for (const row of rows) {
				const li = ul.createEl("li");
				if (row.head) li.createEl("b", { text: row.head + ": " });
				li.appendText(row.body);
				if (row.extra) li.createDiv({ cls: "setting-item-description", text: `→ ${row.extra}` });
			}
		};
		block("Sensitive data, in context", v.sensitive.map((s) => ({ head: s.where, body: s.what, extra: s.suggestion })), "Nothing stood out. This is not a guarantee: check before publishing.");
		block(`What ${g.label} may not follow`, v.clarity.map((c) => ({ head: c.where, body: c.issue, extra: c.suggestion })), "Nothing stood out.");
		aiNotice(out);
	}

	private renderError(out: HTMLElement, e: unknown) {
		const p = out.createEl("p", { cls: "linvau-ask-error" });
		if (e instanceof ApiError) {
			if (e.code === "ask_trial_over") {
				p.setText("The free trial questions are used up. Pro includes a monthly allowance.");
				new Setting(out).addButton((b) => b.setButtonText("Upgrade to Pro").setCta().onClick(() => { this.close(); new UpgradeModal(this.plugin).open(); }));
				return;
			}
			if (e.code === "ask_quota") { p.setText("You used all the questions included this month. They renew at the start of next month."); return; }
			if (e.code === "ask_rate") { p.setText("Too many questions in a minute. Wait a moment and try again."); return; }
			if (e.code === "ask_disabled" || e.code === "ask_unavailable") { p.setText("This feature is not available right now."); return; }
			if (e.code === "note_too_large") { p.setText("The note is too large to analyse."); return; }
		}
		p.setText(`The assistant could not answer: ${errMsg(e)}`);
	}

	onClose() { this.contentEl.empty(); }
}
