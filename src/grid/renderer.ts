// Draws a CellBuffer onto a canvas. Only cells that differ from the previous
// frame are redrawn. There are two layers:
//
//   back: fixed to the screen, behind everything. The rain (or the plain
//     page color). Its buffer is the screen's rows plus the partly visible
//     row at the top and bottom.
//   front: inside the scrolling page (see GridRoot), so the browser scrolls it
//     together with the text, on the same frame. Cards, banners, shadows.
//     Cells nothing drew in are transparent, so the back shows through.
//     Buffer row 0 is page row `row0`; setAnchor moves the canvas when that
//     changes.

import { BAKED, GlyphAtlas } from './atlas';
import { CellBuffer, INSIDE, SPACE, TRANSPARENT } from './buffer';
import type { Metrics } from './metrics';
import { hex, P } from './palette';

export type Layer = 'back' | 'front';

/** A glyph no cell holds: marks a cell as needing a redraw. */
const NOT_DRAWN = 0xffffffff;

export class Renderer {
    private canvas: HTMLCanvasElement;
    private ctx: CanvasRenderingContext2D;
    private layer: Layer;
    private atlas: GlyphAtlas | null = null;
    private prev: CellBuffer | null = null;
    private m: Metrics | null = null;
    private css = new Map<number, string>();
    private shadeCss: string[] = [];
    private shadeOf = -1;
    private row0 = NaN;

    constructor(canvas: HTMLCanvasElement, layer: Layer) {
        this.canvas = canvas;
        this.layer = layer;
        this.ctx = canvas.getContext('2d', { alpha: layer === 'front' })!;
    }

    resize(m: Metrics) {
        this.m = m;
        const h = this.layer === 'back' ? m.heightDev : m.bufRows * m.chDev;
        this.canvas.width = m.widthDev;
        this.canvas.height = h;
        this.canvas.style.width = `${m.widthDev / m.dpr}px`;
        this.canvas.style.height = `${h / m.dpr}px`;
        this.row0 = NaN;
        this.fillStyle = '';    // resizing reset the context
        this.atlas = new GlyphAtlas(m);
        this.invalidate();
    }

    /** Repaints everything next draw, margins included (the palette changed, or the canvas moved). */
    invalidate() {
        this.prev = null;
        if (!this.m) return;
        if (this.layer === 'front') {
            this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        } else {
            this.setFill(hex(P.bg));
            this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
        }
    }

    /**
     * Front only: puts buffer row 0 at page row `row0` (page rows count from
     * the grid origin). What's already drawn is shifted along with it, so only
     * the rows that come into the buffer are drawn fresh.
     */
    setAnchor(row0: number) {
        const m = this.m;
        if (!m || row0 === this.row0) return;
        const shift = row0 - this.row0;     // NaN the first time
        this.row0 = row0;
        this.canvas.style.top = `${(m.oyDev + row0 * m.chDev) / m.dpr}px`;
        const prev = this.prev;
        const rows = m.bufRows;
        if (!prev || !(Math.abs(shift) < rows)) {
            this.invalidate();
            return;
        }
        // Buffer row y now holds what row y + shift held.
        const { ctx, canvas } = this;
        ctx.save();
        ctx.globalCompositeOperation = 'copy';
        ctx.drawImage(canvas, 0, -shift * m.chDev);
        ctx.restore();
        const cols = prev.cols;
        const keep = (rows - Math.abs(shift)) * cols;
        const from = shift > 0 ? shift * cols : 0, to = shift > 0 ? 0 : -shift * cols;
        for (const a of [prev.glyph, prev.fg, prev.bg, prev.aux, prev.under, prev.underFg, prev.flags, prev.shade]) {
            a.copyWithin(to, from, from + keep);
        }
        // The rows that came in: nothing valid is drawn there.
        const fresh = shift > 0 ? [keep, prev.size] : [0, to];
        prev.glyph.fill(NOT_DRAWN, fresh[0], fresh[1]);
    }

    /**
     * Redraws the cells that changed since the last draw. Cells marked in
     * `covered` are hidden under something opaque on the layer above, so they're
     * skipped, and drawn once they show again.
     */
    draw(buf: CellBuffer, covered: Uint8Array | null = null) {
        const { ctx, atlas, prev, m } = this;
        if (!atlas || !m) return;
        const { cwDev, chDev, oxDev } = m;
        const { cols, glyph, fg, bg, aux, flags, under, underFg, shade } = buf;
        const src = atlas.canvas;
        // The back's row 0 is the partly visible row above the grid.
        const y0 = this.layer === 'back' ? m.oyDev - chDev : 0;
        this.fillStyle = '';

        // Cells that are only a background color are filled in runs along the
        // row (card insides, the plain page), one fillRect per run.
        let runColor = -1, runX = 0, runY = 0, runW = 0;

        for (let i = 0; i < buf.size; i++) {
            if (covered && covered[i]) continue;
            if (prev && prev.glyph[i] === glyph[i] && prev.fg[i] === fg[i] &&
                prev.bg[i] === bg[i] && prev.aux[i] === aux[i] && prev.flags[i] === flags[i] &&
                prev.under[i] === under[i] && prev.underFg[i] === underFg[i] && prev.shade[i] === shade[i]) continue;

            const x = oxDev + (i % cols) * cwDev;
            const y = y0 + ((i / cols) | 0) * chDev;
            const b = bg[i], f = flags[i];

            if (b !== TRANSPARENT && under[i] === SPACE && !(f & INSIDE)) {
                if (glyph[i] === SPACE) {
                    if (runW && b === runColor && y === runY && x === runX + runW) {
                        runW += cwDev;
                    } else {
                        if (runW) this.fill(runColor, runX, runY, runW, chDev);
                        runColor = b; runX = x; runY = y; runW = cwDev;
                    }
                } else {
                    // An opaque cell with one glyph: its background is baked into the atlas slot.
                    const s = atlas.slot(glyph[i], fg[i], f | BAKED, b);
                    ctx.drawImage(src, atlas.sx(s), atlas.sy(s), cwDev, chDev, x, y, cwDev, chDev);
                }
                continue;
            }

            if (b === TRANSPARENT) {
                ctx.clearRect(x, y, cwDev, chDev);
                if (shade[i]) {
                    this.setFill(this.shadeColor(shade[i]));
                    ctx.fillRect(x, y, cwDev, chDev);
                }
            } else {
                this.fill(b, x, y, cwDev, chDev);
            }
            if (under[i] !== SPACE) {
                const s = atlas.slot(under[i], underFg[i], 0, 0);
                ctx.drawImage(src, atlas.sx(s), atlas.sy(s), cwDev, chDev, x, y, cwDev, chDev);
            }
            if (glyph[i] !== SPACE || f & INSIDE) {
                const s = atlas.slot(glyph[i], fg[i], f, aux[i]);
                ctx.drawImage(src, atlas.sx(s), atlas.sy(s), cwDev, chDev, x, y, cwDev, chDev);
            }
        }
        if (runW) this.fill(runColor, runX, runY, runW, chDev);

        if (!this.prev || this.prev.size !== buf.size) this.prev = new CellBuffer(buf.cols, buf.rows);
        this.prev.copyFrom(buf);
        // Skipped cells weren't drawn: make sure they differ next time.
        if (covered) {
            const g = this.prev.glyph;
            for (let i = 0; i < buf.size; i++) if (covered[i]) g[i] = NOT_DRAWN;
        }
    }

    // Setting fillStyle parses the string every time, so only when it changes.
    private fillStyle = '';
    private setFill(css: string) {
        if (css !== this.fillStyle) this.ctx.fillStyle = this.fillStyle = css;
    }

    private fill(c: number, x: number, y: number, w: number, h: number) {
        this.setFill(this.color(c));
        this.ctx.fillRect(x, y, w, h);
    }

    private color(c: number) {
        let s = this.css.get(c);
        if (!s) this.css.set(c, (s = '#' + c.toString(16).padStart(6, '0')));
        return s;
    }

    /** The page color at alpha a/255. */
    private shadeColor(a: number) {
        if (this.shadeOf !== P.bg) {
            this.shadeOf = P.bg;
            this.shadeCss = [];
        }
        let s = this.shadeCss[a];
        if (!s) {
            const c = P.bg;
            s = this.shadeCss[a] = `rgba(${(c >> 16) & 255},${(c >> 8) & 255},${c & 255},${(a / 255).toFixed(3)})`;
        }
        return s;
    }
}
