import { setIcon } from "obsidian";

export const AI_NOTICE_URL = "https://linvau.com/docs/guides/ai-notice/";

/** 0.23.0: every screen that shows or asks for AI output says that it can be wrong. */
export function aiNotice(parent: HTMLElement, text = "LINVAU AI can make mistakes. Check the result."): void {
	const box = parent.createDiv({ cls: "linvau-ai-notice" });
	setIcon(box.createSpan({ cls: "linvau-ai-notice-icon" }), "info");
	const p = box.createSpan({ text: `${text} ` });
	p.createEl("a", { text: "Learn more", href: AI_NOTICE_URL });
}
