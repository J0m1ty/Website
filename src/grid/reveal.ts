// Decoding components in and out of the background.
//
// A front passes through the component: on one side is the background, at
// the front a bright 0/1, behind it a short trail of fading digits, and past
// that the component itself. Two shapes:
//   fall: the front falls top to bottom like a rain stream (the boot sequence)
//   ring: the front spreads out from a point (the splash transition)
// With `hide`, it runs the other way round: the component is there until the
// front reaches it, and gone after.

import { CellBuffer, mix, SPACE, TRANSPARENT } from './buffer';
import { P } from './palette';
import { hash } from './hash';
import type { Metrics } from './metrics';
import type { CellRect } from './scene';

export const BOOT_DELAY = 0.2;      // seconds before the first component starts
export const BOOT_STAGGER = 0.3;    // seconds between one component starting and the next

interface Front {
    speed: number;      // rows per second
    trail: number;      // rows of digits behind the front
    jitter: number;     // rows: how ragged the front is
}
const FALL: Front = { speed: 16, trail: 4, jitter: 5 };
const RING: Front = { speed: 40, trail: 7, jitter: 3 };


type RingShape = { kind: 'ring'; x: number; y: number; aspect: number };  // centre in buffer cells; cell width / height
export type RevealShape = { kind: 'fall' } | RingShape;

export interface Reveal { start: number; seed: number; shape: RevealShape; hide?: boolean }

const front = (rv: Reveal) => (rv.shape.kind === 'ring' ? RING : FALL);

// The ring's edge wobbles smoothly with the angle (LOBES bumps around the
// circle) plus a little per-cell grain. Pure per-cell noise made the edge
// speckled: single cells finished early and showed as squares of card fill
// inside the band of digits, which stood out on the light theme.
const LOBES = 4;
const GRAIN = 0.4;      // share of the jitter that stays per-cell

/** Smooth noise in [0, 1) around a circle; `u` in turns. */
function ringNoise(u: number, seed: number) {
    const p = (((u % 1) + 1) % 1) * LOBES;
    const i = Math.floor(p), t = p - i;
    const a = hash(i % LOBES, seed, 3), b = hash((i + 1) % LOBES, seed, 3);
    return a + (b - a) * t * t * (3 - 2 * t);
}

/** How far (in rows) the front travels before reaching a cell. */
function distance(rv: Reveal, x: number, y: number, r: CellRect) {
    const f = front(rv);
    const s = rv.shape;
    if (s.kind === 'fall') return (y - r.row) + hash(x - r.col, rv.seed, 11) * f.jitter;
    return ringDistance(s, rv.seed, x, y);
}

function ringDistance(s: RingShape, seed: number, x: number, y: number) {
    const dx = (x + 0.5 - s.x) * s.aspect, dy = y + 0.5 - s.y;
    const wobble = ringNoise(Math.atan2(dy, dx) / (2 * Math.PI), seed) * (1 - GRAIN) + hash(x, y, seed) * GRAIN;
    return Math.sqrt(dx * dx + dy * dy) + wobble * RING.jitter;
}

// A ring's distances don't depend on the region or the time, so they're
// worked out once per buffer cell and shared by every region it passes
// through (they all share the one shape object).
interface RingTable { cols: number; rows: number; seed: number; d: Float64Array }
const ringTables = new WeakMap<RingShape, RingTable>();

/** distance(), from the ring's table where the cell is inside a cols x rows buffer. */
function distanceIn(rv: Reveal, x: number, y: number, r: CellRect, cols: number, rows: number) {
    const s = rv.shape;
    if (s.kind === 'fall' || x < 0 || y < 0 || x >= cols || y >= rows) return distance(rv, x, y, r);
    let t = ringTables.get(s);
    if (!t || t.cols !== cols || t.rows !== rows || t.seed !== rv.seed) {
        const d = new Float64Array(cols * rows);
        for (let yy = 0; yy < rows; yy++) {
            for (let xx = 0; xx < cols; xx++) d[yy * cols + xx] = ringDistance(s, rv.seed, xx, yy);
        }
        ringTables.set(s, (t = { cols, rows, seed: rv.seed, d }));
    }
    return t.d[y * cols + x];
}

/** The furthest any cell of the rect is from where the front starts, in rows. */
function reach(rv: Reveal, r: CellRect) {
    const s = rv.shape;
    if (s.kind === 'fall') return r.h;
    let max = 0;
    for (const [x, y] of [[r.col, r.row], [r.col + r.w, r.row], [r.col, r.row + r.h], [r.col + r.w, r.row + r.h]]) {
        max = Math.max(max, Math.hypot((x - s.x) * s.aspect, y - s.y));
    }
    return max;
}

/** Seconds from the start until the front has finished with the whole rect. */
export function revealLength(rv: Reveal, r: CellRect) {
    const f = front(rv);
    return (reach(rv, r) + f.jitter + f.trail) / f.speed;
}

export function revealDone(rv: Reveal, r: CellRect, t: number) {
    return t - rv.start >= revealLength(rv, r);
}

/**
 * How far the front is past a cell, 0 (not reached) to 1 (its trail has
 * gone by). For a fall, cells outside `r` count as its nearest cell.
 */
export function revealPassed(rv: Reveal, x: number, y: number, r: CellRect, t: number, buf: CellBuffer) {
    const f = front(rv);
    if (rv.shape.kind === 'fall') {
        x = Math.max(r.col, Math.min(r.col + r.w - 1, x));
        y = Math.max(r.row, Math.min(r.row + r.h - 1, y));
    }
    const e = t - rv.start - distanceIn(rv, x, y, r, buf.cols, buf.rows) / f.speed;
    const k = Math.max(0, Math.min(1, e / (f.trail / f.speed)));
    return rv.hide ? 1 - k : k;
}

/**
 * `buf` holds the component painted over `snap` (the same cells just before
 * it was painted). Cells the front says shouldn't show go back to `snap`;
 * cells in the trail get the falling digits.
 */
export function applyReveal(buf: CellBuffer, snap: CellBuffer, r: CellRect, rv: Reveal, t: number) {
    const f = front(rv);
    const trailTime = f.trail / f.speed;
    const flick = Math.floor(t * 12);
    for (let y = r.row; y < r.row + r.h; y++) {
        for (let x = r.col; x < r.col + r.w; x++) {
            if (!buf.has(x, y)) continue;
            const e = t - rv.start - distanceIn(rv, x, y, r, buf.cols, buf.rows) / f.speed;
            const shown = rv.hide ? e < 0 : e >= trailTime;
            if (shown) continue;
            const i = y * buf.cols + x;
            buf.copyCell(snap, i);
            if (e >= 0 && e < trailTime) trailCell(buf, i, x, y, 1 - e / trailTime, flick + rv.seed);
        }
    }
}

// The trail fades in a few fixed shades, not smoothly. A smooth fade gave
// nearly every trail cell a new color every frame, so each one was redrawn
// (and often drawn into the glyph atlas) every frame.
const TRAIL_SHADES = 6;

/** A digit in the trail; k is 1 at the front, fading back along the trail. */
function trailCell(buf: CellBuffer, i: number, x: number, y: number, k: number, step: number) {
    const kq = Math.ceil(k * TRAIL_SHADES) / TRAIL_SHADES;
    buf.glyph[i] = hash(x, y, step) < 0.5 ? 48 : 49;
    buf.fg[i] = mix(P.revealTail, P.revealHead, kq * kq);
    buf.flags[i] = 0;
    buf.aux[i] = 0;
    buf.under[i] = SPACE;
    // Over the rain, the digit covers it rather than mixing with it.
    if (buf.bg[i] === TRANSPARENT) buf.bg[i] = buf.ground;
}

/**
 * Draws the front's band of digits across the screen, background included:
 * buffer rows `from` to `to` (the rest of the buffer is off screen).
 */
export function paintFront(buf: CellBuffer, rv: Reveal, t: number, from = 0, to = buf.rows) {
    const f = front(rv);
    const trailTime = f.trail / f.speed;
    const flick = Math.floor(t * 12);
    const all = { col: 0, row: 0, w: buf.cols, h: buf.rows };
    for (let y = Math.max(0, from); y < Math.min(buf.rows, to); y++) {
        for (let x = 0; x < buf.cols; x++) {
            const e = t - rv.start - distanceIn(rv, x, y, all, buf.cols, buf.rows) / f.speed;
            if (e >= 0 && e < trailTime) trailCell(buf, y * buf.cols + x, x, y, 1 - e / trailTime, flick + rv.seed);
        }
    }
}

/** CSS clip-path showing only the part of the element's HTML the front has finished with. */
export function revealClip(rv: Reveal, r: CellRect, m: Metrics, t: number) {
    const f = front(rv);
    const done = (t - rv.start) * f.speed - f.trail - f.jitter;   // rows fully finished
    const s = rv.shape;
    if (s.kind === 'fall') {
        const rows = Math.max(0, Math.min(r.h, Math.floor(done) + 1));
        return `inset(0 0 ${(r.h - rows) * m.ch}px 0)`;
    }
    // Whole rows, so the style (and the text's repaint) changes once a row, not every frame.
    const radius = Math.max(0, Math.floor(done)) * m.ch;
    return `circle(${radius}px at ${(s.x - r.col) * m.cw}px ${(s.y - r.row) * m.ch}px)`;
}
