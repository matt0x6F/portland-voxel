import type { Weather } from './weather';

// The site's live data (worker/index.ts, on the site's own origin under /api/): polled while the tab is visible, and
// left alone while it is hidden. The Worker's answers carry how long they stay fresh, so the browser's cache absorbs
// any poll that comes early. Where there is no Worker (a plain static host, or `pnpm dev` without `pnpm dev:api`) a
// poll just fails and the map stays on its timetable and climatology.

export interface LiveWeather { at: string; station: string; said: string; temp: number | null; w: Weather }
/** [block, delay s (negative: late), time ms, route, vehicle, lat, lon, bearing] */
export type LiveVehicle = [number, number, number, number, number, number, number, number];
export interface LiveVehicles { at: number; v: LiveVehicle[] }

export function poll<T>(path: string, everySec: number, on: (data: T | null) => void) {
  let timer = 0, stopped = false, busy = false, fails = 0;
  const tick = async () => {
    clearTimeout(timer);
    if (stopped || busy || document.hidden) return;
    busy = true;
    let ok = false;
    try {
      const res = await fetch(`/api/${path}`);
      ok = res.ok;
      on(ok ? await res.json() as T : null);
    } catch {
      on(null);
    } finally {
      busy = false;
    }
    // failing (no Worker, upstream down, no key): back off, doubling up to 10 minutes
    fails = ok ? 0 : fails + 1;
    if (!stopped && !document.hidden) timer = setTimeout(tick, Math.min(everySec * 2 ** fails, Math.max(everySec, 600)) * 1000);
  };
  const onVis = () => { if (!document.hidden) tick(); };
  document.addEventListener('visibilitychange', onVis);
  tick();
  return { stop() { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVis); } };
}
