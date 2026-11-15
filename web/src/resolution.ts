// The render scale steered by frame time. The post chain (AO, bloom, depth blur, SMAA) costs per drawn pixel, so a
// 2x retina canvas or a 5K display at 1x runs at 25-40 fps while the same view at fewer pixels runs at 60+. Every
// half second the median frame decides: slower than SLOW, step down (by how far off, at most three rungs); at the
// display's pace (FAST, which a 60 Hz vsync-locked frame meets too) for a second, try one rung up. A rung that was
// tried and fell back is left alone for a while, longer each time it fails, so the scale doesn't flap. The canvas
// keeps its CSS size; the browser stretches a smaller drawing buffer to it.
const SLOW = 1 / 50, FAST = 0.0175, WINDOW = 0.5;
const LADDER = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2];

// max: the sharpest scale worth drawing (the display's, capped), read each window so that moving the window to
// another screen follows it
export function makeResolution(apply: (scale: number) => void, max: () => number) {
  let top = 0, levels: number[] = [], i = 0;
  const rebuild = () => {
    const was = levels[i] ?? Infinity;
    top = max();
    levels = [...LADDER.filter((s) => s < top - 0.01), top];
    i = levels.length - 1;
    while (i > 0 && levels[i] > was + 0.01) i--;
  };
  rebuild();
  let frames: number[] = [], sum = 0, fastRuns = 0, settle = 0;
  let upAt = -Infinity, wait = 4000, blockedUntil = 0, wentUp = false;
  const set = (j: number, now: number) => {
    if (j < i && now - upAt < 3000) {
      // the rung just tried could not hold: leave it be, longer each time
      blockedUntil = now + wait; wait = Math.min(60000, wait * 2);
    }
    wentUp = j > i;
    if (wentUp) upAt = now;
    i = j; fastRuns = 0; settle = 1; // the window after a resize carries its cost: let it pass
    apply(levels[i]);
  };
  return {
    get scale() { return levels[i]; },
    // dt in seconds, now in ms; frames while loading are not passed in
    frame(dt: number, now: number) {
      frames.push(dt); sum += dt;
      if (sum < WINDOW || frames.length < 10) return;
      const median = frames.sort((a, b) => a - b)[frames.length >> 1];
      frames = []; sum = 0;
      if (max() !== top) { rebuild(); set(i, now); return; }
      if (settle > 0) { settle--; return; }
      if (median > SLOW && i > 0) {
        // fill cost goes with the pixel count, the square of the scale: aim for the rung that would just meet SLOW
        const want = levels[i] * Math.sqrt(SLOW / median);
        let j = i - 1;
        while (j > 0 && j > i - 3 && levels[j] > want) j--;
        set(j, now);
      } else if (median < FAST && i < levels.length - 1) {
        if (++fastRuns >= 2 && now >= blockedUntil) set(i + 1, now);
      } else {
        fastRuns = 0;
        if (wentUp && now - upAt > 20000) wait = 4000; // a step up held a while: forget the old failures
      }
    },
  };
}
