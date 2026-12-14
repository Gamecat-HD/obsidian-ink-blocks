import type { Stroke } from "../model/ink-format";
import { strokeBounds, type Bounds } from "../model/ops";

/** Höhe/Breite einer Gitterzelle (Doc-Einheiten). Kleine Bereiche treffen 1–2 Zellen statt der ganzen Zeilenbreite. */
const BAND_Y = 64;
const BAND_X = 128;
/** Striche, die mehr Zellen überspannen, landen in einer eigenen Liste (z. B. riesig skalierte Auswahl). */
const MAX_CELLS = 256;
/** Negative X-Koordinaten abbilden, ohne mit positiven Zellen zu kollidieren. */
const X_BIAS = 16;
const MAX_X_COL = 4096;

/**
 * 2D-Raumindex der Striche eines Dokuments (Y-Bänder × X-Spalten) samt flacher Float32-Bounds.
 * Neuzeichnen, Radierer, Blame-Hover und Vorschlag-Layout fragen nur die Striche im betroffenen Bereich ab.
 *
 * `sync` hängt neu angefügte Striche inkrementell an (O(Δ) statt komplettem Neuaufbau beim Zeichnen) und baut
 * nur bei Entfernungen oder Änderungen mittendrin neu auf.
 */
export class StrokeIndex {
	private strokes: Stroke[] = [];
	/** Y-Band → X-Spalte → Strich-Indizes (aufsteigend, eindeutig je Zelle) */
	private rows: (number[][] | undefined)[] = [];
	private wide: number[] = [];
	private bMinX = new Float32Array(0);
	private bMaxX = new Float32Array(0);
	private bMinY = new Float32Array(0);
	private bMaxY = new Float32Array(0);
	private stamp = new Uint32Array(0);
	private gen = 0;

	/** Mit der aktuellen Strichliste abgleichen; `true`, wenn der Index aktualisiert wurde. */
	sync(list: readonly Stroke[]): boolean {
		const cur = this.strokes;
		const prevLen = cur.length;
		const nextLen = list.length;
		if (prevLen === nextLen) {
			let same = true;
			for (let i = 0; i < nextLen; i++) {
				if (cur[i] !== list[i]) {
					same = false;
					break;
				}
			}
			if (same) return false;
		} else if (nextLen > prevLen && prevLen > 0) {
			// Häufigster Fall beim Schreiben: nur hinten neue Striche angehängt → inkrementell nachführen.
			let prefixSame = true;
			for (let i = 0; i < prevLen; i++) {
				if (cur[i] !== list[i]) {
					prefixSame = false;
					break;
				}
			}
			if (prefixSame) {
				this.ensureCapacity(nextLen);
				for (let i = prevLen; i < nextLen; i++) {
					const s = list[i];
					cur.push(s);
					this.insert(i, s);
				}
				return true;
			}
		}
		this.build(list);
		return true;
	}

	/** Stand beim letzten Abgleich (Doc-Reihenfolge). */
	get list(): readonly Stroke[] {
		return this.strokes;
	}

	private ensureCapacity(n: number) {
		if (this.stamp.length >= n) return;
		const cap = Math.max(64, n * 2);
		const growF = (old: Float32Array) => {
			const next = new Float32Array(cap);
			next.set(old);
			return next;
		};
		const nextStamp = new Uint32Array(cap);
		nextStamp.set(this.stamp);
		this.stamp = nextStamp;
		this.bMinX = growF(this.bMinX);
		this.bMaxX = growF(this.bMaxX);
		this.bMinY = growF(this.bMinY);
		this.bMaxY = growF(this.bMaxY);
	}

	private insert(i: number, s: Stroke) {
		const b = strokeBounds(s);
		this.bMinX[i] = b.minX;
		this.bMaxX[i] = b.maxX;
		this.bMinY[i] = b.minY;
		this.bMaxY[i] = b.maxY;
		const loY = Math.max(0, Math.floor(b.minY / BAND_Y));
		const hiY = Math.floor(b.maxY / BAND_Y);
		const loX = Math.max(0, Math.floor(b.minX / BAND_X) + X_BIAS);
		const hiX = Math.floor(b.maxX / BAND_X) + X_BIAS;
		if (!(hiY >= loY && hiX >= loX) || hiX >= MAX_X_COL || (hiY - loY + 1) * (hiX - loX + 1) > MAX_CELLS) {
			this.wide.push(i);
			return;
		}
		for (let y = loY; y <= hiY; y++) {
			let row = this.rows[y];
			if (!row) this.rows[y] = row = [];
			for (let x = loX; x <= hiX; x++) {
				let cell = row[x];
				if (!cell) row[x] = cell = [];
				cell.push(i);
			}
		}
	}

	private build(list: readonly Stroke[]) {
		this.strokes = list.slice();
		this.rows = [];
		this.wide = [];
		this.ensureCapacity(list.length);
		this.stamp.fill(0);
		this.gen = 0;
		for (let i = 0; i < list.length; i++) this.insert(i, list[i]);
	}

	/**
	 * Striche, deren Bounds den Bereich berühren – in Doc-Reihenfolge (wichtig für die Malreihenfolge).
	 * Gleiche Bedingung wie vorher der Filter über alle Striche.
	 */
	query(top: number, bottom: number, left = -Infinity, right = Infinity): Stroke[] {
		const rows = this.rows;
		const loY = Math.max(0, Math.floor(top / BAND_Y));
		const hiY = Math.min(rows.length - 1, Math.max(0, Math.floor(bottom / BAND_Y)));
		const finiteX = Number.isFinite(left) && Number.isFinite(right);
		const loX = finiteX ? Math.max(0, Math.floor(left / BAND_X) + X_BIAS) : 0;
		const hiX = finiteX ? Math.max(0, Math.floor(right / BAND_X) + X_BIAS) : Infinity;

		const minX = this.bMinX;
		const maxX = this.bMaxX;
		const minY = this.bMinY;
		const maxY = this.bMaxY;
		const strokes = this.strokes;

		// Einzelzellen-Schnellpfad (Live-Strich-Spitze, Radierer, Hover): Indizes sind bereits eindeutig & sortiert.
		if (loY === hiY && loX === hiX && this.wide.length === 0) {
			const cell = rows[loY]?.[loX];
			if (!cell) return [];
			const res: Stroke[] = [];
			for (let j = 0; j < cell.length; j++) {
				const i = cell[j];
				if (maxY[i] >= top && minY[i] <= bottom && maxX[i] >= left && minX[i] <= right) res.push(strokes[i]);
			}
			return res;
		}

		const out: number[] = [];
		if (++this.gen === 0xffffffff) {
			this.stamp.fill(0);
			this.gen = 1;
		}
		const gen = this.gen;
		const stamp = this.stamp;
		const take = (i: number) => {
			if (stamp[i] === gen) return;
			stamp[i] = gen;
			if (maxY[i] < top || minY[i] > bottom || maxX[i] < left || minX[i] > right) return;
			out.push(i);
		};

		for (let y = loY; y <= hiY; y++) {
			const row = rows[y];
			if (!row) continue;
			const endX = Math.min(row.length - 1, hiX);
			for (let x = loX; x <= endX; x++) {
				const cell = row[x];
				if (cell) for (let j = 0; j < cell.length; j++) take(cell[j]);
			}
		}
		for (let j = 0; j < this.wide.length; j++) take(this.wide[j]);
		if (out.length > 1) out.sort((a, b) => a - b);
		const res: Stroke[] = new Array(out.length);
		for (let j = 0; j < out.length; j++) res[j] = strokes[out[j]];
		return res;
	}
}

/**
 * Bereiche, die sich zwischen zwei Strichlisten unterscheiden (entfernte und hinzugekommene Striche, per
 * Objektidentität). `null`, wenn sich die Reihenfolge gemeinsamer Striche geändert hat – dann alles neu malen
 * (überlappende Striche verschiedener Farben lägen sonst falsch übereinander).
 */
export function strokeDiff(before: readonly Stroke[], after: readonly Stroke[]): Bounds[] | null {
	// Gemeinsamer Anfang und Schluss (der Normalfall: ein Strich hinzu oder ein paar entfernt) ohne Mengen
	const n = Math.min(before.length, after.length);
	let a = 0;
	while (a < n && before[a] === after[a]) a++;
	let z = 0;
	while (z < n - a && before[before.length - 1 - z] === after[after.length - 1 - z]) z++;
	const b = before.slice(a, before.length - z);
	const c = after.slice(a, after.length - z);
	if (!b.length && !c.length) return [];
	const inB = new Set(b);
	const inC = new Set(c);
	const dirty: Bounds[] = [];
	for (const s of b) if (!inC.has(s)) dirty.push(strokeBounds(s));
	for (const s of c) if (!inB.has(s)) dirty.push(strokeBounds(s));
	let j = 0;
	for (const s of b) {
		if (!inC.has(s)) continue;
		while (j < c.length && !inB.has(c[j])) j++;
		if (c[j] !== s) return null;
		j++;
	}
	return dirty;
}
