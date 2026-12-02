import { App, Modal, Notice, Setting } from "obsidian";
import qrcode from "qrcode-generator";
import { QR_LOGO } from "./qrLogo";

/**
 * QR code of a link (PRD 6.8). It encodes the share link, so it survives edits and pauses and stops
 * working only when the link is regenerated or unpublished. Since 0.9.0 it carries the LINVAU wordmark in the
 * centre; error correction level H (30 %) keeps it readable, and the logo covers about 4 % of the code.
 */
const LOGO_SHARE = 0.30; // logo width as a share of the code (without the quiet zone)

function qrModules(url: string) {
	const qr = qrcode(0, "H");
	qr.addData(url);
	qr.make();
	return { qr, n: qr.getModuleCount() };
}

function loadLogo(): Promise<HTMLImageElement> {
	return new Promise((ok, fail) => {
		const img = new Image();
		img.onload = () => ok(img);
		img.onerror = () => fail(new Error("logo not available"));
		img.src = QR_LOGO.src;
	});
}

export async function qrCanvas(url: string, size = 1024): Promise<HTMLCanvasElement> {
	const { qr, n } = qrModules(url), quiet = 4, cell = Math.floor(size / (n + quiet * 2));
	const px = cell * (n + quiet * 2);
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = px;
	const ctx = canvas.getContext("2d")!;
	ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, px, px);
	ctx.fillStyle = "#000000";
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
	try {
		const logo = await loadLogo();
		const w = Math.round(n * cell * LOGO_SHARE), h = Math.round(w * QR_LOGO.height / QR_LOGO.width);
		ctx.drawImage(logo, Math.round((px - w) / 2), Math.round((px - h) / 2), w, h);
	} catch { /* without the logo the code is still valid */ }
	return canvas;
}

/** The same code as a vector image (the logo is embedded as an image). */
export function qrSvg(url: string): string {
	const { qr, n } = qrModules(url), quiet = 4, total = n + quiet * 2;
	let d = "";
	for (let r = 0; r < n; r++) {
		let c = 0;
		while (c < n) {
			if (!qr.isDark(r, c)) { c++; continue; }
			let e = c; while (e < n && qr.isDark(r, e)) e++;
			d += `M${c + quiet} ${r + quiet}h${e - c}v1h${c - e}z`;
			c = e;
		}
	}
	const w = n * LOGO_SHARE, h = w * QR_LOGO.height / QR_LOGO.width;
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="1024" height="1024" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path d="${d}" fill="#000"/><image href="${QR_LOGO.src}" x="${(total - w) / 2}" y="${(total - h) / 2}" width="${w}" height="${h}"/></svg>`;
}

const pngOf = (canvas: HTMLCanvasElement) => new Promise<Blob>((ok, fail) => canvas.toBlob((b) => (b ? ok(b) : fail(new Error("PNG not available"))), "image/png"));

export class QrModal extends Modal {
	constructor(app: App, private noteName: string, private notePath: string, private url: string) { super(app); }

	async onOpen() {
		const { contentEl } = this;
		this.titleEl.setText(`QR code · ${this.noteName}`);
		const canvas = await qrCanvas(this.url);
		canvas.addClass("linvau-qr");
		contentEl.appendChild(canvas);
		contentEl.createEl("p", { cls: "linvau-muted", text: `${this.url} — keeps working while you edit or pause the link; stops if you regenerate or unpublish it.` });
		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Copy image").onClick(async () => {
				try {
					await navigator.clipboard.write([new ClipboardItem({ "image/png": await pngOf(canvas) })]);
					new Notice("LINVAU: QR code copied.");
				} catch {
					new Notice("LINVAU: this device cannot copy images. Use “Save PNG to vault”.");
				}
			}))
			.addButton((b) => b.setButtonText("Save SVG to vault").onClick(async () => {
				try {
					const name = `${this.noteName.replace(/[\\/:*?"<>|#^[\]]/g, "-")} - QR.svg`;
					const path = await this.app.fileManager.getAvailablePathForAttachment(name, this.notePath);
					await this.app.vault.create(path, qrSvg(this.url));
					new Notice(`LINVAU: QR saved as ${path}`);
					this.close();
				} catch (e) {
					new Notice(`LINVAU: could not save the QR code (${e instanceof Error ? e.message : String(e)}).`);
				}
			}))
			.addButton((b) => b.setButtonText("Save PNG to vault").setCta().onClick(async () => {
				try {
					const name = `${this.noteName.replace(/[\\/:*?"<>|#^[\]]/g, "-")} - QR.png`;
					const path = await this.app.fileManager.getAvailablePathForAttachment(name, this.notePath);
					await this.app.vault.createBinary(path, await (await pngOf(canvas)).arrayBuffer());
					new Notice(`LINVAU: QR saved as ${path}`);
					this.close();
				} catch (e) {
					new Notice(`LINVAU: could not save the QR code (${e instanceof Error ? e.message : String(e)}).`);
				}
			}));
	}

	onClose() { this.contentEl.empty(); }
}
