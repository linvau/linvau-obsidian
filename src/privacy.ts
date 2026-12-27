/**
 * What must never leave the author's note: private comments, properties, and the names of notes and files
 * that are not shared. The same rules run in the plugin (before anything is sent) and in the API (second barrier).
 */

/** Stands for the name of something that is not shared. */
const HIDDEN = "\u2026";
const SHOWN = "[\u2026]";

const CODE_OR_COMMENT = /(^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n {0,3}\2[`~]*[ \t]*(?=\n|$)|$(?![\s\S]))|$(?![\s\S]))|(`+)(?:(?!\n[ \t]*\n)[\s\S])*?[^`]\3(?!`)|\\[`%<])|%%[\s\S]*?(?:%%|$(?![\s\S]))|<!--[\s\S]*?(?:-->|$(?![\s\S]))/gm;

/** Removes %% Obsidian %% and HTML comments. Code is left alone; a comment may contain code. */
export function stripComments(md: string): string {
	return md.replace(CODE_OR_COMMENT, (_m, code: string | undefined) => code ?? "");
}

const CODE = /(^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n {0,3}\2[`~]*[ \t]*(?=\n|$)|$(?![\s\S]))|$(?![\s\S]))|(`+)(?:(?!\n[ \t]*\n)[\s\S])*?[^`]\3(?!`))/gm;

function outsideCode(md: string, fn: (text: string) => string): string {
	let out = "", last = 0;
	for (const m of md.matchAll(CODE)) {
		out += fn(md.slice(last, m.index)) + m[0];
		last = m.index +  m[0].length;
	}
	return out + fn(md.slice(last));
}

const baseName = (p: string) => p.split("/").pop()!.replace(/\.md$/i, "").trim().toLowerCase();

/**
 * Hides the names of notes that are not linked for readers. `[[Name]]` becomes `[[…]]` and
 * `[[Name|text]]` becomes `[[…|text]]`, so the reader still marks them as unavailable.
 * Links the author approved are already ordinary web links at this point and are not touched.
 */
export function maskPrivate(md: string, selfName = ""): string {
	const self = selfName.trim().toLowerCase();
	return outsideCode(md, (text) => text
		.replace(/(!?)\[\[([^[\]\n]+?)\]\]/g, (m: string, embed: string, inner: string) => {
			if (embed) return "![[linvau-not-published]]";
			const sep = inner.match(/\\?\|/);
			const target = sep ? inner.slice(0, sep.index) : inner;
			const alias = sep ? inner.slice(sep.index! + sep[0].length).trim() : "";
			const hash = target.indexOf("#");
			const name = (hash < 0 ? target : target.slice(0, hash)).trim();
			// A link inside the same note names nothing private.
			if (!name || (self && baseName(name) === self)) return m;
			return alias ? `[[${HIDDEN}${sep![0]}${alias}]]` : `[[${HIDDEN}]]`;
		})
		// [text](Other%20note.md): the address carries the name of a note.
		.replace(/(!?)\[([^[\]\n]*)\]\((<[^>\n]+\.md(?:#[^>\n]*)?>|(?![a-z][a-z0-9+.-]*:)[^)\s]+\.md(?:#[^)\s]*)?)(?:\s+"[^"\n]*")?\)/gi, (m: string, bang: string, label: string, dest: string) => {
			if (bang) return m;
			let path = dest.replace(/^<|>$/g, "").split("#")[0];
			try { path = decodeURIComponent(path); } catch { /* as written */ }
			return !label.trim() || baseName(label) === baseName(path) ? SHOWN : label;
		}));
}

/** What an AI may read: only what a reader of the note would see. */
export function forAi(md: string, selfName = ""): string {
	// Properties are removed only if the block looks like them, so a note that opens with a divider line is kept whole.
	let text = md.replace(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?\r?\n)??---[ \t]*(?:\r?\n|$)/,
		(m: string, block: string | undefined) => (!block?.trim() || /^[^\s#>|*`[-][^\n]*?:(\s|$)/m.test(block) ? "" : m));
	text = maskPrivate(stripComments(text.replace(/\r\n/g, "\n")), selfName);
	return outsideCode(text, (t) => t
		.replace(/!\[\[linvau-not-published\]\]/g, SHOWN)
		.replace(/\[\[([^[\]\n]*?)\]\]/g, (_m: string, inner: string) => {
			const sep = inner.match(/\\?\|/);
			if (sep) return inner.slice(sep.index! + sep[0].length) || SHOWN;
			return inner.startsWith("#") ? inner.slice(1) : SHOWN;
		})
		// Local images and files: their paths are file names.
		.replace(/!\[[^\]\n]*\]\((?!https:|http:)(?:<[^>\n]*>|[^)\n]*)\)/gi, SHOWN)
		.replace(/(!?)\[([^[\]\n]*)\]\((?!https?:|mailto:|#)(?:<[^>\n]*>|[^)\n]*)\)/gi, (m: string, bang: string, label: string) => (bang ? m : label))
		.replace(/<(img|video|audio|source|embed|iframe)\b[^>]*?\bsrc\s*=\s*(?!["']?https?:)[^>]*>/gi, SHOWN));
}
