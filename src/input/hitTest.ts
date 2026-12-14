import type { Stroke } from "../model/ink-format";
import { strokeBounds } from "../model/ops";

/** Quadrat des Abstands Punkt → Strecke (spart Math.hypot/sqrt in inneren Schleifen). */
function pointSegmentDist2(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax;
	const dy = by - ay;
	const len2 = dx * dx + dy * dy;
	const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
	const ex = px - (ax + t * dx);
	const ey = py - (ay + t * dy);
	return ex * ex + ey * ey;
}

/** Abstand Punkt → Strecke. */
export function pointSegmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	return Math.sqrt(pointSegmentDist2(px, py, ax, ay, bx, by));
}

function segmentsIntersect(
	ax: number, ay: number, bx: number, by: number,
	cx: number, cy: number, dx: number, dy: number,
): boolean {
	const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
	const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
	const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
	const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
	return d1 * d2 < 0 && d3 * d4 < 0;
}

function segmentDist2(
	ax: number, ay: number, bx: number, by: number,
	cx: number, cy: number, dx: number, dy: number,
): number {
	if (segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
	return Math.min(
		pointSegmentDist2(ax, ay, cx, cy, dx, dy),
		pointSegmentDist2(bx, by, cx, cy, dx, dy),
		pointSegmentDist2(cx, cy, ax, ay, bx, by),
		pointSegmentDist2(dx, dy, ax, ay, bx, by),
	);
}

/** Minimaler Abstand zweier Strecken. */
export function segmentDistance(
	ax: number, ay: number, bx: number, by: number,
	cx: number, cy: number, dx: number, dy: number,
): number {
	return Math.sqrt(segmentDist2(ax, ay, bx, by, cx, cy, dx, dy));
}

/** Trifft die Radierer-Strecke (x1,y1)→(x2,y2) mit Radius `radius` den Strich? */
export function eraserHits(stroke: Stroke, x1: number, y1: number, x2: number, y2: number, radius: number): boolean {
	const b = strokeBounds(stroke);
	const minX = x1 < x2 ? x1 : x2;
	const maxX = x1 > x2 ? x1 : x2;
	const minY = y1 < y2 ? y1 : y2;
	const maxY = y1 > y2 ? y1 : y2;
	if (maxX + radius < b.minX || minX - radius > b.maxX || maxY + radius < b.minY || minY - radius > b.maxY) {
		return false;
	}
	const tol = radius + stroke.size / 2;
	const tol2 = tol * tol;
	const p = stroke.points;
	if (p.length === 3) return pointSegmentDist2(p[0], p[1], x1, y1, x2, y2) <= tol2;
	for (let i = 3; i < p.length; i += 3) {
		const ax = p[i - 3];
		const ay = p[i - 2];
		const bx = p[i];
		const by = p[i + 1];
		// Segment-AABB-Vorprüfung spart 4 Projektionen für entfernte Segmente.
		if ((ax > bx ? ax : bx) + tol < minX || (ax < bx ? ax : bx) - tol > maxX) continue;
		if ((ay > by ? ay : by) + tol < minY || (ay < by ? ay : by) - tol > maxY) continue;
		if (segmentDist2(x1, y1, x2, y2, ax, ay, bx, by) <= tol2) return true;
	}
	return false;
}

/**
 * Präziser Radierer: teilt einen Strich dort, wo die Radierer-Strecke ihn berührt. Liefert die übrigen Stücke
 * (jeweils mit neuer ID aus `newId`) oder `null`, wenn der Strich nicht berührt wird. Lange Segmente werden
 * vorher verdichtet, damit auch Formen mit weit auseinanderliegenden Stützpunkten sauber getrennt werden.
 */
export function splitStroke(
	stroke: Stroke,
	x1: number, y1: number, x2: number, y2: number,
	radius: number,
	newId: () => string,
): Stroke[] | null {
	if (!eraserHits(stroke, x1, y1, x2, y2, radius)) return null;
	const tol = radius + stroke.size * 0.4;
	const tol2 = tol * tol;
	const p = densify(stroke.points, Math.max(0.5, radius / 2));
	const keep: boolean[] = new Array(p.length / 3);
	let removedAny = false;
	for (let i = 0, j = 0; i < p.length; i += 3, j++) {
		const hit = pointSegmentDist2(p[i], p[i + 1], x1, y1, x2, y2) <= tol2;
		keep[j] = !hit;
		if (hit) removedAny = true;
	}
	if (!removedAny) return null;
	const pieces: Stroke[] = [];
	let run: number[] = [];
	const flush = () => {
		// Einzelne Restpunkte wären nur Krümel.
		if (run.length >= 6) pieces.push({ ...stroke, id: newId(), points: run });
		run = [];
	};
	keep.forEach((k, j) => {
		if (k) run.push(p[j * 3], p[j * 3 + 1], p[j * 3 + 2]);
		else flush();
	});
	flush();
	return pieces;
}

/** Zwischenpunkte einfügen, bis kein Segment länger als `step` ist (Druck linear interpoliert). */
export function densify(points: number[], step: number): number[] {
	const out: number[] = [];
	for (let i = 0; i < points.length; i += 3) {
		if (i > 0) {
			const [ax, ay, ap] = [points[i - 3], points[i - 2], points[i - 1]];
			const [bx, by, bp] = [points[i], points[i + 1], points[i + 2]];
			const n = Math.ceil(Math.hypot(bx - ax, by - ay) / step);
			for (let k = 1; k < n; k++) {
				const t = k / n;
				out.push(ax + (bx - ax) * t, ay + (by - ay) * t, ap + (bp - ap) * t);
			}
		}
		out.push(points[i], points[i + 1], points[i + 2]);
	}
	return out;
}
