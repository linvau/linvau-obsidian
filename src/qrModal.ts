import { App, Modal, Notice, Setting } from "obsidian";
import qrcode from "qrcode-generator";
import { QR_LOGO } from "./qrLogo";

/**
 * QR code of a link (PRD 6.8). It encodes the share link, so it survives edits and pauses and stops
 * working only when the link is regenerated or unpublished. Design (0.12.0): round data modules, rounded square
 * position markers, the LINVAU ink colour, and the wordmark on a clear white area in the centre. Error correction
 * level H (30 %) keeps it readable; the clear area covers about 5 % of the code.
 */
const INK = "#1a1820";
const LOGO_SHARE = 0.30; // wordmark width as a share of the code (without the quiet zone)
const DOT = 0.44;        // radius of a data dot, in modules (0.5 would make neighbours touch)
const QUIET = 4;

interface Layout {
	n: number;
	dots: [number, number][];
	/** Clear area in module coordinates, and the wordmark inside it. */
	clear: { x: number; y: number; w: number; h: number };
	logo: { x: number; y: number; w: number; h: number };
}

function layout(url: string): Layout {
	const qr = qrcode(0, "H");
	qr.addData(url);
	qr.make();
	const n = qr.getModuleCount();
	const lw = Math.max(Math.round(n * LOGO_SHARE), 9), lh = lw * QR_LOGO.height / QR_LOGO.width;
	// Clear area snapped to whole modules, centred, with one module of margin around the wordmark.
	const cw = Math.ceil(lw) + 2, ch = Math.ceil(lh) + 2;
	const cx = Math.floor((n - cw) / 2), cy = Math.floor((n - ch) / 2);
	const inFinder = (r: number, c: number) => (r < 8 && c < 8) || (r < 8 && c >= n - 8) || (r >= n - 8 && c < 8);
	const dots: [number, number][] = [];
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
		if (!qr.isDark(r, c) || inFinder(r, c)) continue;
		if (c >= cx && c < cx + cw && r >= cy && r < cy + ch) continue;
		dots.push([c, r]);
	}
	return { n, dots, clear: { x: cx, y: cy, w: cw, h: ch }, logo: { x: cx + (cw - lw) / 2, y: cy + (ch - lh) / 2, w: lw, h: lh } };
}

/** Path of a rounded rectangle (hand-built: Path2D.roundRect is missing in older mobile WebViews). */
function rr(x: number, y: number, w: number, h: number, r: number): string {
	return `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z`;
}

/** The three position markers: a thick rounded frame and a solid rounded square inside it. */
function finderPath(n: number): string {
	let d = "";
	for (const [fx, fy] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
		d += rr(fx, fy, 7, 7, 1.7) + rr(fx + 1, fy + 1, 5, 5, 0.9); // frame (even-odd: the second path is the hole)
		d += rr(fx + 2, fy + 2, 3, 3, 0.7);
	}
	return d;
}

/** Path of every data dot, as one string. */
function dotsPath(dots: [number, number][]): string {
	const r = DOT;
	return dots.map(([c, rw]) => `M${c + 0.5 - r} ${rw + 0.5}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`).join("");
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
	const L = layout(url), total = L.n + QUIET * 2, cell = Math.floor(size / total), px = cell * total;
	const canvas = createEl("canvas");
	canvas.width = canvas.height = px;
	const ctx = canvas.getContext("2d")!;
	ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, px, px);
	ctx.save();
	ctx.scale(cell, cell); ctx.translate(QUIET, QUIET);
	ctx.fillStyle = INK;
	ctx.fill(new Path2D(finderPath(L.n)), "evenodd");
	ctx.fill(new Path2D(dotsPath(L.dots)));
	ctx.restore();
	try {
		const logo = await loadLogo();
		ctx.drawImage(logo, (L.logo.x + QUIET) * cell, (L.logo.y + QUIET) * cell, L.logo.w * cell, L.logo.h * cell);
	} catch { /* without the wordmark the code is still valid */ }
	return canvas;
}

/** The same code as a vector image (the wordmark is embedded as an image). */
export function qrSvg(url: string): string {
	const L = layout(url), total = L.n + QUIET * 2;
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="1024" height="1024"><rect width="${total}" height="${total}" fill="#fff"/><g transform="translate(${QUIET} ${QUIET})" fill="${INK}"><path fill-rule="evenodd" d="${finderPath(L.n)}"/><path d="${dotsPath(L.dots)}"/><image href="${QR_LOGO.src}" x="${L.logo.x}" y="${L.logo.y}" width="${L.logo.w}" height="${L.logo.h}"/></g></svg>`;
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
