/**
 * `.ink`-Dateiformat v1.
 *
 * Im Speicher liegen Punkte als flaches Array `[x, y, p, x, y, p, …]` in Doc-Einheiten (p ∈ [0, 1]).
 * Auf Platte werden x/y mit `q` quantisiert, p auf 0..255 abgebildet und alles delta-codiert.
 * Jeder Strich steht in einer eigenen Zeile, damit Diffs und LiveSync-Chunks klein bleiben.
 */

/** Stift, Textmarker, Abdeckband (deckend, zum Lernen per Tippen aufdeckbar). */
export type Tool = "pen" | "hl" | "tape";
export type Space = "nb" | "page";
/** Palettenindex (siehe render/strokes.ts) oder eigene Farbe als `#rrggbb`. */
export type InkColor = number | string;

export function isInkColor(v: unknown): v is InkColor {
	return (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v));
}

export interface Stroke {
	id: string;
	tool: Tool;
	/** Palettenindex (0 = „Tinte“: Theme-Textfarbe bzw. Schwarz auf Arbeitsblättern) oder `#rrggbb`. */
	color: InkColor;
	/** Strichbreite in Doc-Einheiten. */
	size: number;
	points: number[];
	/** Kein echter Druck (Maus/Finger) – perfect-freehand simuliert ihn aus der Geschwindigkeit. */
	simulated?: boolean;
	/** Erkannte Form (Linie, Rechteck, …): scharfe Ecken, gleichmäßige Breite, nicht in die Texterkennung. */
	shape?: boolean;
}

export interface InkBackground {
	kind: "pdf" | "image";
	page?: number;
	/** Native Größe des Hintergrunds (PDF-Punkte bzw. Bildpixel) beim Anlegen. */
	pw: number;
	ph: number;
}

export interface OcrState {
	engine: string;
	lines: Record<string, string>;
	/** Hash des zuletzt von uns geschriebenen `text:`-Inhalts. */
	written: string;
	/** Beim Überprüfen korrigierte Segmente (Schlüssel wie `lines`) – gelten auch nach einem Engine-Wechsel. */
	fixed?: Record<string, string>;
}

export interface InkData {
	v: 1;
	id: string;
	space: Space;
	/** Logische Breite: im Heft-Modus immer NB_WIDTH, im Seiten-Modus die Hintergrundbreite. */
	w: number;
	h: number;
	bg?: InkBackground;
	strokes: Stroke[];
	ocr?: OcrState;
}

export const NB_WIDTH = 1000;
export const NB_MIN_HEIGHT = 400;
const Q = 10;

export class InkFormatError extends Error {}

export function createNotebook(id: string, h = NB_MIN_HEIGHT): InkData {
	return { v: 1, id, space: "nb", w: NB_WIDTH, h, strokes: [] };
}

/** Arbeitsblatt: Koordinaten in nativen Einheiten des Hintergrunds (PDF-Punkte bzw. Bildpixel). */
export function createPage(id: string, bg: InkBackground): InkData {
	return { v: 1, id, space: "page", w: bg.pw, h: bg.ph, bg, strokes: [] };
}

export function encodePoints(points: number[], q = Q): number[] {
	const out: number[] = new Array(points.length);
	let px = 0;
	let py = 0;
	let pp = 0;
	for (let i = 0; i < points.length; i += 3) {
		const x = Math.round(points[i] * q);
		const y = Math.round(points[i + 1] * q);
		const p = Math.round(Math.min(1, Math.max(0, points[i + 2])) * 255);
		out[i] = x - px;
		out[i + 1] = y - py;
		out[i + 2] = p - pp;
		px = x;
		py = y;
		pp = p;
	}
	return out;
}

export function decodePoints(encoded: number[], q = Q): number[] {
	const out: number[] = new Array(encoded.length);
	let x = 0;
	let y = 0;
	let p = 0;
	for (let i = 0; i < encoded.length; i += 3) {
		x += encoded[i];
		y += encoded[i + 1];
		p += encoded[i + 2];
		out[i] = x / q;
		out[i + 1] = y / q;
		out[i + 2] = p / 255;
	}
	return out;
}

interface StoredStroke {
	id: string;
	t: Tool;
	c: InkColor;
	s: number;
	p: number[];
	sp?: 1;
	sh?: 1;
}

/**
 * Kodierte Zeile je Strich-Objekt. Striche sind unveränderlich (neue Form = neues Objekt), daher bleibt die
 * Zeile gültig – Speichern nach jedem Strich (Zusammenarbeit: sofort) kodiert nur noch die neuen.
 */
const lineCache = new WeakMap<Stroke, string>();

/** Kodierte Dateizeile eines Strichs (gecacht) – auch als exakter Vergleich „gleicher Strich in der Datei“. */
export function strokeLine(s: Stroke): string {
	let line = lineCache.get(s);
	if (line === undefined) {
		const stored: StoredStroke = { id: s.id, t: s.tool, c: s.color, s: s.size, p: encodePoints(s.points) };
		if (s.simulated) stored.sp = 1;
		if (s.shape) stored.sh = 1;
		line = JSON.stringify(stored);
		lineCache.set(s, line);
	}
	return line;
}

export function encodeInk(doc: InkData): string {
	const head: Record<string, unknown> = { v: doc.v, id: doc.id, space: doc.space, w: doc.w, h: doc.h, q: Q };
	if (doc.bg) head.bg = doc.bg;
	if (doc.ocr) head.ocr = doc.ocr;
	const strokes = doc.strokes.map(strokeLine);
	const headJson = JSON.stringify(head).slice(0, -1);
	return `${headJson},"strokes":[${strokes.length ? `\n${strokes.join(",\n")}\n` : ""}]}\n`;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function parseStoredStroke(s: StoredStroke, i: number, q: number): Stroke {
	if (typeof s?.id !== "string" || (s.t !== "pen" && s.t !== "hl" && s.t !== "tape") || !isInkColor(s.c) || !isNum(s.s)) {
		throw new InkFormatError(`Strich ${i} ungültig`);
	}
	if (!Array.isArray(s.p) || s.p.length % 3 !== 0 || !s.p.every(isNum)) {
		throw new InkFormatError(`Punkte von Strich ${i} ungültig`);
	}
	const stroke: Stroke = { id: s.id, tool: s.t, color: s.c, size: s.s, points: decodePoints(s.p, q) };
	if (s.sp) stroke.simulated = true;
	if (s.sh) stroke.shape = true;
	return stroke;
}

/**
 * Schneller Dekodierer für das Standard-Zeilenformat von `encodeInk`:
 * bekannte Striche (`known`) mit identischer Dateizeile werden ohne JSON.parse / decodePoints / re-encode
 * direkt wiederverwendet; neu gelesene Striche landen direkt im `lineCache`. Fällt bei anderem Format
 * auf volles JSON.parse zurück.
 */
function decodeInkFast(text: string, known?: readonly Stroke[]): InkData | null {
	const nl = text.indexOf("\n");
	if (nl === -1) return null;
	const first = text.slice(0, nl);
	if (!first.endsWith(',"strokes":[')) return null;
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(first.slice(0, -12) + "}") as Record<string, unknown>;
	} catch {
		return null;
	}
	if (raw?.v !== 1 || typeof raw.id !== "string" || (raw.space !== "nb" && raw.space !== "page") || !isNum(raw.w) || !isNum(raw.h) || raw.w <= 0 || raw.h <= 0) {
		return null;
	}
	const q = isNum(raw.q) && raw.q > 0 ? raw.q : Q;
	let end = text.length;
	while (end > nl && (text.charCodeAt(end - 1) === 10 || text.charCodeAt(end - 1) === 13)) end--;
	if (!text.slice(end - 2, end).startsWith("]}")) return null;
	end -= 2;
	if (end > nl && text.charCodeAt(end - 1) === 10) end--;
	if (end > nl && text.charCodeAt(end - 1) === 13) end--;

	let byId: Map<string, Stroke> | null = null;
	if (known?.length && q === Q) {
		byId = new Map();
		for (const s of known) if (!byId.has(s.id)) byId.set(s.id, s);
	}
	const strokes: Stroke[] = [];
	let pos = nl + 1;
	while (pos < end) {
		let lineEnd = text.indexOf("\n", pos);
		if (lineEnd === -1 || lineEnd > end) lineEnd = end;
		let e = lineEnd;
		if (e > pos && text.charCodeAt(e - 1) === 13) e--;
		if (e > pos && text.charCodeAt(e - 1) === 44 /* , */) e--;
		const line = text.slice(pos, e);
		pos = lineEnd + 1;
		if (!line.startsWith('{"id":"') || !line.endsWith("}")) return null;
		const quote = line.indexOf('"', 7);
		if (quote === -1) return null;
		const id = line.slice(7, quote);
		if (id.includes("\\")) return null;
		const prev = byId?.get(id);
		if (prev && strokeLine(prev) === line) {
			strokes.push(prev);
			continue;
		}
		let parsed: StoredStroke;
		try {
			parsed = JSON.parse(line) as StoredStroke;
		} catch {
			return null;
		}
		const stroke = parseStoredStroke(parsed, strokes.length, q);
		if (q === Q) lineCache.set(stroke, line);
		strokes.push(stroke);
	}
	const doc: InkData = { v: 1, id: raw.id, space: raw.space, w: raw.w, h: raw.h, strokes };
	if (raw.bg) doc.bg = raw.bg as InkBackground;
	if (raw.ocr) doc.ocr = raw.ocr as OcrState;
	return doc;
}

export function decodeInk(text: string, known?: readonly Stroke[]): InkData {
	const fast = decodeInkFast(text, known);
	if (fast) return fast;
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(text);
	} catch (e) {
		throw new InkFormatError(`Kein gültiges JSON: ${(e as Error).message}`);
	}
	if (raw?.v !== 1) throw new InkFormatError(`Unbekannte Version: ${String(raw?.v)}`);
	if (typeof raw.id !== "string") throw new InkFormatError("id fehlt");
	if (raw.space !== "nb" && raw.space !== "page") throw new InkFormatError("space ungültig");
	if (!isNum(raw.w) || !isNum(raw.h) || raw.w <= 0 || raw.h <= 0) throw new InkFormatError("w/h ungültig");
	const q = isNum(raw.q) && raw.q > 0 ? raw.q : Q;
	if (!Array.isArray(raw.strokes)) throw new InkFormatError("strokes fehlt");

	const strokes = (raw.strokes as StoredStroke[]).map((s, i) => parseStoredStroke(s, i, q));

	const doc: InkData = { v: 1, id: raw.id, space: raw.space, w: raw.w, h: raw.h, strokes };
	if (raw.bg) doc.bg = raw.bg as InkBackground;
	if (raw.ocr) doc.ocr = raw.ocr as OcrState;
	return doc;
}
