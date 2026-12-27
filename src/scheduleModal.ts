import { App, Modal, Setting } from "obsidian";

/** Value of a datetime-local input, in this device's time zone. */
function toLocal(iso: string | null | undefined): string {
	if (!iso) return "";
	const d = new Date(iso);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Opening and closing dates of a link. Both are optional; the server applies them, so this device can be off. */
export class ScheduleModal extends Modal {
	constructor(app: App, private noteName: string, private current: { publishAt: string | null; unpublishAt: string | null },
		private onSubmit: (publishAt: string | null, unpublishAt: string | null) => Promise<string | null>) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		this.titleEl.setText(`Schedule “${this.noteName}”`);
		contentEl.createEl("p", { text: "Choose when readers can open this link. Both dates are optional and use this device's time zone." });

		// Dates already in the past have done their job: they are shown empty.
		const ahead = (iso: string | null) => (iso && Date.parse(iso) > Date.now() ? toLocal(iso) : "");
		let opens = ahead(this.current.publishAt), closes = ahead(this.current.unpublishAt), busy = false;
		const inputs: HTMLInputElement[] = [];
		const field = (name: string, desc: string, value: string, set: (v: string) => void) =>
			new Setting(contentEl).setName(name).setDesc(desc).then((s) => {
				const el = s.controlEl.createEl("input", { type: "datetime-local" });
				el.value = value;
				el.addEventListener("input", () => set(el.value));
				inputs.push(el);
			});
		field("Opens", "Until then readers see “Available soon”, even if they already have the link.", opens, (v) => { opens = v; });
		field("Closes", "After this the link stops showing the note. Nothing is deleted.", closes, (v) => { closes = v; });
		contentEl.createEl("p", { cls: "linvau-muted", text: "Readers may keep what they already copied or downloaded." });
		const error = contentEl.createDiv({ cls: "linvau-error" });

		const save = async (publishAt: string | null, unpublishAt: string | null) => {
			if (busy) return;
			busy = true; error.setText("");
			const problem = await this.onSubmit(publishAt, unpublishAt);
			busy = false;
			if (problem === null) this.close();
			else error.setText(problem);
		};
		const iso = (v: string) => (v ? new Date(v).toISOString() : null);
		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Remove dates").onClick(() => void save(null, null)))
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => b.setButtonText("Save").setCta().onClick(() => {
				// A half-filled date reads as empty: say so instead of dropping it silently.
				if (inputs.some((el) => el.validity.badInput)) { error.setText("Complete the date and the time, or leave both empty."); return; }
				void save(iso(opens), iso(closes));
			}));
	}

	onClose() {
		this.contentEl.empty();
	}
}
