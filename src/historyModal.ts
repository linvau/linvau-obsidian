import { App, Modal, Notice, Setting } from "obsidian";
import type { VersionList } from "./api";

/** Version history of one published note: look at an older version, copy its text, or restore it as a new version. */
export class HistoryModal extends Modal {
	constructor(app: App, private noteName: string, private list: VersionList, private inReview: boolean,
		private actions: { text: (n: number) => Promise<string | null>; restore: (n: number) => Promise<boolean> }) {
		super(app);
	}

	onOpen() {
		const { contentEl, list } = this;
		this.modalEl.addClass("linvau-history");
		this.titleEl.setText(`Version history \u00b7 ${this.noteName}`);
		contentEl.createEl("p", { cls: "linvau-muted", text: `The last ${list.plan.maxVersions} versions from the last ${list.plan.days} days are kept${list.plan.pro ? "" : " (Pro keeps up to 100 versions for 90 days)"}.` });
		contentEl.createEl("p", { cls: "linvau-muted", text: this.inReview
			? "Restoring makes that version a pending change; publish it from the revision dialog. Your note in Obsidian is not changed."
			: "Restoring publishes that version as a new one; nothing is deleted. Your note in Obsidian is not changed, so your next edit publishes your local text again." });
		const prev = contentEl.createEl("pre", { cls: "linvau-diff linvau-history-preview" });
		prev.hide();
		const box = contentEl.createDiv({ cls: "linvau-history-list" });
		for (const v of list.versions) {
			const row = new Setting(box).setName(`v${v.version}${v.current ? " \u00b7 current" : ""}${v.pending ? " \u00b7 pending review" : ""}`)
				.setDesc(`${new Date(v.createdAt).toLocaleString()} \u00b7 ${Math.max(1, Math.round(v.bytes / 1024))} KB`);
			row.addButton((b) => b.setButtonText("View").onClick(async () => {
				const t = await this.actions.text(v.version);
				if (t == null) return;
				prev.setText(t.length > 6000 ? t.slice(0, 6000) + "\n\u2026" : t);
				prev.show();
			}));
			row.addButton((b) => b.setButtonText("Copy text").setTooltip("Copies the text of this version, to paste into your note if you want it back there").onClick(async () => {
				const t = await this.actions.text(v.version);
				if (t == null) return;
				await navigator.clipboard.writeText(t);
				new Notice(`LINVAU: text of v${v.version} copied.`);
			}));
			if (!v.current && !v.pending) {
				row.addButton((b) => b.setButtonText("Restore").setCta().onClick(async () => {
					b.setDisabled(true);
					if (await this.actions.restore(v.version)) this.close(); else b.setDisabled(false);
				}));
			}
		}
	}

	onClose() { this.contentEl.empty(); }
}
