import { App, Modal, Notice } from "obsidian";
import type { ThemeCatalog, ThemeInfo } from "./api";

/** Picks the reader theme of one published note (API 0.25.0, Pro). The catalog comes from the server, so new themes appear without a plugin update. */
export class ThemeModal extends Modal {
	private cards = new Map<string, HTMLElement>();

	constructor(app: App, private noteName: string, private catalog: ThemeCatalog, private current: string | null,
		private apply: (theme: string | null) => Promise<boolean>) {
		super(app);
	}

	onOpen() {
		const { contentEl, catalog } = this;
		this.modalEl.addClass("linvau-themes");
		this.titleEl.setText(`Reader theme · ${this.noteName}`);
		contentEl.createEl("p", { cls: "linvau-muted", text: "Choose how this note looks to your readers. The theme styles the text of the note only (not LINVAU’s own bars) and follows each reader’s light or dark mode. Readers see the change within seconds, without a new version." });
		contentEl.createEl("p", { cls: "linvau-muted", text: "A theme replaces the CSS snippet of the note for readers. Your snippet is kept: choose “My own style” to bring it back." });
		if (!catalog.pro) {
			contentEl.createDiv({ cls: "linvau-themes-pro", text: "Themes are a Pro feature. You can look at them here; choosing one needs Pro." });
		}
		const dark = activeDocument.body.hasClass("theme-dark");
		const grid = contentEl.createDiv({ cls: "linvau-themes-grid" });
		this.card(grid, null, "My own style", "The look of your note and its CSS snippet, as published today.", dark);
		for (const t of catalog.themes) this.card(grid, t, t.names.en, t.about.en, dark);
		this.mark();
	}

	private card(grid: HTMLElement, t: ThemeInfo | null, name: string, about: string, dark: boolean) {
		const locked = !!t && !this.catalog.pro;
		const el = grid.createEl("button", { cls: "linvau-theme-card", attr: { type: "button", "aria-label": name, ...(locked ? { title: "Available on Pro" } : {}) } });
		if (locked) el.addClass("is-locked");
		const pal = t ? (dark ? t.dark : t.light) : null;
		const prev = el.createDiv({ cls: "linvau-theme-prev" });
		const serif = t?.font === "lora";
		if (pal) {
			prev.style.background = pal.bg; prev.style.color = pal.fg; prev.style.borderColor = pal.border;
			prev.style.fontFamily = serif ? "Georgia, 'Times New Roman', serif" : "system-ui, sans-serif";
		}
		const h = prev.createDiv({ cls: "linvau-theme-h", text: "Aa" });
		if (pal) h.style.color = pal.fg;
		for (let i = 0; i < 2; i++) {
			const line = prev.createDiv({ cls: "linvau-theme-line" });
			if (pal) line.style.background = pal.muted;
		}
		const link = prev.createDiv({ cls: "linvau-theme-line is-link" });
		if (pal) link.style.background = pal.accent;
		el.createDiv({ cls: "linvau-theme-name", text: locked ? `${name} · Pro` : name });
		el.createDiv({ cls: "linvau-theme-about", text: about });
		el.addEventListener("click", () => {
			if (locked) { new Notice("LINVAU: themes are a Pro feature."); return; }
			const id = t ? t.id : null;
			if (id === this.current) return;
			el.addClass("is-busy");
			void this.apply(id).then((ok) => {
				el.removeClass("is-busy");
				if (ok) { this.current = id; this.mark(); }
			});
		});
		this.cards.set(t ? t.id : "", el);
	}

	private mark() {
		for (const [id, el] of this.cards) {
			const on = id === (this.current ?? "");
			el.toggleClass("is-selected", on);
			el.setAttr("aria-pressed", on ? "true" : "false");
		}
	}

	onClose() { this.contentEl.empty(); }
}
