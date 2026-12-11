// The terrain engine, DOM-free: per frame it picks the level and visible
// tiles, resolves the version each tile should show, schedules loads through the global
// scheduler, keeps textures in a GPU-byte LRU and returns the draw list. While a tile loads
// it draws an older version of the same tile, its nearest loaded ancestor (scaled up) or its
// loaded descendants (scaled down), so the screen never goes black.

import type { Catalog, CatalogDatastore, DataSource, LiveTileEvent, TimelineResponse, TimeMs, ViewResponse } from "../api/types";
import type { Camera, Viewport } from "./layer";
import { decodePalette, decodeTile, decodeTileDelta } from "../api/wire.ts";
import { tileSpan } from "../api/grid.ts";
import { perf, perfCount, perfEvent } from "../perf.ts";
import {
  ancestorSubRect,
  boundsAtLevel,
  intersectRange,
  levelFor,
  rangeContains,
  tileKey,
  tileRange,
  tileWorldRect,
  visibleWorld,
  worldToScreen,
  type TileRange,
} from "./camera.ts";
import { DirectLoader, type TileLoader } from "./loader.ts";
import type { JobRun } from "./scheduler.ts";
import { ByteLru } from "./lru.ts";
import type { DrawCommand, TileRenderer, TileTexture } from "./renderer.ts";
import { paletteLut } from "./renderer.ts";
import { defaultMaxInFlight, Scheduler } from "./scheduler.ts";
import { HttpError, isUrlSource, type UrlSource } from "./sources.ts";
import { TimelineVersions, ViewVersions, type TileVersion, type VersionResolver } from "./versions.ts";

/** Priority classes (lower loads first). */
export const PRIO_PALETTE = -1;
export const PRIO_VISIBLE = 0;
export const PRIO_RING = 1;
export const PRIO_PARENT = 2;
export const PRIO_AHEAD = 3;
const PRIO_CLASS = 1e7;

/** Defaults. */
export const DEFAULT_TEXTURE_BUDGET = 160 * 1024 * 1024;
const MISSING_TTL_MS = 30_000;
const RETRY_BASE_MS = 1000;
const MAX_ANCESTOR_LEVELS = 8;
/** Server: longest version span a single delta may cover before a full tile is cheaper. */
const MAX_DELTA_SPAN = 256;
/** Static exports: longest chain of consecutive deltas. */
const MAX_DELTA_CHAIN = 4;
/** Timelapse look-ahead: versions sampled per tile over the look-ahead span. */
const AHEAD_SAMPLES = 8;
/** Bytes of delta bodies fetched ahead that are kept (the latest due dropped first). */
const AHEAD_BUDGET = 8 * 1024 * 1024;
/** Size guessed for a delta body fetched ahead before any has arrived. */
const AHEAD_DELTA_GUESS = 64 * 1024;

export interface TerrainOptions {
  source: DataSource;
  renderer: TileRenderer;
  loader?: TileLoader;
  maxInFlight?: number;
  textureBudget?: number;
  /** Bytes of delta bodies kept for the timelapse look-ahead (default 8 MiB). */
  aheadBudget?: number;
  /** Ask the host for another frame (data arrived). */
  requestRedraw?(): void;
  now?(): number;
  /** Use tiledelta to move loaded textures forward in time (default true). */
  deltas?: boolean;
}

export interface FrameResult {
  z: number;
  draws: DrawCommand[];
  /** Visible tiles at the target level that are in the datastore bounds. */
  visible: number;
  /** Tiles showing something (own data, an older version, an ancestor or descendants) or known empty. */
  covered: number;
  /** Tiles showing their own data at the wanted version, or known empty. */
  full: number;
  /** Version answers still loading. */
  unresolved: number;
  /** The time the frame was computed for ("latest" in live mode). */
  time: TimeMs | "latest";
  /**
   * History only (Infinity for latest): the time up to which every visible tile shows the
   * right data, given what is loaded. Before it the drawn terrain is exactly right; past it
   * some tile shows data that has changed since (or nothing yet). A timelapse does not run
   * ahead of it by more than a little (MapView: buffering).
   */
  readyUntil: number;
}

interface TexRec {
  tex: TileTexture;
  tile: string;
  ver: string;
  /** Numeric version for committed content, null for live content. */
  version: number | null;
  z: number;
}

type Want = { key: string; ver: string; version: number | null; live: boolean };

function wantFor(z: number, x: number, y: number, s: TileVersion): Want {
  const tk = tileKey(z, x, y);
  if (s.live && z === 0) {
    const ver = `L${s.ls ?? 0}.${s.v}`;
    return { key: `${tk}@${ver}`, ver, version: null, live: true };
  }
  return { key: `${tk}@${s.v}`, ver: String(s.v), version: s.v, live: false };
}

export class TerrainEngine {
  private readonly source: DataSource;
  readonly renderer: TileRenderer;
  private readonly loader: TileLoader;
  private readonly scheduler: Scheduler;
  private readonly textures: ByteLru<string, TexRec>;
  /** tile key -> loaded version keys. */
  private readonly byTile = new Map<string, Set<string>>();
  /** tile key -> most recently drawn version key (for stale drawing). */
  private readonly lastDrawn = new Map<string, string>();
  private readonly drawnOnce = new Set<string>();
  private readonly missing = new Map<string, number>();
  private readonly failed = new Map<string, { at: number; n: number }>();
  private readonly requestMeta = new Map<string, { z: number }>();
  private readonly redraw: () => void;
  private readonly now: () => number;
  private readonly useDeltas: boolean;

  private catalog: Catalog | null = null;
  private ds: CatalogDatastore | null = null;
  private resolver: VersionResolver | null = null;
  private timeline: TimelineVersions | null = null;
  private view: ViewVersions | null = null;
  private target: TimeMs | "latest" = "latest";
  private playing = false;
  /** Timelapse: how far past the target to load ahead (map ms; 0 when not playing). */
  private aheadMs = 0;
  /** Timelapse: how far behind the target the drawn terrain may be (map ms; see leaveToAhead). */
  private leadMs = 0;
  /**
   * Timelapse: delta bodies fetched ahead, by `${tile}@${from}`. They are applied only when
   * playback reaches their version (applying one early would patch the texture on screen).
   */
  private readonly ahead = new Map<string, { to: number; t: number; buffer: ArrayBuffer }>();
  private aheadBytes = 0;
  private readonly aheadBudget: number;
  /** Look-ahead delta keys dropped over the budget: not fetched again until room frees up. */
  private readonly aheadDropped = new Set<string>();
  /** Request keys planAhead started (a later version loading early does not hold up the current one). */
  private readonly aheadKeys = new Set<string>();
  private gen = 0;

  private palettePromise: Promise<void> | null = null;
  private paletteWanted = 0;
  /** Aborts the palette fetches of the current datastore. */
  private paletteAbort = new AbortController();
  /** Version keys loaded or counted during the current epoch (for tilesFromCache). */
  private readonly loadedThisEpoch = new Set<string>();
  private lastSweep = 0;

  private epoch = 0;
  private epochSig = "";
  private emittedFallback = -1;
  private emittedFull = -1;
  private lastFrame: FrameResult | null = null;

  constructor(opts: TerrainOptions) {
    this.source = opts.source;
    this.renderer = opts.renderer;
    this.loader = opts.loader ?? new DirectLoader();
    this.redraw = opts.requestRedraw ?? (() => {});
    this.now = opts.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
    this.useDeltas = opts.deltas ?? true;
    this.scheduler = new Scheduler({
      maxInFlight: opts.maxInFlight ?? defaultMaxInFlight(),
      now: this.now,
      onStart: (key, prio) => {
        const meta = this.requestMeta.get(key);
        perfCount("tilesRequested");
        perfEvent("tile.request", { key, z: meta?.z ?? 0, prio: Math.floor(prio / PRIO_CLASS) });
      },
      onAbort: key => {
        perfCount("tilesAborted");
        perfEvent("tile.abort", { key });
      },
    });
    this.aheadBudget = opts.aheadBudget ?? AHEAD_BUDGET;
    this.textures = new ByteLru<string, TexRec>({
      budget: opts.textureBudget ?? DEFAULT_TEXTURE_BUDGET,
      onEvict: (key, rec) => {
        this.renderer.deleteTexture(rec.tex);
        const set = this.byTile.get(rec.tile);
        set?.delete(rec.ver);
        if (set && set.size === 0) {
          this.byTile.delete(rec.tile);
          this.lastDrawn.delete(rec.tile);
        }
        this.drawnOnce.delete(key);
      },
    });
    this.renderer.onLost = () => {
      // Every texture is gone; drop the records so tiles load again.
      this.textures.clear();
      this.syncTextureBytes();
      this.redraw();
    };
  }

  get datastore(): CatalogDatastore | null {
    return this.ds;
  }

  get maxInFlight(): number {
    return this.scheduler.maxInFlight;
  }

  set maxInFlight(n: number) {
    this.scheduler.maxInFlight = Math.max(1, n);
  }

  /** Stats for debugging and tests. */
  stats(): { textures: number; textureBytes: number; inFlight: number; queued: number } {
    return { textures: this.textures.size, textureBytes: this.textures.bytes, inFlight: this.scheduler.inFlight, queued: this.scheduler.pending };
  }

  /** Switches the datastore (or clears it with null). Drops every texture and request. */
  setDatastore(catalog: Catalog, ds: CatalogDatastore | null): void {
    if (ds && this.ds && ds.id === this.ds.id) {
      this.updateCatalog(catalog);
      return;
    }
    this.gen++;
    this.catalog = catalog;
    this.ds = ds;
    this.scheduler.clear();
    this.textures.clear();
    this.byTile.clear();
    this.lastDrawn.clear();
    this.missing.clear();
    this.failed.clear();
    this.clearAhead();
    this.renderer.resetPalette();
    this.loader.setLut(null);
    this.paletteAbort.abort();
    this.paletteAbort = new AbortController();
    this.palettePromise = null;
    this.paletteWanted = 0;
    this.syncTextureBytes();
    this.disposeResolvers();
    this.bumpEpoch();
    if (ds) {
      this.makeResolver();
      // Fetch the palette in parallel with the first tiles.
      if (ds.palette_version > 0) {
        void this.ensurePalette(ds.palette_version).catch(() => {});
      }
    }
    this.redraw();
  }

  /** A refreshed catalog: updates the datastore summary (horizon, last, palette version). */
  updateCatalog(catalog: Catalog): void {
    this.catalog = catalog;
    if (!this.ds) {
      return;
    }
    const id = this.ds.id;
    for (const m of catalog.maps) {
      for (const s of m.surfaces) {
        for (const d of s.datastores) {
          if (d.id === id) {
            this.ds = d;
            this.timeline?.setDatastore(d);
            this.view?.setDatastore(d);
          }
        }
      }
    }
    this.redraw();
  }

  /**
   * Sets the displayed time. "latest" follows live data (live tiles on the server). While
   * `playing` (timelapse), a tile keeps its in-flight load instead of restarting it on every
   * step, and loaded textures move forward with deltas. While playing, what the next
   * `aheadMs` of map time shows loads ahead at low priority (planAhead), and a tile whose
   * drawn version is less than `leadMs` behind leaves its due version to that.
   */
  setTime(t: TimeMs | "latest", playing = false, ahead: { aheadMs: number; leadMs: number } = { aheadMs: 0, leadMs: 0 }): void {
    const changed = t !== this.target;
    const modeChanged = (t === "latest") !== (this.target === "latest");
    this.target = t;
    this.playing = playing;
    this.aheadMs = playing && t !== "latest" ? Math.max(0, ahead.aheadMs) : 0;
    this.leadMs = Math.max(0, ahead.leadMs);
    if (modeChanged) {
      this.makeResolver();
    } else {
      this.timeline?.setTarget(t);
    }
    if (changed) {
      this.bumpEpoch();
      perfEvent("time.change", { t: t === "latest" ? -1 : t });
      this.redraw();
    }
  }

  get time(): TimeMs | "latest" {
    return this.target;
  }

  /** A live `tile` event from the server. */
  applyLiveTile(e: LiveTileEvent): void {
    if (this.view?.apply(e)) {
      this.redraw();
    }
  }

  /** Seeds live-server version answers from a `view` response fetched ahead of time. */
  seedView(res: ViewResponse, bbox: [number, number, number, number]): void {
    if (this.view && this.ds && res.ds === this.ds.id) {
      this.view.seed(res, bbox);
    }
  }

  /** Seeds a timeline fetched ahead of time (history links, static exports). */
  seedTimeline(res: TimelineResponse): void {
    if (this.timeline && this.ds && res.ds === this.ds.id) {
      this.timeline.seed(res);
    }
  }

  /** Re-fetches mutable version answers (catalog changed or the live stream reconnected). */
  refreshVersions(): void {
    this.resolver?.refresh();
  }

  dispose(): void {
    this.gen++;
    this.paletteAbort.abort();
    this.scheduler.clear();
    this.disposeResolvers();
    this.textures.clear();
    this.clearAhead();
    this.syncTextureBytes();
    this.loader.dispose();
  }

  /**
   * Sets the textureBytes perf counter to the bytes the LRU holds now (an absolute value, so
   * it stays right after TsdbPerf.reset()).
   */
  private syncTextureBytes(): void {
    perf().counters.textureBytes = this.textures.bytes;
  }

  /** Drops expired `missing` and `failed` entries (otherwise pruned only on lookup). */
  private sweep(tNow: number): void {
    for (const [k, at] of this.missing) {
      if (tNow - at > MISSING_TTL_MS) {
        this.missing.delete(k);
      }
    }
    for (const [k, f] of this.failed) {
      if (tNow - f.at > 30_000) {
        this.failed.delete(k);
      }
    }
  }

  private disposeResolvers(): void {
    this.timeline?.dispose();
    this.view?.dispose();
    this.resolver = null;
    this.timeline = null;
    this.view = null;
  }

  /**
   * Picks the resolver for the target. Both live as long as the datastore, so switching
   * between history and live keeps the cached timelines and view answers.
   */
  private makeResolver(): void {
    const ds = this.ds;
    if (!ds) {
      this.resolver = null;
      return;
    }
    const onChange = (): void => this.redraw();
    if (!this.timeline) {
      this.timeline = new TimelineVersions(this.source, ds, onChange, this.now);
    }
    this.timeline.setTarget(this.target);
    if (this.target === "latest" && this.source.view && this.source.kind === "server") {
      if (!this.view) {
        this.view = new ViewVersions(this.source, ds, onChange, this.now);
      } else if (this.resolver !== this.view) {
        // Back to live: answers may have moved while history was shown.
        this.view.refresh();
      }
      this.resolver = this.view;
    } else {
      this.resolver = this.timeline;
    }
  }

  private bumpEpoch(): void {
    this.epoch++;
    this.loadedThisEpoch.clear();
  }

  /**
   * Computes one frame: schedules loads and returns what to draw. With `scheduleOnly` it only
   * plans and starts loads (called as soon as data arrives, before the next animation frame);
   * draw-related perf events are left to the frame that renders.
   */
  frame(cam: Camera, vp: Viewport, opts: { scheduleOnly?: boolean } = {}): FrameResult {
    const scheduleOnly = !!opts.scheduleOnly;
    const ds = this.ds;
    const resolver = this.resolver;
    const draws: DrawCommand[] = [];
    if (!ds || !resolver) {
      const r = { z: 0, draws, visible: 0, covered: 0, full: 0, unresolved: 0, time: this.target, readyUntil: Infinity };
      this.lastFrame = r;
      return r;
    }
    const z = levelFor(cam.scale, vp.dpr, ds.levels);
    const world = visibleWorld(cam, vp);
    const bounds = boundsAtLevel(ds.bounds, z);
    const vis = intersectRange(tileRange(world, z), bounds);
    const ring = intersectRange(tileRange(world, z, 1), bounds);
    const levels = ds.levels.length > 0 ? ds.levels : [0];
    const minLevel = Math.min(...levels);
    const pz = z - 1;
    const parentLevel = levels.includes(pz) ? pz : null;
    const parent = parentLevel !== null ? intersectRange(tileRange(world, parentLevel), boundsAtLevel(ds.bounds, parentLevel)) : null;

    const sig = `${ds.id}|${z}|${vis ? `${vis.x0},${vis.y0},${vis.x1},${vis.y1}` : "-"}`;
    if (sig !== this.epochSig) {
      this.epochSig = sig;
      this.bumpEpoch();
    }

    if (ring) {
      resolver.ensure(ring);
    }
    // The parent level only matters as a fallback; ask for its versions once the visible
    // level is resolved and its loads have started, so it does not delay the first tiles.
    if (parent && this.lastFrame && this.lastFrame.unresolved === 0 && this.scheduler.pending === 0) {
      resolver.ensure(parent);
    }
    if (this.timeline && this.target !== "latest") {
      if (this.playing) {
        // Timelapse: have the next day's timeline ready before midnight.
        this.timeline.prefetch(z, this.target + 3 * 3600_000);
      } else if (this.scheduler.inFlight === 0 && this.scheduler.pending === 0 && this.timeline.loaded(z, this.target)) {
        // Idle while scrubbing: load the neighbouring days so a step across midnight
        // costs no extra round trip.
        this.timeline.prefetch(z, this.target - 86400_000);
        this.timeline.prefetch(z, this.target + 86400_000);
      }
    }

    this.textures.unpinAll();
    const wanted = new Set<string>();
    const busyTiles = new Set<string>();
    if (this.playing) {
      // Timelapse: keep the in-flight load of each tile near the view (any version) instead
      // of restarting it at every step; the next step continues from it with a delta.
      for (const key of this.requestMeta.keys()) {
        if (this.scheduler.isRunning(key) && !this.aheadKeys.has(key)) {
          const tk = key.slice(0, key.indexOf("@"));
          const [kz, kx, ky] = tk.split("/").map(Number);
          if ((kz === z && rangeContains(ring, kx, ky)) || (kz === parentLevel && rangeContains(parent, kx, ky))) {
            busyTiles.add(tk);
            wanted.add(key);
          }
        }
      }
    }

    const cx = cam.x;
    const cy = cam.y;
    const prioOf = (cls: number, tz: number, x: number, y: number): number => {
      const r = tileWorldRect(tz, x, y);
      const span = tileSpan(tz);
      const dx = ((r[0] + r[2]) / 2 - cx) / span;
      const dy = ((r[1] + r[3]) / 2 - cy) / span;
      return cls * PRIO_CLASS + Math.round((dx * dx + dy * dy) * 1000);
    };

    /**
     * Visible tiles and the version the look-ahead builds on: the one due at the target (shown
     * or loading), or the older one left on screen (leaveToAhead); 0 for no data.
     */
    const aheadTiles: [number, number, number][] = [];
    const ancestorDraws: DrawCommand[] = [];
    const childDraws: DrawCommand[] = [];
    const ownDraws: DrawCommand[] = [];
    let visible = 0;
    let covered = 0;
    let full = 0;
    let unresolved = 0;
    const tNow = this.now();
    // Buffering: when the data each visible tile shows stops being right.
    const timeline = this.target !== "latest" && resolver === this.timeline ? this.timeline : null;
    let readyUntil = Infinity;
    const shows = (x: number, y: number, version: number): void => {
      if (timeline) {
        readyUntil = Math.min(readyUntil, timeline.changeAfter(z, x, y, version) ?? -Infinity);
      }
    };

    const rectFor = (tz: number, x: number, y: number): [number, number, number, number] => {
      const r = tileWorldRect(tz, x, y);
      const [sx0, sy0] = worldToScreen(cam, vp, r[0], r[1]);
      const [sx1, sy1] = worldToScreen(cam, vp, r[2], r[3]);
      return [sx0, sy0, sx1 - sx0, sy1 - sy0];
    };

    if (vis) {
      for (let y = vis.y0; y <= vis.y1; y++) {
        for (let x = vis.x0; x <= vis.x1; x++) {
          visible++;
          const tk = tileKey(z, x, y);
          const ans = resolver.get(z, x, y);
          const [dx, dy, dw, dh] = rectFor(z, x, y);
          if (ans === null) {
            // No data at this time: nothing to draw, and nothing missing.
            covered++;
            full++;
            shows(x, y, 0);
            aheadTiles.push([x, y, 0]);
            continue;
          }
          let want: Want | null = null;
          // The wanted version answered 404 (a race, or a static export still uploading):
          // nothing more loads for a while, so the tile counts as complete, but whatever
          // older data is loaded is still drawn below.
          let missingNow = false;
          if (ans === undefined) {
            unresolved++;
            readyUntil = -Infinity;
          } else {
            want = wantFor(z, x, y, ans);
            if (this.isMissing(want.key, tNow)) {
              missingNow = true;
              covered++;
              full++;
              if (want.version !== null) {
                aheadTiles.push([x, y, want.version]);
              }
            } else {
              const own = this.textures.get(want.key);
              if (own) {
                this.textures.pin(want.key);
                ownDraws.push({ tex: own.tex, sx: 0, sy: 0, sw: 512, sh: 512, dx, dy, dw, dh });
                if (!scheduleOnly) {
                  this.markDrawn(want.key, tk, want.ver);
                  if (!this.loadedThisEpoch.has(want.key)) {
                    // Shown from an already loaded texture: no request for this view.
                    this.loadedThisEpoch.add(want.key);
                    perfCount("tilesFromCache");
                  }
                }
                covered++;
                full++;
                if (want.version !== null) {
                  shows(x, y, want.version);
                  aheadTiles.push([x, y, want.version]);
                }
                continue;
              }
              const waitFor = this.leaveToAhead(z, x, y, want);
              if (waitFor < 0) {
                this.requestTile(want, z, x, y, prioOf(PRIO_VISIBLE, z, x, y), wanted, busyTiles, tNow);
              }
              if (want.version !== null) {
                aheadTiles.push([x, y, waitFor < 0 ? want.version : waitFor]);
              }
            }
          }
          // Fallbacks, best first: an older version of this tile, then ancestors, then children.
          const stale = this.staleFor(tk, want?.version ?? null);
          // A tile whose load fails (retrying) or 404s does not hold a timelapse up.
          if (want && !missingNow && !this.failed.has(want.key)) {
            shows(x, y, stale?.version ?? 0);
          }
          if (stale) {
            this.textures.pin(`${tk}@${stale.ver}`);
            ownDraws.push({ tex: stale.tex, sx: 0, sy: 0, sw: 512, sh: 512, dx, dy, dw, dh });
            if (!missingNow) {
              covered++;
            }
            continue;
          }
          let shown = false;
          for (let az = z - 1, n = 0; az >= minLevel && n < MAX_ANCESTOR_LEVELS; az--, n++) {
            const f = 2 ** (z - az);
            const ax = Math.floor(x / f);
            const ay = Math.floor(y / f);
            const rec = this.bestTexture(az, ax, ay);
            if (rec) {
              const [sx, sy, sw, sh] = ancestorSubRect(z, x, y, az);
              ancestorDraws.push({ tex: rec.tex, sx, sy, sw, sh, dx, dy, dw, dh });
              this.textures.pin(`${tileKey(az, ax, ay)}@${rec.ver}`);
              shown = true;
              break;
            }
          }
          if (z < 0) {
            // Children one and two levels down (after zooming out).
            for (let dz = 1; dz <= 2 && z + dz <= 0; dz++) {
              const f = 2 ** dz;
              for (let j = 0; j < f; j++) {
                for (let i = 0; i < f; i++) {
                  const cxT = x * f + i;
                  const cyT = y * f + j;
                  const rec = this.bestTexture(z + dz, cxT, cyT);
                  if (rec) {
                    const [cdx, cdy, cdw, cdh] = rectFor(z + dz, cxT, cyT);
                    childDraws.push({ tex: rec.tex, sx: 0, sy: 0, sw: 512, sh: 512, dx: cdx, dy: cdy, dw: cdw, dh: cdh });
                    this.textures.pin(`${tileKey(z + dz, cxT, cyT)}@${rec.ver}`);
                    shown = true;
                  }
                }
              }
            }
          }
          if (shown && !missingNow) {
            covered++;
          }
        }
      }
    }

    // Prefetch: the one-tile ring at this level, then the parent level.
    if (ring) {
      for (let y = ring.y0; y <= ring.y1; y++) {
        for (let x = ring.x0; x <= ring.x1; x++) {
          if (rangeContains(vis, x, y)) {
            continue;
          }
          this.prefetch(z, x, y, prioOf(PRIO_RING, z, x, y), wanted, busyTiles, tNow);
        }
      }
    }
    if (parent && parentLevel !== null) {
      for (let y = parent.y0; y <= parent.y1; y++) {
        for (let x = parent.x0; x <= parent.x1; x++) {
          this.prefetch(parentLevel, x, y, prioOf(PRIO_PARENT, parentLevel, x, y), wanted, busyTiles, tNow);
        }
      }
    }

    this.planAhead(z, aheadTiles, wanted, tNow);

    // A load whose texture is already in place may not have settled yet (its promise resolves
    // after the redraw it triggered); it is finishing, not leaving the view.
    for (const key of this.requestMeta.keys()) {
      if (this.scheduler.isRunning(key) && this.textures.has(key)) {
        wanted.add(key);
      }
    }
    this.scheduler.retain(wanted);
    for (const k of this.requestMeta.keys()) {
      if (!this.scheduler.has(k)) {
        this.requestMeta.delete(k);
        this.aheadKeys.delete(k);
      }
    }
    this.scheduler.pump();
    this.textures.evict();
    // Every frame, so the counter is right again soon after a TsdbPerf.reset().
    this.syncTextureBytes();
    if (tNow - this.lastSweep > MISSING_TTL_MS) {
      this.lastSweep = tNow;
      this.sweep(tNow);
    }

    draws.push(...ancestorDraws, ...childDraws, ...ownDraws);
    const result: FrameResult = { z, draws, visible, covered, full, unresolved, time: this.target, readyUntil };
    this.lastFrame = result;
    if (scheduleOnly) {
      return result;
    }
    perfCount("framesDrawn");
    if (covered === visible && this.emittedFallback !== this.epoch) {
      this.emittedFallback = this.epoch;
      perfEvent("view.fallback");
    }
    if (full === visible && this.emittedFull !== this.epoch) {
      this.emittedFull = this.epoch;
      if (this.emittedFallback !== this.epoch) {
        this.emittedFallback = this.epoch;
        perfEvent("view.fallback");
      }
      perfEvent("view.full", { tiles: visible });
    }
    return result;
  }

  /** The result of the latest frame() call. */
  get last(): FrameResult | null {
    return this.lastFrame;
  }

  /** Renders a frame result with the renderer. */
  render(vp: Viewport, result: FrameResult): void {
    this.renderer.render(vp, result.draws);
  }

  private markDrawn(key: string, tk: string, ver: string): void {
    this.lastDrawn.set(tk, ver);
    if (!this.drawnOnce.has(key)) {
      this.drawnOnce.add(key);
      perfEvent("tile.drawn", { key });
    }
  }

  /**
   * A loaded version of a tile to draw while `want` (a committed version) loads: the newest one
   * at or before it. Failing that (or with no committed version wanted: unresolved, live), the
   * most recently drawn loaded version, else the newest, except during a timelapse, where a
   * version from the future of the displayed time is never drawn: a page opened at the end and
   * played from the start would otherwise show the end state until each tile catches up, and
   * during a timelapse a load usually lands after the time has moved past it, so the tile's
   * last exactly drawn version stays the end state.
   */
  private staleFor(tk: string, want: number | null): TexRec | null {
    const set = this.byTile.get(tk);
    if (!set || set.size === 0) {
      return null;
    }
    if (want !== null) {
      let past: TexRec | null = null;
      for (const ver of set) {
        const rec = this.textures.peek(`${tk}@${ver}`);
        if (rec && rec.version !== null && rec.version <= want && (!past || rec.version > past.version!)) {
          past = rec;
        }
      }
      if (past || this.playing) {
        return past;
      }
    }
    const last = this.lastDrawn.get(tk);
    if (last && set.has(last)) {
      return this.textures.peek(`${tk}@${last}`) ?? null;
    }
    let best: TexRec | null = null;
    for (const ver of set) {
      const rec = this.textures.peek(`${tk}@${ver}`);
      if (rec && (!best || (rec.version ?? Infinity) > (best.version ?? Infinity))) {
        best = rec;
      }
    }
    return best;
  }

  /** The texture for tile (z, x, y) at its wanted version if loaded, else a stand-in (staleFor). */
  private bestTexture(z: number, x: number, y: number): TexRec | null {
    const tk = tileKey(z, x, y);
    const set = this.byTile.get(tk);
    if (!set || set.size === 0) {
      return null;
    }
    const ans = this.resolver?.get(z, x, y);
    if (ans === null && this.playing) {
      // No data yet at the displayed time: whatever is loaded is from its future.
      return null;
    }
    if (ans) {
      const w = wantFor(z, x, y, ans);
      const rec = this.textures.peek(w.key);
      if (rec) {
        return rec;
      }
      return this.staleFor(tk, w.version);
    }
    return this.staleFor(tk, null);
  }

  private isMissing(key: string, tNow: number): boolean {
    const at = this.missing.get(key);
    if (at === undefined) {
      return false;
    }
    if (tNow - at > MISSING_TTL_MS) {
      this.missing.delete(key);
      return false;
    }
    return true;
  }

  private prefetch(z: number, x: number, y: number, prio: number, wanted: Set<string>, busy: Set<string>, tNow: number): void {
    const ans = this.resolver?.get(z, x, y);
    if (!ans) {
      return;
    }
    const want = wantFor(z, x, y, ans);
    if (this.textures.has(want.key) || this.isMissing(want.key, tNow)) {
      return;
    }
    // Prefetch is for panning and zoom fallbacks, where any loaded version already shows
    // something; refetching every new version while scrubbing would waste bandwidth (coarse
    // tiles have no deltas). The tile loads its current version once it becomes visible.
    if (this.byTile.get(tileKey(z, x, y))?.size && !this.scheduler.has(want.key)) {
      return;
    }
    this.requestTile(want, z, x, y, prio, wanted, busy, tNow);
  }

  private requestTile(want: Want, z: number, x: number, y: number, prio: number, wanted: Set<string>, busy: Set<string>, tNow: number): void {
    const tk = tileKey(z, x, y);
    if (busy.has(tk) && !this.scheduler.has(want.key)) {
      // Timelapse: wait for the tile's in-flight load to finish first.
      return;
    }
    const f = this.failed.get(want.key);
    if (f && tNow - f.at < Math.min(30_000, RETRY_BASE_MS * 2 ** f.n)) {
      return;
    }
    wanted.add(want.key);
    // Loading ahead already (planAhead): it is the current version's load now.
    this.aheadKeys.delete(want.key);
    if (!this.scheduler.has(want.key)) {
      this.requestMeta.set(want.key, { z });
    }
    this.scheduler.want(want.key, prio, signal => this.load(want, z, x, y, signal));
  }

  /** Loads a tile version: a delta on top of an older loaded version when possible, else the full tile. */
  private async load(want: Want, z: number, x: number, y: number, signal: AbortSignal): Promise<void> {
    const gen = this.gen;
    const ds = this.ds!;
    const tk = tileKey(z, x, y);
    try {
      if (this.useDeltas && z === 0 && want.version !== null) {
        const base = this.deltaBase(tk, want.version);
        // A delta that fails (a static export without it, a server error) falls back to the
        // full tile; only an abort ends the load.
        const done = base
          ? await this.loadDelta(ds.id, base, want, x, y, signal, gen).catch((err: unknown) => {
              if ((err as Error)?.name === "AbortError") {
                throw err;
              }
              return false;
            })
          : false;
        if (done) {
          this.failed.delete(want.key);
          return;
        }
      }
      await this.loadFull(ds.id, want, z, x, y, signal, gen);
      this.failed.delete(want.key);
    } catch (err) {
      if ((err as Error)?.name === "AbortError" || gen !== this.gen) {
        return;
      }
      if (err instanceof HttpError && err.status === 404) {
        this.missing.set(want.key, this.now());
      } else {
        const f = this.failed.get(want.key);
        this.failed.set(want.key, { at: this.now(), n: (f?.n ?? 0) + 1 });
        setTimeout(() => this.redraw(), RETRY_BASE_MS);
      }
      this.redraw();
    }
  }

  /**
   * The newest loaded committed version of a tile below `version`, if deltas can bridge it:
   * within MAX_DELTA_SPAN versions (server) or MAX_DELTA_CHAIN requests (static exports), not
   * counting deltas already fetched ahead.
   */
  private deltaBase(tk: string, version: number): TexRec | null {
    const set = this.byTile.get(tk);
    if (!set) {
      return null;
    }
    const span = this.deltaSpan();
    const chain = Number.isFinite(span) && span <= 1;
    let best: TexRec | null = null;
    for (const ver of set) {
      const rec = this.textures.peek(`${tk}@${ver}`);
      if (!rec || rec.version === null || rec.version <= 0 || rec.version >= version || (best && rec.version <= best.version!)) {
        continue;
      }
      const ok = chain
        ? this.deltaSteps(tk, rec.version, version, span, MAX_DELTA_CHAIN) !== null
        : version - rec.version <= MAX_DELTA_SPAN || this.deltaSteps(tk, rec.version, version, span, 0) !== null;
      if (ok) {
        best = rec;
      }
    }
    return best;
  }

  private deltaSpan(): number {
    return isUrlSource(this.source) ? this.source.deltaSpan : Number.POSITIVE_INFINITY;
  }

  /**
   * The deltas that move a tile from version `from` to `to`: those fetched ahead where they
   * chain, else spans of at most `span` versions. Null as soon as more than `maxFetched` of
   * them would have to be fetched, so a long gap with one-version deltas (static exports) costs
   * no more than the chain that is allowed.
   */
  private deltaSteps(tk: string, from: number, to: number, span: number, maxFetched = Infinity): { a: number; b: number; buffered: boolean }[] | null {
    const steps: { a: number; b: number; buffered: boolean }[] = [];
    let fetched = 0;
    for (let v = from; v < to; ) {
      const ahead = this.ahead.get(`${tk}@${v}`);
      const buffered = !!ahead && ahead.to <= to;
      if (!buffered && ++fetched > maxFetched) {
        return null;
      }
      const b = buffered ? ahead!.to : span >= to - v ? to : v + span;
      steps.push({ a: v, b, buffered });
      v = b;
    }
    return steps;
  }

  /**
   * Timelapse: whether a tile's due version can be left to the look-ahead (planAhead) instead
   * of loading now: an older loaded version is on screen that was right less than `leadMs`
   * ago, and no short delta chain reaches the due version (it would be a full tile). With
   * versions changing faster than loads finish, chasing every due version with full tiles
   * would keep a request per tile busy with versions that are stale on arrival; the
   * look-ahead's samples show the tile at most a sample step behind instead. Returns the
   * version left on screen, or -1 to load the due version now.
   */
  private leaveToAhead(z: number, x: number, y: number, want: Want): number {
    const timeline = this.timeline;
    if (!this.playing || this.aheadMs <= 0 || !timeline || this.resolver !== timeline || this.target === "latest" || want.version === null) {
      return -1;
    }
    const tk = tileKey(z, x, y);
    const stale = this.staleFor(tk, want.version);
    if (!stale || stale.version === null || stale.version >= want.version) {
      return -1;
    }
    // A timelapse holds exactly `leadMs` past where the drawn version stops being right
    // (timelapseStep), and the look-ahead only samples later times, so at that point the due
    // version has to load here or playback never moves on (1 ms of slack for rounding).
    if ((timeline.changeAfter(z, x, y, stale.version) ?? -Infinity) <= this.target - this.leadMs + 1) {
      return -1;
    }
    if (z === 0 && this.useDeltas && this.deltaBase(tk, want.version)) {
      return -1;
    }
    return stale.version;
  }

  /**
   * Timelapse: loads what the visible tiles show over the next `aheadMs` of map time, at the
   * lowest priority, soonest first, on at most half the request slots. Per tile it takes the
   * versions due at AHEAD_SAMPLES evenly spaced times (every version when they change slower
   * than that, so nothing is skipped at low speeds), and loads each as deltas from the
   * previous one when that takes few requests (bodies kept in `ahead`, applied when playback
   * gets there), else as a full tile, a separate texture not drawn before its time
   * (staleFor). The sample times sit on a fixed grid (multiples of the step), so they stay
   * put as playback moves and what loaded ahead is used.
   */
  private planAhead(z: number, tiles: [number, number, number][], wanted: Set<string>, tNow: number): void {
    const timeline = this.timeline;
    const ds = this.ds;
    if (!this.playing || this.aheadMs <= 0 || !timeline || !ds || this.target === "latest" || this.resolver !== timeline) {
      return;
    }
    const target = this.target;
    const stepMs = this.aheadMs / AHEAD_SAMPLES;
    // Bodies due half a look-ahead span ago are behind playback, which holds much closer to
    // what is loaded (it moved on, or seeked forward): drop them, or they keep taking the
    // room of the ones due next.
    for (const [k, e] of this.ahead) {
      if (e.t < target - this.aheadMs / 2) {
        this.ahead.delete(k);
        this.aheadBytes -= e.buffer.byteLength;
        this.aheadDropped.clear();
      }
    }
    const span = this.deltaSpan();
    const chain = Number.isFinite(span) && span <= 1;
    const gen = this.gen;
    // `run` null for a sample already loaded (or a delta already buffered), which still takes its room.
    const jobs: { key: string; t: number; z: number; run: JobRun | null; full: boolean; bytes: number }[] = [];
    const deltaGuess = this.ahead.size > 0 ? this.aheadBytes / this.ahead.size : Math.min(AHEAD_DELTA_GUESS, this.aheadBudget / 16);
    const grid = Math.floor(target / stepMs) * stepMs;
    for (const [x, y, from] of tiles) {
      const tk = tileKey(z, x, y);
      let prev = from;
      // One sample more than AHEAD_SAMPLES: the grid starts at or before the target.
      for (let k = 1; k <= AHEAD_SAMPLES + 1; k++) {
        const t = grid + k * stepMs;
        const v = timeline.versionAt(z, x, y, t);
        if (v === undefined) {
          break;
        }
        if (v <= prev) {
          continue;
        }
        const w = wantFor(z, x, y, { v });
        if (this.textures.has(w.key)) {
          jobs.push({ key: w.key, t, z, run: null, full: true, bytes: 0 });
          prev = v;
          continue;
        }
        if (this.isMissing(w.key, tNow)) {
          prev = v;
          continue;
        }
        const deltas = z === 0 && this.useDeltas && prev > 0 && (chain || v - prev <= MAX_DELTA_SPAN);
        const steps = deltas ? this.deltaSteps(tk, prev, v, span, chain ? MAX_DELTA_CHAIN : Infinity) : null;
        if (steps) {
          for (const { a, b, buffered } of steps) {
            const key = `ahead:${tk}@${a}-${b}`;
            if (buffered) {
              jobs.push({ key, t, z, run: null, full: false, bytes: this.ahead.get(`${tk}@${a}`)?.buffer.byteLength ?? 0 });
            } else {
              jobs.push({ key, t, z, run: signal => this.fetchAhead(ds.id, tk, x, y, a, b, t, signal, gen), full: false, bytes: deltaGuess });
            }
          }
        } else {
          jobs.push({ key: w.key, t, z, run: signal => this.loadAheadFull(ds.id, w, z, x, y, signal, gen), full: true, bytes: 0 });
        }
        prev = v;
      }
    }
    jobs.sort((p, q) => p.t - q.t);
    const slots = Math.max(1, Math.floor(this.scheduler.maxInFlight / 2));
    // A look-ahead load in flight runs to the end: when a sooner one shows up, aborting it
    // would waste what it already transferred (on a slow link, most of the bandwidth).
    let i = 0;
    for (const key of this.aheadKeys) {
      if (this.scheduler.isRunning(key)) {
        wanted.add(key);
        i++;
      }
    }
    // Full tiles loaded ahead stay within a quarter of the texture cache and delta bodies
    // within the look-ahead budget, soonest first (counting what is already loaded or on its
    // way): past that, each new one would evict an earlier one that is then loaded again.
    const texBytes = this.textures.size > 0 ? this.textures.bytes / this.textures.size : 512 * 512 * 4;
    const fullBudget = this.textures.budget / 4;
    let fullBytes = 0;
    let deltaBytes = 0;
    for (const j of jobs) {
      if (j.full) {
        fullBytes += texBytes;
      } else {
        deltaBytes += j.bytes;
      }
      if (fullBytes > fullBudget || deltaBytes > this.aheadBudget) {
        break;
      }
      if (i >= slots) {
        break;
      }
      if (this.aheadDropped.has(j.key)) {
        break;
      }
      if (j.run === null || this.scheduler.isRunning(j.key)) {
        continue;
      }
      const f = this.failed.get(j.key);
      if (f && tNow - f.at < Math.min(30_000, RETRY_BASE_MS * 2 ** f.n)) {
        continue;
      }
      wanted.add(j.key);
      if (!this.scheduler.has(j.key)) {
        this.requestMeta.set(j.key, { z: j.z });
        this.aheadKeys.add(j.key);
      }
      this.scheduler.want(j.key, PRIO_AHEAD * PRIO_CLASS + i++, j.run);
    }
  }

  /** Timelapse: fetches a delta body ahead of time and keeps it until playback gets there. */
  private async fetchAhead(dsId: string, tk: string, x: number, y: number, a: number, b: number, t: number, signal: AbortSignal, gen: number): Promise<void> {
    const key = `ahead:${tk}@${a}-${b}`;
    try {
      const t0 = this.now();
      const { buffer, ms } = await this.fetchBody(
        "delta",
        s => s.tileDeltaUrl(dsId, x, y, a, b),
        () => this.source.tileDelta(dsId, x, y, a, b, signal),
        signal,
      );
      if (signal.aborted || gen !== this.gen) {
        return;
      }
      perfCount("tilesLoaded");
      perfCount("bytesFetched", buffer.byteLength);
      perfEvent("tile.loaded", { key: `${tk}@${a}-${b}`, bytes: buffer.byteLength, ms: Math.round(ms || this.now() - t0) });
      const k = `${tk}@${a}`;
      const old = this.ahead.get(k);
      if (old) {
        this.aheadBytes -= old.buffer.byteLength;
        this.ahead.delete(k);
      }
      this.ahead.set(k, { to: b, t, buffer });
      this.aheadBytes += buffer.byteLength;
      // Over the budget (the size guess was low): drop the bodies due last rather than the
      // ones due first. planAhead leaves them until one is used and makes room.
      while (this.aheadBytes > this.aheadBudget) {
        let last: string | null = null;
        let lastT = -Infinity;
        for (const [ok, e] of this.ahead) {
          if (e.t >= lastT) {
            last = ok;
            lastT = e.t;
          }
        }
        const e = this.ahead.get(last!)!;
        this.ahead.delete(last!);
        this.aheadBytes -= e.buffer.byteLength;
        this.aheadDropped.add(`ahead:${last}-${e.to}`);
      }
      this.failed.delete(key);
    } catch (err) {
      if ((err as Error)?.name === "AbortError" || gen !== this.gen) {
        return;
      }
      // The delta loads the normal way when playback gets there.
      const f = this.failed.get(key);
      this.failed.set(key, { at: this.now(), n: (f?.n ?? 0) + 1 });
    }
  }

  /** Timelapse: loads a later version's full tile as its own texture (drawn from its time on). */
  private async loadAheadFull(dsId: string, want: Want, z: number, x: number, y: number, signal: AbortSignal, gen: number): Promise<void> {
    try {
      await this.loadFull(dsId, want, z, x, y, signal, gen);
      this.failed.delete(want.key);
    } catch (err) {
      if ((err as Error)?.name === "AbortError" || gen !== this.gen) {
        return;
      }
      if (err instanceof HttpError && err.status === 404) {
        this.missing.set(want.key, this.now());
      } else {
        const f = this.failed.get(want.key);
        this.failed.set(want.key, { at: this.now(), n: (f?.n ?? 0) + 1 });
      }
    }
  }

  /** Takes a delta body fetched ahead, if there is one for exactly a-b. */
  private takeAhead(tk: string, a: number, b: number): ArrayBuffer | null {
    const k = `${tk}@${a}`;
    const e = this.ahead.get(k);
    if (!e || e.to !== b) {
      return null;
    }
    this.ahead.delete(k);
    this.aheadBytes -= e.buffer.byteLength;
    this.aheadDropped.clear();
    return e.buffer;
  }

  private clearAhead(): void {
    this.ahead.clear();
    this.aheadBytes = 0;
    this.aheadDropped.clear();
  }

  private async fetchBody(kind: "tile" | "delta" | "palette", url: (s: UrlSource) => string, direct: () => Promise<ArrayBuffer>, signal: AbortSignal, live = false): Promise<{ buffer: ArrayBuffer; ms: number; rgba?: Uint8ClampedArray }> {
    const t0 = this.now();
    if (isUrlSource(this.source)) {
      // Canvas2D draws RGBA: let a worker loader expand tiles off the main thread.
      const expand = kind === "tile" && this.renderer.kind === "canvas2d" && this.loader.kind === "worker";
      const r = await this.loader.fetch(url(this.source), this.source.requestHeaders(), signal, { cache: live ? "no-store" : undefined, expand });
      return { buffer: r.buffer, ms: r.ms, rgba: r.rgba };
    }
    const buffer = await direct();
    return { buffer, ms: this.now() - t0 };
  }

  private async loadDelta(dsId: string, base: TexRec, want: Want, x: number, y: number, signal: AbortSignal, gen: number): Promise<boolean> {
    // Without a limit there is always a chain.
    const steps = this.deltaSteps(base.tile, base.version!, want.version!, this.deltaSpan())!;
    let cur = base;
    let curKey = `${base.tile}@${base.ver}`;
    for (const { a, b } of steps) {
      // Fetched ahead during a timelapse (counted then), else fetched now.
      let buffer = this.takeAhead(base.tile, a, b);
      if (!buffer) {
        const t0 = this.now();
        const r = await this.fetchBody(
          "delta",
          s => s.tileDeltaUrl(dsId, x, y, a, b),
          () => this.source.tileDelta(dsId, x, y, a, b, signal),
          signal,
        );
        if (signal.aborted || gen !== this.gen) {
          return true;
        }
        buffer = r.buffer;
        perfCount("tilesLoaded");
        perfCount("bytesFetched", buffer.byteLength);
        perfEvent("tile.loaded", { key: `${base.tile}@${a}-${b}`, bytes: buffer.byteLength, ms: Math.round(r.ms || this.now() - t0) });
      }
      const d = decodeTileDelta(buffer);
      if (d.header.x !== x || d.header.y !== y || d.header.from !== a || d.header.to !== b) {
        throw new Error(`delta ${a}-${b} for tile ${x},${y} has header ${d.header.x},${d.header.y} ${d.header.from}-${d.header.to}`);
      }
      await this.ensurePalette(d.header.paletteVersion, signal);
      if (signal.aborted || gen !== this.gen) {
        return true;
      }
      // The base may have been evicted or patched by another load meanwhile.
      const still = this.textures.peek(curKey);
      if (still !== cur) {
        return false;
      }
      if (!this.renderer.applyDelta(cur.tex, d)) {
        return false;
      }
      const nextVer = String(b);
      const nextKey = `${base.tile}@${nextVer}`;
      if (this.textures.has(nextKey)) {
        // Someone loaded the target meanwhile; drop the patched copy.
        this.textures.delete(curKey);
        this.redraw();
        return true;
      }
      this.textures.rekey(curKey, nextKey);
      const set = this.byTile.get(base.tile)!;
      set.delete(cur.ver);
      set.add(nextVer);
      if (this.lastDrawn.get(base.tile) === cur.ver) {
        this.lastDrawn.set(base.tile, nextVer);
      }
      this.drawnOnce.delete(curKey);
      cur.ver = nextVer;
      cur.version = b;
      curKey = nextKey;
      this.textures.get(curKey);
    }
    this.redraw();
    return true;
  }

  private async loadFull(dsId: string, want: Want, z: number, x: number, y: number, signal: AbortSignal, gen: number): Promise<void> {
    const version = want.live ? "live" : want.version!;
    const { buffer, ms, rgba } = await this.fetchBody(
      "tile",
      s => s.tileUrl(dsId, { z, x, y }, version),
      () => this.source.tile(dsId, { z, x, y }, version, signal),
      signal,
      want.live,
    );
    if (signal.aborted || gen !== this.gen) {
      return;
    }
    const tile = decodeTile(buffer);
    const h = tile.header;
    if (h.z !== z || h.x !== x || h.y !== y) {
      throw new Error(`tile ${z}/${x}/${y} has header ${h.z}/${h.x}/${h.y}`);
    }
    perfCount("tilesLoaded");
    perfCount("bytesFetched", buffer.byteLength);
    perfEvent("tile.loaded", { key: want.key, bytes: buffer.byteLength, ms: Math.round(ms) });
    if (h.format !== 3) {
      await this.ensurePalette(h.paletteVersion, signal);
    }
    if (signal.aborted || gen !== this.gen) {
      return;
    }
    this.addTexture(want, z, x, y, this.renderer.createTexture({ format: h.format, pixels: tile.pixels, paletteVersion: h.paletteVersion, rgba }));
  }

  private addTexture(want: Want, z: number, x: number, y: number, tex: TileTexture): void {
    const tk = tileKey(z, x, y);
    const ver = want.ver;
    if (want.live) {
      // Only the newest live content of a tile is worth keeping.
      const set = this.byTile.get(tk);
      if (set) {
        for (const v of [...set]) {
          if (v.startsWith("L") && v !== ver) {
            this.textures.delete(`${tk}@${v}`);
          }
        }
      }
    }
    this.textures.set(want.key, { tex, tile: tk, ver, version: want.version, z }, tex.bytes);
    this.loadedThisEpoch.add(want.key);
    this.syncTextureBytes();
    let set = this.byTile.get(tk);
    if (!set) {
      set = new Set();
      this.byTile.set(tk, set);
    }
    set.add(ver);
    this.redraw();
  }

  /** Makes sure the renderer holds at least `n` palette entries. */
  ensurePalette(n: number, signal?: AbortSignal): Promise<void> {
    if (this.renderer.paletteLength >= n || n <= 0) {
      return Promise.resolve();
    }
    this.paletteWanted = Math.max(this.paletteWanted, n);
    if (!this.palettePromise) {
      const gen = this.gen;
      const abort = this.paletteAbort.signal;
      const run = async (): Promise<void> => {
        while (gen === this.gen && this.renderer.paletteLength < this.paletteWanted) {
          const ds = this.ds!;
          // The catalog's palette version always exists (static exports keep the latest).
          const need = this.paletteWanted;
          const ver = ds.palette_version >= need ? ds.palette_version : need;
          const { buffer } = await this.fetchBody(
            "palette",
            s => s.paletteUrl(ds.id, ver),
            () => this.source.palette(ds.id, ver, abort),
            abort,
          );
          if (gen !== this.gen) {
            return;
          }
          const colors = decodePalette(buffer);
          perfCount("bytesFetched", buffer.byteLength);
          if (colors.length > this.renderer.paletteLength) {
            this.renderer.setPalette(colors);
            this.loader.setLut(this.renderer.kind === "canvas2d" ? paletteLut(colors) : null);
          }
          if (colors.length < need) {
            throw new Error(`palette ${ver} has ${colors.length} entries, need ${need}`);
          }
        }
      };
      perfEvent("tile.request", { key: `palette@${n}`, z: 0, prio: PRIO_PALETTE });
      const p: Promise<void> = run().finally(() => {
        // A datastore switch may already have started the next run.
        if (this.palettePromise === p) {
          this.palettePromise = null;
        }
        if (gen === this.gen) {
          this.redraw();
        }
      });
      this.palettePromise = p;
    }
    const p = this.palettePromise;
    if (!signal) {
      return p;
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      p.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          // A larger palette may still be needed (palette grew while we waited).
          resolve(this.ensurePalette(n, signal));
        },
        err => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }
}

export type { TileRange };
