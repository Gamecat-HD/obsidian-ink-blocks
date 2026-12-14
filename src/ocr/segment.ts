import type { Stroke } from "../model/ink-format";
import { fnv1a } from "../util/hash";

/** Rohe Bounding-Box der Punkte (ohne Strichbreite). */
export interface Box {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

/** Ein zusammenhängendes Stück einer Zeile, das als ein Bild erkannt wird. */
export interface Segment {
	strokes: Stroke[];
	box: Box;
	/** Cache-Schlüssel: Hash der (unveränderlichen) Stroke-IDs. */
	key: string;
}

export interface SegmentOptions {
	/** Max. Breite/Höhe eines Segments, bevor es geteilt wird (Modell-Maximalbreite). */
	maxAspect: number;
	/**
	 * Horizontale Lücke in Zeilenhöhen, ab der ein neues Segment beginnt – z. B. getrennte Antwortfelder.
	 * Bezug ist die Zeilenhöhe, nicht die Strichhöhe: Druckbuchstaben bestehen aus kurzen Strichen,
	 * Wortabstände sollen im Segment bleiben (das Modell erkennt Leerzeichen selbst).
	 */
	gapFactor: number;
}

/** Kleine Striche weiter als so viele Referenzhöhen von jeder Zeile entfernt werden ignoriert. */
const STRAY_FACTOR = 1;

const DEFAULTS: SegmentOptions = { maxAspect: 16, gapFactor: 1.5 };

const strokeBoxCache = new WeakMap<Stroke, Box>();

function strokeBox(s: Stroke): Box {
	let b = strokeBoxCache.get(s);
	if (b) return b;
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	const p = s.points;
	for (let i = 0; i < p.length; i += 3) {
		const x = p[i];
		const y = p[i + 1];
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
	}
	b = { minX, minY, maxX, maxY };
	strokeBoxCache.set(s, b);
	return b;
}

export function boxOf(strokes: Stroke[]): Box {
	if (strokes.length === 1) return strokeBox(strokes[0]);
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (let i = 0; i < strokes.length; i++) {
		const b = strokeBox(strokes[i]);
		if (b.minX < minX) minX = b.minX;
		if (b.maxX > maxX) maxX = b.maxX;
		if (b.minY < minY) minY = b.minY;
		if (b.maxY > maxY) maxY = b.maxY;
	}
	return { minX, minY, maxX, maxY };
}

const height = (b: Box) => b.maxY - b.minY;

function makeSegment(strokes: Stroke[]): Segment {
	return { strokes, box: boxOf(strokes), key: fnv1a(strokes.map((s) => s.id).sort().join(",")) };
}

/** Typische Höhe eines Buchstabens/Wortteils – Bezug für Zeilenabstand, Lücken und Rastergröße. */
export function referenceHeight(strokes: Stroke[]): number {
	const heights: number[] = [];
	for (let i = 0; i < strokes.length; i++) {
		const h = height(strokeBox(strokes[i]));
		if (h > 0) heights.push(h);
	}
	if (!heights.length) return 10;
	heights.sort((a, b) => a - b);
	// Pünktchen und Kommas (unteres Viertel) nicht mitzählen
	return Math.max(4, heights[Math.floor((heights.length + Math.floor(heights.length / 4)) / 2)]);
}

interface Line {
	strokes: Stroke[];
	minY: number;
	maxY: number;
}

/** Striche → Zeilen (oben nach unten) → Segmente (links nach rechts). Nur Stift, kein Textmarker. */
export function segmentLines(all: Stroke[], options: Partial<SegmentOptions> = {}): Segment[][] {
	const opts = { ...DEFAULTS, ...options };
	const strokes = all.filter((s) => s.tool === "pen" && !s.shape && s.points.length);
	if (!strokes.length) return [];
	const H = referenceHeight(strokes);
	const isSmall = (s: Stroke) => {
		const b = strokeBox(s);
		return b.maxY - b.minY < 0.3 * H && b.maxX - b.minX < 0.6 * H;
	};
	const cy = (b: Box) => (b.minY + b.maxY) / 2;

	const lines: Line[] = [];
	const big: Stroke[] = [];
	const small: Stroke[] = [];
	for (let i = 0; i < strokes.length; i++) {
		const s = strokes[i];
		if (isSmall(s)) small.push(s);
		else big.push(s);
	}
	big.sort((a, b) => cy(strokeBox(a)) - cy(strokeBox(b)));
	for (let i = 0; i < big.length; i++) {
		const s = big[i];
		const b = strokeBox(s);
		const bCy = cy(b);
		const bH = b.maxY - b.minY;
		let best: Line | null = null;
		let bestScore = 0;
		// `big` ist nach cy sortiert → rückwärts suchen trifft die passende Zeile meist in 1–2 Schritten.
		for (let li = lines.length - 1; li >= 0; li--) {
			const line = lines[li];
			const overlap = Math.min(b.maxY, line.maxY) - Math.max(b.minY, line.minY);
			const ratio = overlap / Math.max(1e-6, Math.min(bH, line.maxY - line.minY) || H);
			const close = Math.abs(bCy - (line.minY + line.maxY) / 2) < 0.5 * H;
			const score = Math.max(ratio, close ? 0.5 : 0);
			if (score >= 0.5 && score > bestScore) {
				best = line;
				bestScore = score;
			}
			// Deutlich oberhalb dieser Zeile: frühere Zeilen sind noch weiter oben.
			if (line.maxY < b.minY && bCy - (line.minY + line.maxY) / 2 >= 1.5 * H) break;
		}
		if (best) {
			best.strokes.push(s);
			if (b.minY < best.minY) best.minY = b.minY;
			if (b.maxY > best.maxY) best.maxY = b.maxY;
		} else {
			lines.push({ strokes: [s], minY: b.minY, maxY: b.maxY });
		}
	}

	// Kleine Striche (i-Punkte, Umlaut-Punkte, Kommas) zur nächstgelegenen Zeile; bei Gleichstand die untere.
	// Liegt ein kleiner Strich weiter als eine Zeilenhöhe von jeder Zeile weg, ist er ein versehentlicher Tupfer:
	// mitgenommen würde er die Box der Zeile aufblähen und die ganze Zeile beim Rastern stauchen.
	for (let i = 0; i < small.length; i++) {
		const s = small[i];
		const y = cy(strokeBox(s));
		if (!lines.length) {
			lines.push({ strokes: [s], minY: y, maxY: y });
			continue;
		}
		let best = lines[0];
		let bestDist = Infinity;
		for (let li = 0; li < lines.length; li++) {
			const line = lines[li];
			const d = y < line.minY ? line.minY - y : y > line.maxY ? (y - line.maxY) * 1.5 : 0;
			if (d < bestDist || (d === bestDist && line.minY > best.minY)) {
				best = line;
				bestDist = d;
			}
		}
		if (bestDist > STRAY_FACTOR * H) continue;
		best.strokes.push(s);
	}

	lines.sort((a, b) => a.minY - b.minY);
	return lines.map((line) => splitLine(line.strokes, Math.max(H, line.maxY - line.minY), opts));
}

function splitLine(strokes: Stroke[], lineHeight: number, opts: SegmentOptions): Segment[] {
	const sorted = [...strokes].sort((a, b) => strokeBox(a).minX - strokeBox(b).minX);
	const groups: Stroke[][] = [];
	let current: Stroke[] = [];
	let right = -Infinity;
	for (let i = 0; i < sorted.length; i++) {
		const s = sorted[i];
		const b = strokeBox(s);
		if (current.length && b.minX - right > opts.gapFactor * lineHeight) {
			groups.push(current);
			current = [];
			right = -Infinity;
		}
		current.push(s);
		if (b.maxX > right) right = b.maxX;
	}
	if (current.length) groups.push(current);
	return groups.flatMap((g) => splitWide(g, lineHeight, opts));
}

/** Zu breite Segmente an der größten Lücke nahe der Mitte teilen (rekursiv). */
function splitWide(strokes: Stroke[], H: number, opts: SegmentOptions): Segment[] {
	const seg = makeSegment(strokes);
	const h = Math.max(height(seg.box), H);
	if ((seg.box.maxX - seg.box.minX) / h <= opts.maxAspect || strokes.length < 2) return [seg];
	const sorted = [...strokes].sort((a, b) => strokeBox(a).minX - strokeBox(b).minX);
	const mid = (seg.box.minX + seg.box.maxX) / 2;
	const width = seg.box.maxX - seg.box.minX;
	let bestIdx = Math.floor(sorted.length / 2);
	let bestScore = -Infinity;
	let right = strokeBox(sorted[0]).maxX;
	for (let i = 1; i < sorted.length; i++) {
		const b = strokeBox(sorted[i]);
		const left = b.minX;
		const gap = left - right;
		const score = gap - (Math.abs(left - mid) / width) * H; // Lücke groß, nahe der Mitte
		if (score > bestScore) {
			bestScore = score;
			bestIdx = i;
		}
		if (b.maxX > right) right = b.maxX;
	}
	return [
		...splitWide(sorted.slice(0, bestIdx), H, opts),
		...splitWide(sorted.slice(bestIdx), H, opts),
	];
}
