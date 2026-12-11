// TerrainEngine behaviour against the mock server (real HTTP, gzip) with a recording renderer:
// first paint, never-black fallbacks, versioned refetch with deltas, aborts, timelapse,
// palette growth, missing tiles, live tiles, the texture budget and datastore switches.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import type { Catalog, CatalogDatastore, PerfEvent } from "../api/types";
import { perf } from "../perf.ts";
import { DirectLoader } from "./loader.ts";
import { ServerSource, StaticSource } from "./sources.ts";
import { TerrainEngine, type FrameResult } from "./terrain.ts";
import { syntheticDataset, tk, utcDay, type MockDataset, type SyntheticOptions } from "./testing/dataset.ts";
import { FakeRenderer, type FakeTexture } from "./testing/fakes.ts";
import { MockServer } from "./testing/mockserver.ts";

const VP = { width: 1920, height: 1080, dpr: 1 };
const servers: MockServer[] = [];
const engines: TerrainEngine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) {
    e.dispose();
  }
  for (const s of servers.splice(0)) {
    await s.stop();
  }
});

async function setup(opts: SyntheticOptions, kind: "server" | "static" = "server", engineOpts: { textureBudget?: number; aheadBudget?: number; maxInFlight?: number } = {}, mutate?: (d: MockDataset) => void) {
  const data = syntheticDataset(opts);
  mutate?.(data);
  const server = await new MockServer(data).start();
  servers.push(server);
  const source = kind === "server" ? new ServerSource({ base: `${server.url}/api/v3/` }) : new StaticSource({ base: `${server.url}/static/` });
  const catalog: Catalog = await source.catalog();
  const ds: CatalogDatastore = catalog.maps[0].surfaces[0].datastores[0];
  const renderer = new FakeRenderer();
  let redraws = 0;
  const engine = new TerrainEngine({ source, renderer, loader: new DirectLoader(), requestRedraw: () => redraws++, ...engineOpts });
  engines.push(engine);
  perf().reset();
  return { data, server, source, catalog, ds, renderer, engine, redraws: () => redraws };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Runs frames until nothing is loading and every visible tile shows its own data. */
async function settle(engine: TerrainEngine, cam: { x: number; y: number; scale: number }, vp = VP, max = 400): Promise<FrameResult> {
  let r!: FrameResult;
  for (let i = 0; i < max; i++) {
    r = engine.frame(cam, vp);
    engine.render(vp, r);
    const s = engine.stats();
    if (s.inFlight === 0 && s.queued === 0 && r.full === r.visible && r.unresolved === 0) {
      return r;
    }
    await sleep(3);
  }
  throw new Error(`did not settle: ${JSON.stringify({ ...r, draws: r.draws.length, stats: engine.stats() })}`);
}

/** Runs frames for a while (requests held) and returns the last result. */
async function spin(engine: TerrainEngine, cam: { x: number; y: number; scale: number }, ms = 60, vp = VP): Promise<FrameResult> {
  let r!: FrameResult;
  const end = Date.now() + ms;
  do {
    r = engine.frame(cam, vp);
    engine.render(vp, r);
    await sleep(3);
  } while (Date.now() < end);
  return r;
}

const events = (name: PerfEvent["name"]) => perf().events.filter(e => e.name === name);
const tileReqs = (s: MockServer) => s.requests(/\/tile\/.*\/\d+\.bin$/);

test("first paint: visible z0 tiles first, palette in parallel, then prefetch; view.full once", async () => {
  const { engine, catalog, ds, server, renderer } = await setup({ bounds: [-2, -1, 2, 1], versions: 3, coarse: 2 });
  engine.setDatastore(catalog, ds);
  const r = await settle(engine, { x: 0, y: 0, scale: 1 });
  assert.equal(r.z, 0);
  assert.equal(r.visible, 15);
  assert.equal(r.full, 15);
  assert.equal(r.draws.length, 15, "only own tiles are drawn once everything is loaded");
  const full = events("view.full");
  assert.equal(full.length, 1);
  assert.equal(full[0].detail?.tiles, 15);
  assert.ok(perf().firstFullPaint !== null);
  // Request order: the 15 visible z0 tiles start before any parent-level prefetch.
  const starts = events("tile.request").filter(e => !String(e.detail?.key).startsWith("palette"));
  const firstZ = starts.slice(0, 15).map(e => e.detail?.z);
  assert.deepEqual(firstZ, new Array(15).fill(0));
  assert.ok(starts.slice(15).every(e => e.detail?.z === -1), "then the parent level");
  // Exactly one palette, one view cell per level, each tile once.
  assert.equal(server.requests(/\/palette\//).length, 1);
  assert.equal(server.requests(/\/view\/[^/]+\/0\?/).length, 1);
  assert.equal(tileReqs(server).filter(l => l.path.includes("/0/")).length >= 15, true);
  const paths = tileReqs(server).map(l => l.path);
  assert.equal(new Set(paths).size, paths.length, "no tile fetched twice");
  // Textures hold the right pixels.
  const tex = renderer.live().find(t => t.format === 1)!;
  assert.ok(tex.pixels.length === 512 * 512);
  // More frames add no requests.
  const before = server.log.length;
  await spin(engine, { x: 0, y: 0, scale: 1 }, 30);
  assert.equal(server.log.length, before);
  assert.equal(events("view.full").length, 1, "view.full is emitted once per view change");
});

test("never black when zooming in: ancestors are drawn while z0 loads", async () => {
  const { engine, catalog, ds, server } = await setup({ bounds: [-2, -1, 2, 1], versions: 2, coarse: 2 });
  engine.setDatastore(catalog, ds);
  // Zoomed out: z -1 at scale 0.5.
  const out = await settle(engine, { x: 0, y: 0, scale: 0.5 });
  assert.equal(out.z, -1);
  const release = server.hold(/\/tile\/[^/]+\/0\//);
  perf().reset();
  const r = await spin(engine, { x: 0, y: 0, scale: 1 }, 80);
  assert.equal(r.z, 0);
  assert.equal(r.full, 0, "z0 tiles are held");
  assert.equal(r.covered, r.visible, "every visible tile shows an ancestor");
  assert.ok(r.draws.length >= r.visible);
  assert.ok(r.draws.every(d => d.sw === 256 && d.sh === 256), "half of a z -1 tile per z0 tile");
  assert.equal(events("view.fallback").length, 1);
  assert.equal(events("view.full").length, 0);
  release();
  const done = await settle(engine, { x: 0, y: 0, scale: 1 });
  assert.equal(done.full, done.visible);
  assert.equal(events("view.full").length, 1);
});

test("never black when zooming out: descendants are drawn while the coarse level loads", async () => {
  const { engine, catalog, ds, server } = await setup({ bounds: [0, 0, 3, 1], versions: 2, coarse: 2 });
  engine.setDatastore(catalog, ds);
  // Centre on the data; z0 view of the 4x2 area.
  const cam0 = { x: 768, y: 256, scale: 1 };
  await settle(engine, cam0, { width: 2048, height: 1024, dpr: 1 });
  const release = server.hold(/\/tile\/[^/]+\/-[12]\//);
  perf().reset();
  // Zoom out to z -2: 1 tile covers 2048 world tiles; the z0 tiles (and z -1 if any) show.
  const r = await spin(engine, { x: 768, y: 256, scale: 0.25 }, 80, { width: 1024, height: 512, dpr: 1 });
  assert.equal(r.z, -2);
  assert.equal(r.full, 0);
  assert.equal(r.covered, r.visible);
  assert.ok(r.draws.length >= 8, "the eight z0 children are drawn scaled down");
  assert.equal(events("view.fallback").length, 1);
  release();
  await settle(engine, { x: 768, y: 256, scale: 0.25 }, { width: 1024, height: 512, dpr: 1 });
});

test("time change refetches only changed tiles, with deltas, and textures hold the new pixels", async () => {
  // Tiles (0,0) and (1,0) change at version 3; (0,1), (1,1) stop at version 2.
  const { engine, catalog, ds, server, renderer, data } = await setup({ bounds: [0, 0, 1, 1], versions: 3, coarse: 1 }, "server", {}, d => {
    const st = [...d.stores.values()][0];
    for (const k of [tk(0, 0, 1), tk(0, 1, 1)]) {
      st.tiles.get(k)!.versions.pop();
    }
  });
  const st = [...data.stores.values()][0];
  const t2 = st.tiles.get(tk(0, 0, 0))!.versions[1].t;
  const t3 = st.tiles.get(tk(0, 0, 0))!.versions[2].t;
  const cam = { x: 256, y: 256, scale: 1 };
  const vp = { width: 1024, height: 1024, dpr: 1 };
  engine.setDatastore(catalog, ds);
  engine.setTime(t2);
  await settle(engine, cam, vp);
  server.clearLog();
  perf().reset();
  engine.setTime(t3);
  const r = await settle(engine, cam, vp);
  assert.equal(r.full, 4);
  const deltas = server.requests(/\/tiledelta\//).map(l => l.path.replace(/^.*tiledelta\/[^/]+\//, ""));
  assert.deepEqual(deltas.sort(), ["0/0/2-3.bin", "1/0/2-3.bin"], "deltas for the two changed tiles only");
  assert.equal(tileReqs(server).filter(l => /\/tile\/[^/]+\/0\//.test(l.path)).length, 0, "no full z0 tile refetched");
  assert.equal(server.requests(/\/timeline\//).length, 0, "the day's timeline is reused");
  assert.equal(events("time.change").length, 1);
  // The patched textures equal version 3.
  for (const [x, y] of [[0, 0], [1, 0]]) {
    const want = st.tiles.get(tk(0, x, y))!.versions[2].pixels;
    const found = renderer.live().some((t: FakeTexture) => t.pixels.length === want.length && t.pixels.every((v, i) => v === want[i]));
    assert.ok(found, `texture of ${x},${y} equals version 3`);
  }
  // Scrubbing back: the changed tiles are fetched in full (their v2 texture became v3); the others are cached.
  server.clearLog();
  engine.setTime(t2);
  await settle(engine, cam, vp);
  const z0 = tileReqs(server)
    .map(l => /\/tile\/[^/]+\/0\/(-?\d+)\/(-?\d+)\/(\d+)\.bin$/.exec(l.path))
    .filter(m => m !== null)
    .map(m => `${m![1]}/${m![2]}/${m![3]}.bin`);
  assert.deepEqual(z0.sort(), ["0/0/2.bin", "1/0/2.bin"]);
});

test("static source: latest from timelines, consecutive delta chains", async () => {
  const { engine, catalog, ds, server, data } = await setup({ bounds: [0, 0, 1, 0], versions: 4, coarse: 0 }, "static");
  const st = [...data.stores.values()][0];
  const v = st.tiles.get(tk(0, 0, 0))!.versions;
  const cam = { x: 256, y: 0, scale: 1 };
  const vp = { width: 1024, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  engine.setTime(v[0].t);
  await settle(engine, cam, vp);
  assert.equal(server.requests(/\/view\//).length, 0, "static exports have no view route");
  server.clearLog();
  engine.setTime(v[3].t);
  await settle(engine, cam, vp);
  const deltas = server.requests(/\/tiledelta\//).map(l => l.path.replace(/^.*tiledelta\/[^/]+\//, ""));
  assert.deepEqual(deltas.sort(), ["0/0/1-2.bin", "0/0/2-3.bin", "0/0/3-4.bin", "1/0/1-2.bin", "1/0/2-3.bin", "1/0/3-4.bin"]);
  // Latest on a static export resolves through the timeline.
  server.clearLog();
  engine.setTime("latest");
  const r = await settle(engine, cam, vp);
  assert.equal(r.full, 2);
  assert.equal(tileReqs(server).length, 0, "latest = version 4, already loaded");
});

test("requests for tiles that leave the view are aborted", async () => {
  const { engine, catalog, ds, server } = await setup({ bounds: [-8, -1, 8, 1], versions: 1, coarse: 0 });
  engine.setDatastore(catalog, ds);
  const release = server.hold(/\/tile\//);
  const vp = { width: 1024, height: 512, dpr: 1 };
  await spin(engine, { x: -3000, y: 0, scale: 1 }, 50, vp);
  const started = events("tile.request").filter(e => !String(e.detail?.key).startsWith("palette")).length;
  assert.ok(started >= 2);
  // Pan far east: the western tiles leave the view (and the ring).
  await spin(engine, { x: 3000, y: 0, scale: 1 }, 50, vp);
  const aborted = events("tile.abort").map(e => String(e.detail?.key));
  assert.ok(aborted.length >= 2, `aborted ${aborted.length}`);
  assert.ok(aborted.every(k => Number(k.split("/")[1]) < 0), "only western tiles were aborted");
  assert.equal(perf().counters.tilesAborted, aborted.length);
  release();
  const r = await settle(engine, { x: 3000, y: 0, scale: 1 }, vp);
  assert.equal(r.full, r.visible);
});

test("scrubbing replaces an in-flight older version; timelapse keeps it and continues with a delta", async () => {
  const { engine, catalog, ds, server, data } = await setup({ bounds: [0, 0, 0, 0], versions: 3, coarse: 0 });
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  // Scrub: v1 is in flight when the time moves to v2 -> v1 is aborted.
  let release = server.hold(/\/tile\//);
  engine.setTime(v[0].t);
  await spin(engine, cam, 40, vp);
  engine.setTime(v[1].t);
  await spin(engine, cam, 40, vp);
  assert.deepEqual(events("tile.abort").map(e => e.detail?.key), ["0/0/0@1"]);
  release();
  await settle(engine, cam, vp);
  // Timelapse: from a fresh tile (no texture), v2 is in flight when playing moves to v3.
  engine.setDatastore({ ...catalog }, null);
  engine.setDatastore(catalog, ds);
  perf().reset();
  server.clearLog();
  release = server.hold(/\/tile\//);
  engine.setTime(v[1].t, true);
  await spin(engine, cam, 40, vp);
  engine.setTime(v[2].t, true);
  await spin(engine, cam, 40, vp);
  assert.equal(events("tile.abort").length, 0, "the in-flight load is kept during timelapse");
  release();
  await settle(engine, cam, vp);
  assert.deepEqual(server.requests(/\/tiledelta\//).map(l => l.path.replace(/^.*\//, "")), ["2-3.bin"], "then a delta moves it forward");
});

test("palette growth: a tile needing more entries than the catalog lists fetches a larger palette", async () => {
  const { engine, catalog, ds, server, renderer } = await setup({ bounds: [0, 0, 0, 0], versions: 2, coarse: 0, colors: 30, lateColors: 10 }, "server", {}, d => {
    const st = [...d.stores.values()][0];
    st.ds.palette_version = 30; // the catalog is older than the newest tile
  });
  assert.equal(ds.palette_version, 30);
  engine.setDatastore(catalog, ds);
  const r = await settle(engine, { x: 0, y: 0, scale: 1 }, { width: 512, height: 512, dpr: 1 });
  assert.equal(r.full, 1);
  const pals = server.requests(/\/palette\//).map(l => Number(l.path.replace(/^.*\/(\d+)\.bin$/, "$1")));
  assert.equal(pals[0], 30);
  assert.ok(pals.some(n => n > 30), `palettes fetched: ${pals}`);
  assert.ok(renderer.paletteLength > 30);
});

test("a tile that 404s counts as empty and is not refetched every frame", async () => {
  const { engine, catalog, ds, server } = await setup({ bounds: [0, 0, 1, 0], versions: 1, coarse: 0 }, "server", {}, d => {
    const st = [...d.stores.values()][0];
    const t = st.tiles.get(tk(0, 1, 0))!;
    // The view lists version 1, but the tile route has no such version.
    t.versions[0] = { ...t.versions[0], v: 1 };
    const orig = t.versions;
    Object.defineProperty(t, "versions", { get: () => orig, configurable: true });
  });
  // Make the tile route 404 for (1,0) by removing it after the view answered.
  const st = [...server.data.stores.values()][0];
  engine.setDatastore(catalog, ds);
  const vp = { width: 1024, height: 512, dpr: 1 };
  const cam = { x: 256, y: 0, scale: 1 };
  const releaseTiles = server.hold(/\/tile\//);
  await spin(engine, cam, 40, vp);
  st.tiles.get(tk(0, 1, 0))!.versions.splice(0);
  releaseTiles();
  const r = await settle(engine, cam, vp);
  assert.equal(r.full, 2);
  await spin(engine, cam, 40, vp);
  assert.equal(server.requests(/\/tile\/[^/]+\/0\/1\/0\//).length, 1);
});

test("live tiles: live.bin keyed by live sequence, replaced on live events", async () => {
  const { engine, catalog, ds, server, renderer, data } = await setup({ bounds: [0, 0, 0, 0], versions: 2, coarse: 0 });
  const st = [...data.stores.values()][0];
  const base = st.tiles.get(tk(0, 0, 0))!.versions[1];
  st.live.set(tk(0, 0, 0), { ls: 5, pixels: (base.pixels as Uint8Array).slice().fill(3, 0, 1024), paletteVersion: base.paletteVersion });
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  await settle(engine, cam, vp);
  assert.equal(server.requests(/\/live\.bin$/).length, 1);
  const first = renderer.live().length;
  st.live.set(tk(0, 0, 0), { ls: 6, pixels: (base.pixels as Uint8Array).slice().fill(4, 0, 1024), paletteVersion: base.paletteVersion });
  engine.applyLiveTile({ ds: ds.id, z: 0, x: 0, y: 0, v: 2, live: true, ls: 6, now: data.now });
  await settle(engine, cam, vp);
  assert.equal(server.requests(/\/live\.bin$/).length, 2);
  assert.equal(renderer.live().length, first, "the older live texture was dropped");
  // History mode does not use live content.
  server.clearLog();
  engine.setTime(base.t);
  await settle(engine, cam, vp);
  assert.equal(server.requests(/\/live\.bin$/).length, 0);
  assert.equal(server.requests(/\/tile\/.*\/2\.bin$/).length, 1);
});

test("texture LRU stays within its byte budget while panning", async () => {
  const budget = 6 * 256 * 1024;
  const { engine, catalog, ds, renderer } = await setup({ bounds: [0, 0, 11, 0], versions: 1, coarse: 0 }, "server", { textureBudget: budget });
  engine.setDatastore(catalog, ds);
  const vp = { width: 1024, height: 512, dpr: 1 };
  for (let x = 0; x < 12 * 512; x += 512) {
    await settle(engine, { x: x - 256, y: 0, scale: 1 }, vp);
    const live = renderer.live().reduce((n, t) => n + t.bytes, 0);
    assert.ok(live <= budget, `texture bytes ${live} > ${budget}`);
    assert.equal(engine.stats().textureBytes, live);
  }
  assert.equal(perf().counters.textureBytes, engine.stats().textureBytes);
});

test("switching datastores drops results of the old one", async () => {
  const { engine, catalog, ds, server, renderer } = await setup({ bounds: [0, 0, 1, 0], versions: 1, coarse: 0 });
  engine.setDatastore(catalog, ds);
  const release = server.hold(/\/tile\//);
  await spin(engine, { x: 256, y: 0, scale: 1 }, 40, { width: 1024, height: 512, dpr: 1 });
  engine.setDatastore(catalog, null);
  release();
  await sleep(50);
  assert.equal(renderer.live().length, 0);
  assert.equal(engine.frame({ x: 0, y: 0, scale: 1 }, VP).visible, 0);
});

test("planning in a microtask on every redraw (as MapView does) aborts nothing that completes", async () => {
  const data = syntheticDataset({ bounds: [-2, -1, 2, 1], versions: 2, coarse: 1 });
  const server = await new MockServer(data).start();
  servers.push(server);
  const source = new ServerSource({ base: `${server.url}/api/v3/` });
  const catalog = await source.catalog();
  const ds = catalog.maps[0].surfaces[0].datastores[0];
  const cam = { x: 0, y: 0, scale: 1 };
  let engine!: TerrainEngine;
  engine = new TerrainEngine({
    source,
    renderer: new FakeRenderer(),
    loader: new DirectLoader(),
    requestRedraw: () => queueMicrotask(() => engine.frame(cam, VP, { scheduleOnly: true })),
  });
  engines.push(engine);
  perf().reset();
  engine.setDatastore(catalog, ds);
  const r = await settle(engine, cam);
  assert.equal(r.full, r.visible);
  assert.deepEqual(events("tile.abort"), []);
  assert.equal(perf().counters.tilesAborted, 0);
});

test("a failing tiledelta falls back to the full tile", async () => {
  const data = syntheticDataset({ bounds: [0, 0, 0, 0], versions: 3, coarse: 0 });
  const server = await new MockServer(data, { noDeltas: true }).start();
  servers.push(server);
  const source = new StaticSource({ base: `${server.url}/static/` });
  const catalog = await source.catalog();
  const ds = catalog.maps[0].surfaces[0].datastores[0];
  const renderer = new FakeRenderer();
  const engine = new TerrainEngine({ source, renderer, loader: new DirectLoader() });
  engines.push(engine);
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  engine.setTime(v[0].t);
  await settle(engine, cam, vp);
  server.clearLog();
  engine.setTime(v[1].t);
  const r = await settle(engine, cam, vp);
  assert.equal(r.full, 1);
  assert.equal(server.requests(/\/tiledelta\//).length, 1, "the delta was tried");
  assert.equal(server.requests(/\/tile\/.*\/0\/0\/0\/2\.bin$/).length, 1, "then the full tile");
  const want = v[1].pixels;
  assert.ok(renderer.live().some(t => t.pixels.every((p, i) => p === want[i])), "a texture holds version 2");
});

test("switching between history and live keeps cached timelines and view answers", async () => {
  const { engine, catalog, ds, server, data } = await setup({ bounds: [0, 0, 1, 0], versions: 3, coarse: 0 });
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const cam = { x: 256, y: 0, scale: 1 };
  const vp = { width: 1024, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  await settle(engine, cam, vp);
  engine.setTime(v[0].t);
  await settle(engine, cam, vp);
  engine.setTime("latest");
  await settle(engine, cam, vp);
  engine.setTime(v[1].t);
  await settle(engine, cam, vp);
  assert.equal(server.requests(/\/timeline\//).length, 1, "one timeline for the day");
  // Back to live refreshes the view answers once (they may have moved meanwhile).
  assert.equal(server.requests(/\/view\//).length, 2);
});

test("static latest: today's timeline answers when the newest data is days old", async () => {
  const { engine, catalog, ds, server, source, renderer, data } = await setup({ bounds: [0, 0, 1, 0], versions: 2, coarse: 0 }, "static");
  const today = utcDay(Date.now());
  const lastDay = utcDay(Math.max(ds.horizon, ds.last));
  assert.notEqual(today, lastDay, "the synthetic data is older than today");
  // What boot.ts / index.html fetch before the catalog is known.
  const seed = await source.timeline(ds.id, 0, today);
  server.clearLog();
  engine.setDatastore(catalog, ds);
  engine.seedTimeline(seed);
  const vp = { width: 1024, height: 512, dpr: 1 };
  const r = await settle(engine, { x: 256, y: 0, scale: 1 }, vp);
  assert.equal(r.full, 2);
  assert.deepEqual(server.requests(/\/timeline\/[^/]+\/0\//).map(l => l.path), [], "no request for the newest data day");
  const want = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions[1].pixels;
  assert.ok(renderer.live().some(t => t.pixels.every((p, i) => p === want[i])), "the latest version is drawn");
});

test("timelapse from the start of a page opened at the end never draws the end state", async () => {
  const { engine, catalog, ds, server, data, renderer } = await setup({ bounds: [0, 0, 0, 0], versions: 4, coarse: 0 });
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  // Which version's pixels the frame drew ("none" when nothing was drawn).
  const drawn = (): string => {
    const d = renderer.lastDraws.filter(c => c.sw === 512);
    if (d.length !== 1) {
      return d.length === 0 ? "none" : `${d.length} draws`;
    }
    const px = (d[0].tex as FakeTexture).pixels;
    const i = v.findIndex(ver => ver.pixels.length === px.length && ver.pixels.every((x, j) => x === px[j]));
    return i >= 0 ? `v${i + 1}` : "unknown";
  };
  engine.setDatastore(catalog, ds);
  // The page opens at the end: version 4 is loaded and drawn.
  engine.setTime(v[3].t);
  await settle(engine, cam, vp);
  // Play from the start while the network is slow: each load finishes after the timelapse has moved on.
  const holdTiles = server.hold(/\/tile\//);
  const holdDeltas = server.hold(/\/tiledelta\//);
  try {
    engine.setTime(v[0].t, true);
    await spin(engine, cam, 30, vp);
    assert.equal(drawn(), "none", "version 4 is in the future of version 1: not drawn while playing");
    engine.setTime(v[1].t, true);
    holdTiles();
    // Version 1 arrives while version 2 is wanted (its delta is held).
    await spin(engine, cam, 60, vp);
    assert.equal(drawn(), "v1", "version 1, the closest loaded version at or before 2, is drawn");
  } finally {
    // Also on failure: a load still in flight would keep the mock server from stopping.
    holdTiles();
    holdDeltas();
    await settle(engine, cam, vp);
  }
  assert.equal(drawn(), "v2");
  // Paused scrubbing still prefers the closest older version, and draws a newer one rather than nothing.
  engine.setTime(v[0].t);
  const r = engine.frame(cam, vp);
  await settle(engine, cam, vp);
  assert.equal(r.draws.length, 1, "paused: the newer version 2 is drawn while version 1 loads");
});

test("readyUntil: how long the drawn terrain stays right (timelapse buffering)", async () => {
  const { engine, catalog, ds, server, data } = await setup({ bounds: [0, 0, 0, 0], versions: 3, coarse: 0 });
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  // Before the tile has data: drawing nothing is right until its first version.
  engine.setTime(v[0].t - 1000);
  assert.equal((await settle(engine, cam, vp)).readyUntil, v[0].t);
  engine.setTime(v[0].t);
  assert.equal((await settle(engine, cam, vp)).readyUntil, v[1].t, "version 1 is right until version 2");
  // Playing on while version 2 loads: version 1 is still drawn, which was right only until v[1].t.
  const holdTiles = server.hold(/\/tile\//);
  const holdDeltas = server.hold(/\/tiledelta\//);
  let behind: FrameResult;
  try {
    engine.setTime(v[1].t + 5000, true);
    behind = await spin(engine, cam, 30, vp);
  } finally {
    holdTiles();
    holdDeltas();
    await settle(engine, cam, vp);
  }
  assert.equal(behind.readyUntil, v[1].t);
  assert.equal(behind.time, v[1].t + 5000);
  assert.equal(engine.frame(cam, vp).readyUntil, v[2].t, "caught up");
  engine.setTime(v[2].t, true);
  assert.equal((await settle(engine, cam, vp)).readyUntil, Infinity, "the last version");
  // Before the day's timeline is known: not ready.
  engine.setDatastore({ ...catalog }, null);
  engine.setDatastore(catalog, ds);
  engine.setTime(v[0].t, true);
  assert.equal(engine.frame(cam, vp).readyUntil, -Infinity);
  await settle(engine, cam, vp);
});

for (const kind of ["static", "server"] as const) {
  test(`timelapse loads ahead (${kind}): deltas due soon are fetched early and applied only when playback gets there`, async () => {
    const { engine, catalog, ds, server, data, renderer } = await setup({ bounds: [0, 0, 0, 0], versions: 6, coarse: 0 }, kind);
    const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
    const cam = { x: 0, y: 0, scale: 1 };
    const vp = { width: 512, height: 512, dpr: 1 };
    const drawn = (): string => {
      const px = (renderer.lastDraws[0]?.tex as FakeTexture | undefined)?.pixels;
      const i = px ? v.findIndex(ver => ver.pixels.length === px.length && ver.pixels.every((x, j) => x === px[j])) : -1;
      return i >= 0 ? `v${i + 1}` : "none";
    };
    const deltas = () => server.requests(/\/tiledelta\//).map(l => l.path.replace(/^.*\//, ""));
    engine.setDatastore(catalog, ds);
    engine.setTime(v[0].t);
    await settle(engine, cam, vp);
    server.clearLog();
    // Playing at version 1, looking ahead to version 4.
    const ahead = { aheadMs: v[3].t - v[0].t, leadMs: 0 };
    engine.setTime(v[0].t, true, ahead);
    await settle(engine, cam, vp);
    assert.deepEqual(deltas().sort(), ["1-2.bin", "2-3.bin", "3-4.bin"], "the next three deltas are fetched ahead");
    assert.equal(drawn(), "v1", "and not applied yet");
    // Playback reaches version 3: applied from memory, no request; version 5 is fetched ahead now.
    server.clearLog();
    engine.setTime(v[2].t, true, ahead);
    const r = await settle(engine, cam, vp);
    assert.equal(drawn(), "v3");
    assert.equal(r.readyUntil, v[3].t);
    assert.deepEqual(deltas().sort(), ["4-5.bin", "5-6.bin"], "only the deltas beyond what was loaded ahead");
    assert.equal(tileReqs(server).length, 0, "no full tile");
    // Paused: nothing loads ahead.
    server.clearLog();
    engine.setTime(v[3].t, false, ahead);
    await settle(engine, cam, vp);
    assert.equal(drawn(), "v4");
    assert.deepEqual(deltas(), []);
  });
}

test("timelapse loads ahead: versions changing faster than the samples load as sampled full tiles", async () => {
  // Versions every minute from t0 + 1 min; t0 is a multiple of the 8 min sample step below,
  // so the samples fall on versions 8, 16, 24, ...
  const { engine, catalog, ds, server, data, renderer } = await setup({ bounds: [0, 0, 0, 0], versions: 70, coarse: 0 }, "static");
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const step = v[1].t - v[0].t;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  const drawn = (): string => {
    const px = (renderer.lastDraws[0]?.tex as FakeTexture | undefined)?.pixels;
    const i = px ? v.findIndex(ver => ver.pixels.length === px.length && ver.pixels.every((x, j) => x === px[j])) : -1;
    return i >= 0 ? `v${i + 1}` : "none";
  };
  const fullTiles = () => tileReqs(server).map(l => Number(l.path.replace(/^.*\/(\d+)\.bin$/, "$1"))).sort((a, b) => a - b);
  const deltas = () => server.requests(/\/tiledelta\//).map(l => l.path.replace(/^.*\//, ""));
  engine.setDatastore(catalog, ds);
  engine.setTime(v[0].t);
  await settle(engine, cam, vp);
  server.clearLog();
  // 64 versions in the look-ahead: one sample every 8 versions (and one past the end, version
  // 72 = the last, 70), too far apart for delta chains.
  const ahead = { aheadMs: 64 * step, leadMs: 8 * step };
  engine.setTime(v[0].t, true, ahead);
  await settle(engine, cam, vp);
  assert.deepEqual(fullTiles(), [8, 16, 24, 32, 40, 48, 56, 64, 70]);
  assert.deepEqual(deltas(), []);
  // Version 12 is due: four deltas from version 8 reach it, so it loads (and shows) at once;
  // the samples loaded before are used: no full tile loads.
  server.clearLog();
  engine.setTime(v[11].t, true, ahead);
  await settle(engine, cam, vp);
  assert.equal(drawn(), "v12");
  assert.deepEqual(deltas().slice(0, 4), ["8-9.bin", "9-10.bin", "10-11.bin", "11-12.bin"]);
  assert.deepEqual(fullTiles(), []);
  // Version 23 is due: 7 versions past the loaded version 16, which was right until less than
  // the lead ago. No full tile chases version 23; version 16 stays until the next sample (24).
  server.clearLog();
  engine.setTime(v[22].t, true, ahead);
  // (Not settle: the tile is deliberately not at its due version.)
  const r = await spin(engine, cam, 100, vp);
  assert.equal(engine.stats().inFlight + engine.stats().queued, 0);
  assert.equal(drawn(), "v16");
  assert.equal(r.readyUntil, v[16].t);
  assert.ok(!fullTiles().includes(23) && !deltas().some(d => d.endsWith("-23.bin")), "version 23 is not loaded");
});

test("timelapse loads ahead: held at the lead, the due version loads even when no sample reaches it", async () => {
  // Versions every minute; the samples (every 8 min) fall on versions 32, 40, ... from here.
  const { engine, catalog, ds, data, renderer } = await setup({ bounds: [0, 0, 0, 0], versions: 70, coarse: 0 }, "static");
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const step = v[1].t - v[0].t;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  const drawn = (): string => {
    const px = (renderer.lastDraws[0]?.tex as FakeTexture | undefined)?.pixels;
    const i = px ? v.findIndex(ver => ver.pixels.length === px.length && ver.pixels.every((x, j) => x === px[j])) : -1;
    return i >= 0 ? `v${i + 1}` : "none";
  };
  engine.setDatastore(catalog, ds);
  engine.setTime(v[7].t);
  await settle(engine, cam, vp);
  // Version 25 is due and version 8 is drawn, which was right until version 9: exactly the lead
  // ago, where a timelapse holds (timelapseStep).
  const ahead = { aheadMs: 64 * step, leadMs: 16 * step };
  engine.setTime(v[24].t, true, ahead);
  const r = await spin(engine, cam, 300, vp);
  assert.equal(drawn(), "v25");
  assert.ok(r.readyUntil + ahead.leadMs > v[24].t, "playback can move on");
});

test("timelapse loads ahead: full tiles loaded ahead stay within a quarter of the texture cache", async () => {
  // Four textures of cache: one full tile ahead fits, the nine samples do not.
  const { engine, catalog, ds, server, data } = await setup({ bounds: [0, 0, 0, 0], versions: 70, coarse: 0 }, "static", { textureBudget: 4 * 256 * 1024 });
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const step = v[1].t - v[0].t;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  const fullTiles = () => tileReqs(server).map(l => Number(l.path.replace(/^.*\/(\d+)\.bin$/, "$1")));
  engine.setDatastore(catalog, ds);
  engine.setTime(v[0].t);
  await settle(engine, cam, vp);
  server.clearLog();
  engine.setTime(v[0].t, true, { aheadMs: 64 * step, leadMs: 8 * step });
  // The time stays put: what loaded ahead is kept, not evicted by later samples and loaded again.
  await spin(engine, cam, 400, vp);
  assert.deepEqual(fullTiles(), [8]);
  assert.equal(engine.stats().inFlight + engine.stats().queued, 0);
});

test("timelapse loads ahead: delta bodies stay within their budget, soonest first, and are not fetched again", async () => {
  // A budget of the first 6 deltas, while the 32-version look-ahead wants 32 of them.
  const probe = await setup({ bounds: [0, 0, 0, 0], versions: 70, coarse: 0 }, "static");
  let budget = 0;
  for (let a = 1; a <= 6; a++) {
    budget += (await probe.source.tileDelta(probe.ds.id, 0, 0, a, a + 1, new AbortController().signal)).byteLength;
  }
  const { engine, catalog, ds, data, server } = await setup({ bounds: [0, 0, 0, 0], versions: 70, coarse: 0 }, "static", { aheadBudget: budget });
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const step = v[1].t - v[0].t;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  engine.setTime(v[0].t);
  await settle(engine, cam, vp);
  perf().reset();
  // The time stays put: the deltas buffered are kept, not dropped for later ones and fetched again.
  engine.setTime(v[0].t, true, { aheadMs: 32 * step, leadMs: 4 * step });
  await spin(engine, cam, 400, vp);
  const keys = events("tile.request").map(e => String(e.detail?.key));
  assert.ok(keys.length > 0, "some deltas load ahead");
  assert.ok(keys.length < 32, `only what fits the budget loads ahead (${keys.length})`);
  assert.deepEqual(keys, [...new Set(keys)], "nothing is fetched twice");
  assert.deepEqual(keys, keys.map((_, i) => `ahead:0/0/0@${i + 1}-${i + 2}`), "soonest first");
  assert.equal(engine.stats().inFlight + engine.stats().queued, 0);
  // Seeking past them: the bodies left behind make room for the ones due next.
  await settle(engine, cam, vp);
  engine.setTime(v[39].t);
  await settle(engine, cam, vp);
  perf().reset();
  engine.setTime(v[39].t, true, { aheadMs: 32 * step, leadMs: 4 * step });
  await spin(engine, cam, 400, vp);
  const later = events("tile.request").map(e => String(e.detail?.key));
  assert.ok(later.length > 0, "deltas load ahead after the seek");
  assert.deepEqual(later, [...new Set(later)], "nothing is fetched twice after the seek");
  assert.deepEqual(later, later.map((_, i) => `ahead:0/0/0@${i + 40}-${i + 41}`), "soonest first after the seek");
  assert.equal(engine.stats().inFlight + engine.stats().queued, 0);
  // ...and they are kept: playback reaching version 43 applies them without fetching anything.
  server.clearLog();
  engine.setTime(v[42].t, true, { aheadMs: 0, leadMs: 0 });
  await settle(engine, cam, vp);
  assert.deepEqual(server.requests(/\/(tile|tiledelta)\//).map(l => l.path), []);
});

test("timelapse loads ahead: a look-ahead load in flight is not aborted when sooner work shows up", async () => {
  const { engine, catalog, ds, server, data } = await setup({ bounds: [0, 0, 0, 0], versions: 70, coarse: 0 }, "static", { maxInFlight: 2 });
  const v = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!.versions;
  const step = v[1].t - v[0].t;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  engine.setTime(v[0].t);
  await settle(engine, cam, vp);
  perf().reset();
  const ahead = { aheadMs: 64 * step, leadMs: 8 * step };
  const hold = server.hold(/\/tile\//);
  try {
    // One look-ahead slot: version 8's full tile is in flight...
    engine.setTime(v[0].t, true, ahead);
    await spin(engine, cam, 40, vp);
    assert.deepEqual(events("tile.request").map(e => e.detail?.key), ["0/0/0@8"]);
    // ...when playback passes version 8: the look-ahead now wants version 16 first.
    engine.setTime(v[9].t, true, ahead);
    await spin(engine, cam, 40, vp);
    assert.deepEqual(events("tile.abort"), [], "version 8 keeps loading");
  } finally {
    hold();
  }
  await spin(engine, cam, 100, vp);
  assert.equal(events("tile.abort").length, 0);
});

test("timelapse loads ahead: coarse levels load the next full tile as its own texture, drawn from its time on", async () => {
  const { engine, catalog, ds, server, data, renderer } = await setup({ bounds: [0, 0, 1, 1], versions: 3, coarse: 1 });
  const st = [...data.stores.values()][0];
  const v = st.tiles.get(tk(-1, 0, 0))!.versions;
  assert.equal(v.length, 3);
  const cam = { x: 256, y: 256, scale: 0.5 };
  const vp = { width: 512, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  engine.setTime(v[0].t);
  const first = await settle(engine, cam, vp);
  assert.equal(first.z, -1);
  server.clearLog();
  engine.setTime(v[0].t, true, { aheadMs: v[1].t - v[0].t, leadMs: 0 });
  await settle(engine, cam, vp);
  assert.deepEqual(tileReqs(server).map(l => l.path.replace(/^.*tile\/[^/]+\//, "")), ["-1/0/0/2.bin"], "version 2 is loaded ahead");
  const before = renderer.lastDraws[0].tex;
  engine.setTime(v[0].t + 1, true, { aheadMs: v[1].t - v[0].t, leadMs: 0 });
  engine.render(vp, engine.frame(cam, vp));
  assert.equal(renderer.lastDraws[0].tex, before, "version 1 is still drawn before version 2's time");
  server.clearLog();
  engine.setTime(v[1].t, true);
  const r = engine.frame(cam, vp);
  engine.render(vp, r);
  assert.equal(r.full, r.visible, "version 2 is drawn at once");
  assert.notEqual(renderer.lastDraws[0].tex, before);
  await settle(engine, cam, vp);
  assert.equal(tileReqs(server).length, 0);
});

test("a newer version that 404s still shows the older loaded version", async () => {
  const { engine, catalog, ds, server, data } = await setup({ bounds: [0, 0, 0, 0], versions: 2, coarse: 0 });
  const tile = [...data.stores.values()][0].tiles.get(tk(0, 0, 0))!;
  const v = tile.versions;
  const cam = { x: 0, y: 0, scale: 1 };
  const vp = { width: 512, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  engine.setTime(v[0].t);
  await settle(engine, cam, vp);
  // The (cached) timeline still lists version 2, but the tile and delta routes lose it.
  tile.versions = [v[0]];
  server.clearLog();
  engine.setTime(v[1].t);
  const r = await settle(engine, cam, vp);
  assert.ok(server.requests(/\/tile\/.*\/2\.bin$/).length === 1, "version 2 was tried");
  assert.equal(r.full, 1, "nothing more to load");
  assert.equal(r.draws.length, 1, "version 1 is still drawn");
});

test("perf counters: textureBytes is absolute after a reset; tilesFromCache counts tiles shown without a request", async () => {
  const { engine, catalog, ds } = await setup({ bounds: [0, 0, 3, 0], versions: 1, coarse: 0 });
  const vp = { width: 1024, height: 512, dpr: 1 };
  engine.setDatastore(catalog, ds);
  await settle(engine, { x: 256, y: 0, scale: 1 }, vp);
  assert.equal(perf().counters.tilesFromCache, 0, "everything was fetched");
  const bytes = engine.stats().textureBytes;
  assert.ok(bytes > 0);
  perf().reset();
  // One column to the right: the visible tiles were loaded before (view or ring).
  await settle(engine, { x: 768, y: 0, scale: 1 }, vp);
  assert.equal(perf().counters.textureBytes, engine.stats().textureBytes);
  assert.ok(perf().counters.textureBytes >= bytes);
  assert.equal(perf().counters.tilesFromCache, 2);
  assert.equal(perf().counters.tilesRequested, 0);
});

test("a datastore switch while the palette loads fetches each palette once", async () => {
  const data = syntheticDataset({ bounds: [0, 0, 1, 0], versions: 1, coarse: 0 });
  const other = syntheticDataset({ bounds: [0, 0, 1, 0], versions: 1, coarse: 0, dsId: "gw-test~2E1.nauvis.enemy", seed: 2 });
  const otherStore = [...other.stores.values()][0];
  otherStore.ds.force = "enemy";
  data.stores.set(otherStore.ds.id, otherStore);
  data.catalog.maps[0].surfaces[0].datastores.push(otherStore.ds);
  const server = await new MockServer(data).start();
  servers.push(server);
  const source = new ServerSource({ base: `${server.url}/api/v3/` });
  const catalog = await source.catalog();
  const [a, b] = catalog.maps[0].surfaces[0].datastores;
  const engine = new TerrainEngine({ source, renderer: new FakeRenderer(), loader: new DirectLoader() });
  engines.push(engine);
  const esc = (s: string) => s.replace(/[.~]/g, "\$&");
  const releaseA = server.hold(new RegExp(`/palette/${esc(a.id)}/`));
  const releaseB = server.hold(new RegExp(`/palette/${esc(b.id)}/`));
  // The second tile of the new datastore arrives after the old palette finished.
  const releaseTile = server.hold(new RegExp(`/tile/${esc(b.id)}/0/1/`));
  const cam = { x: 256, y: 0, scale: 1 };
  const vp = { width: 1024, height: 512, dpr: 1 };
  engine.setDatastore(catalog, a);
  await sleep(20);
  engine.setDatastore(catalog, b);
  await spin(engine, cam, 30, vp);
  releaseA();
  await spin(engine, cam, 30, vp);
  releaseTile();
  await spin(engine, cam, 30, vp);
  releaseB();
  const r = await settle(engine, cam, vp);
  assert.equal(r.full, 2);
  assert.equal(server.requests(new RegExp(`/palette/${esc(b.id)}/`)).length, 1);
});
