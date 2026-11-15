// The site's one bit of server: live data, fetched upstream at most once per data centre per freshness window and
// cached in Cloudflare's edge cache (the Cache API), stale-while-revalidate. Everything else is static assets, served
// without running this script (wrangler.jsonc: run_worker_first covers /api/* only).
//
//   /api/vehicles  TriMet's vehicle positions and delays (its AppID stays here, a secret: TRIMET_APPID), ~15 s fresh
//   /api/weather   the latest observation at Portland airport (NWS, no key), as the viewer's weather, ~10 min fresh
//
// A cached copy is served as is while fresh. Once stale (but within `stale` more seconds) it is still served at once,
// and refreshed in the background; the first request to see it stale also re-stamps it fresh for LOCK seconds, so the
// other requests arriving meanwhile don't all go upstream too. Past that, or with nothing cached, the request waits
// for upstream. If upstream fails, any copy still cached is served rather than an error.

interface Env {
  ASSETS: Fetcher;
  TRIMET_APPID?: string;
  NWS_CONTACT?: string; // NWS asks for a contact in the User-Agent: a URL or email (wrangler.jsonc vars)
}

interface Feed { ttl: number; stale: number; load: (env: Env) => Promise<unknown> }

const FEEDS: Record<string, Feed> = {
  '/api/vehicles': { ttl: 15, stale: 120, load: vehicles },
  '/api/weather': { ttl: 600, stale: 3 * 3600, load: weather },
};
const LOCK = 10;        // s: a stale copy re-stamped fresh this long while one request refreshes it
const STAMP = 'x-fetched-at';

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url), feed = FEEDS[url.pathname];
    if (!feed) return url.pathname.startsWith('/api/') ? json({ error: 'not found' }, 404) : env.ASSETS.fetch(req);
    if (req.method !== 'GET' && req.method !== 'HEAD') return json({ error: 'GET only' }, 405);
    return serve(url.origin + url.pathname, feed, env, ctx); // the key ignores the query: no cache-busting upstream
  },
} satisfies ExportedHandler<Env>;

async function serve(key: string, feed: Feed, env: Env, ctx: ExecutionContext): Promise<Response> {
  const cache = caches.default, now = Date.now();
  const hit = await cache.match(key);
  const age = hit ? (now - Number(hit.headers.get(STAMP))) / 1000 : Infinity;
  if (hit && age < feed.ttl) return reply(hit, feed, age, 'fresh');
  if (hit && age < feed.ttl + feed.stale) {
    const body = await hit.clone().text();
    ctx.waitUntil(store(cache, key, body, now - (feed.ttl - LOCK) * 1000, feed).then(() => refresh(key, feed, env)).catch(() => {}));
    return reply(hit, feed, age, 'stale');
  }
  try {
    return reply(await refresh(key, feed, env), feed, 0, 'miss');
  } catch (e) {
    if (hit) return reply(hit, feed, age, 'stale-error');
    return json({ error: String(e instanceof Error ? e.message : e) }, 502);
  }
}

// one upstream fetch per key per isolate at a time; the result goes into the cache
const inflight = new Map<string, Promise<Response>>();
function refresh(key: string, feed: Feed, env: Env): Promise<Response> {
  let p = inflight.get(key);
  if (!p) {
    p = feed.load(env).then(async (data) => {
      const res = await store(caches.default, key, JSON.stringify(data), Date.now(), feed);
      return res;
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p.then((r) => r.clone());
}

// the cached copy is kept for the whole fresh + stale window; its own stamp says how old the data is
async function store(cache: Cache, key: string, body: string, stamp: number, feed: Feed): Promise<Response> {
  const res = new Response(body, { headers: { 'content-type': 'application/json', [STAMP]: String(stamp),
    'cache-control': `public, s-maxage=${feed.ttl + feed.stale}` } });
  await cache.put(key, res.clone());
  return res;
}

// to the browser: cached for what is left of the copy's freshness, so a reload or an early poll doesn't come back here
function reply(res: Response, feed: Feed, age: number, state: string): Response {
  const left = Math.max(1, Math.round(feed.ttl - age));
  return new Response(res.body, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${state === 'fresh' || state === 'miss' ? left : 1}`,
    'x-cache': state, 'x-age': String(Math.round(Math.max(0, age))) } });
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function upstream<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`);
  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------- TriMet vehicles

// Portland's city limits and a margin (lon, lat): the built map
const BBOX = '-122.86,45.42,-122.45,45.67';

interface TriMetVehicle { blockID: number; delay: number; time: number; routeNumber: number; vehicleID: number; latitude: number; longitude: number; bearing: number; tripID: string }
interface TriMetResult { resultSet: { queryTime: number; vehicle?: TriMetVehicle[]; error?: { content: string } } }

/** {at: ms epoch, v: [[block, delay s (negative late), time ms, route, vehicle, lat, lon, bearing], ...]} */
async function vehicles(env: Env) {
  if (!env.TRIMET_APPID) throw new Error('TRIMET_APPID is not set');
  const q = new URLSearchParams({ appID: env.TRIMET_APPID, bbox: BBOX });
  const { resultSet: r } = await upstream<TriMetResult>(`https://developer.trimet.org/ws/v2/vehicles?${q}`);
  if (r.error) throw new Error(`TriMet: ${r.error.content}`);
  return { at: r.queryTime, v: (r.vehicle ?? []).map((v) =>
    [v.blockID, v.delay, v.time, v.routeNumber, v.vehicleID, +v.latitude.toFixed(5), +v.longitude.toFixed(5), v.bearing]) };
}

// ---------------------------------------------------------------- NWS weather

const STATION = 'KPDX';
const CLOUD: Record<string, number> = { SKC: 0, CLR: 0, FEW: 0.15, SCT: 0.4, BKN: 0.75, OVC: 1, VV: 1 };

interface Obs {
  timestamp: string; textDescription: string;
  temperature: { value: number | null };
  presentWeather: { intensity: string | null; weather: string }[];
  cloudLayers: { amount: string }[];
  snowDepth?: { value: number | null };
}

/** {at: ISO time, said: "light rain", temp: °C, w: {cloud, rain, snow, cover}} in the viewer's weather terms (src/weather.ts) */
async function weather(env: Env) {
  const ua = `portland-voxel (${env.NWS_CONTACT || 'no contact set'})`;
  const { properties: o } = await upstream<{ properties: Obs }>(`https://api.weather.gov/stations/${STATION}/observations/latest`,
    { headers: { 'user-agent': ua, accept: 'application/geo+json' } });
  const strength = (i: string | null) => (i === 'light' ? 0.55 : i === 'heavy' ? 1 : 0.8);
  let rain = 0, snow = 0, fog = false;
  for (const p of o.presentWeather ?? []) {
    if (/snow|ice pellets|ice crystals/.test(p.weather)) snow = Math.max(snow, strength(p.intensity));
    else if (/rain|drizzle|thunder|hail/.test(p.weather)) rain = Math.max(rain, p.weather === 'drizzle' ? 0.35 : strength(p.intensity));
    else if (/fog|mist/.test(p.weather)) fog = true;
  }
  const cloud = Math.max(rain || snow || fog ? 1 : 0, ...(o.cloudLayers ?? []).map((l) => CLOUD[l.amount] ?? 0));
  const cover = snow > 0 || (o.snowDepth?.value ?? 0) > 0 ? 1 : 0; // snow on the ground: while it snows, or when reported
  // the description is shown as is: kept to plain words (letters, spaces, a few marks), and short
  const said = (o.textDescription || '').toLowerCase().replace(/[^a-z ,\-\/]/g, '').slice(0, 60).trim();
  return { at: o.timestamp, station: STATION, said, temp: typeof o.temperature.value === 'number' ? o.temperature.value : null,
    w: { cloud, rain, snow, cover } };
}
