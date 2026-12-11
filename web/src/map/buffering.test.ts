import assert from "node:assert/strict";
import { test } from "node:test";
import { BUFFER_LEAD_S, timelapseStep } from "./buffering.ts";

const H = 3600_000;

test("timelapse buffering: full speed while the terrain is loaded ahead", () => {
  assert.deepEqual(timelapseStep(0, 16, H, Infinity), { time: 16 * 3600, buffering: false });
  assert.deepEqual(timelapseStep(0, 16, H, 10 * H), { time: 16 * 3600, buffering: false });
});

test("timelapse buffering: at most BUFFER_LEAD_S of playback past the loaded terrain, never backwards", () => {
  const lead = BUFFER_LEAD_S * H;
  // The terrain is right until 1000: playback may reach 1000 + lead and holds there.
  assert.deepEqual(timelapseStep(0, 1000, H, 1000), { time: 1000 + lead, buffering: true });
  assert.deepEqual(timelapseStep(1000 + lead, 16, H, 1000), { time: 1000 + lead, buffering: true });
  // Already further ahead (a seek, a tile that fell behind): it holds, it does not jump back.
  assert.deepEqual(timelapseStep(5 * H, 16, H, 0), { time: 5 * H, buffering: true });
  // Unknown (the version answers are loading): wait.
  assert.deepEqual(timelapseStep(7, 16, H, -Infinity), { time: 7, buffering: true });
  // Slowed down rather than stopped while the loaded horizon moves forward slowly.
  assert.deepEqual(timelapseStep(lead, 16, H, 100), { time: lead + 100, buffering: true });
});
