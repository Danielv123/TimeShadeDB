// Timelapse buffering, like a video player: the terrain due in the next LOAD_AHEAD_S of
// playback loads ahead (TerrainEngine.setTime), and the displayed time does not run ahead of
// the loaded terrain (FrameResult.readyUntil) by more than a little; playback slows down, or
// holds, until the tiles catch up. DOM-free.

/** A timelapse runs at most this much playback (seconds at its speed) past the loaded terrain. */
export const BUFFER_LEAD_S = 0.5;
/** A timelapse loads the terrain due in the next this many seconds of playback ahead of time. */
export const LOAD_AHEAD_S = 2;
/** A hold shorter than this is not shown as buffering (loads landing every few frames). */
export const BUFFERING_SHOW_MS = 400;

/**
 * The next timelapse time after `dtMs` of wall time at `speed` map ms per second, given that
 * the drawn terrain is right up to `readyUntil` (-Infinity: unknown yet, so wait). It never
 * moves backwards; `buffering` is true when it was held back.
 */
export function timelapseStep(time: number, dtMs: number, speed: number, readyUntil: number): { time: number; buffering: boolean } {
  const next = time + (dtMs / 1000) * speed;
  const limit = readyUntil + BUFFER_LEAD_S * speed;
  return { time: Math.max(time, Math.min(next, limit)), buffering: next > limit };
}
