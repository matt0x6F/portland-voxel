import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Bar } from './bar';
import { Caption } from './caption';
import { installCity } from './city';
import { Daylight } from './daylight';
import { Flood } from './flood';
import { loadFoliage } from './foliage';
import { loadWindows } from './windows';
import { Fountains } from './fountains';
import { Hud } from './hud';
import { Labels } from './labels';
import { type LiveVehicles, type LiveWeather, poll } from './live';
import type { Detail, Streets } from './streets';
import type { Transit } from './transit';
import { Nav, type Mode, type Ride } from './nav/nav';
import { makePost } from './post';
import type { SearchItem } from './search';
import { StreetLife } from './sim/life';
import type { Kind, TrafficData } from './sim/types';
import { TileStreamer } from './stream';
import type { Facts, Label, Meta, Place, View } from './types';
import { dateOf, dayOfYear, hourAt, portlandNow, solarNoon } from './sun';
import { $, coarsePointer, dataUrl, ease, el, esc, fetchJson, lerp } from './util';
import { pkinLight } from './sky';
import { type Climate, Precip, typical, type Weather, WEATHERS } from './weather';
import type { World } from './world';
import { makeUniforms, makeVoxelMaterial, type BuildUniforms, type Engine, type ZoneUniforms } from './voxelMaterial';
import './style.css';

declare global {
  interface Window { __ready?: boolean; __three?: object; __life?: StreetLife; __streamer?: TileStreamer; __transit?: Transit }
}

// Warszawa-Bulwary gauge, cm (scale since 1 Nov 2025)
const RIVER = { 'tiny creek': -355, 'record low': 104, typical: 185, '2010 flood': 879, '1844 flood': 963 }; // below the record, the estimated bed (scripts/flood.py)

const TODAY = portlandNow().day; // Portland's today, not the viewer's (the date line can split them)
const DAYS = { midsummer: 172, midwinter: 355, today: TODAY };

const qs = new URLSearchParams(location.search);
// The clock is live -- Portland's time now, following it second by second -- unless a link pins a moment (?date, ?hour)
// or the viewer drags the date or time; dragging the time back onto its "now" mark makes it live again.
let live = !qs.get('date') && !qs.get('hour');
let phoneZones = false; // pickEngine set the phone default (not the address bar)
let engine: Engine = pickEngine(); // 'lod' once a citywide meta (meta.chunks) has loaded, on any device
const renderer = makeRenderer();
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(28, innerWidth / innerHeight, 0.5, 9000);
const controls = makeControls();
const post = makePost(renderer, scene, camera);
const daylight = new Daylight(renderer, scene, engine === 'zones' ? 2048 : 4096);
const nav = new Nav(camera, controls, renderer.domElement, scene, (v) => flyTo(v), onMode);
const bar = new Bar({ days: DAYS, weathers: ['live', 'typical', ...Object.keys(WEATHERS)], river: RIVER, onDay: (d) => { live = false; setDay(d); followLive(); share(); },
  onDayEnd: () => { if (weatherName === 'typical') setWeather('typical'); },
  onHour: (h) => {
    const n = portlandNow();
    live = daylight.day === n.day && Math.abs(h - n.hour) < 2 / 60; // snapped onto "now": live again
    setHour(live ? n.hour : h);
    followLive();
    share();
  }, onWeather: (w) => { chosenWeather = w; setWeather(w); share(); }, onRiver: (cm) => flood?.setGauge(cm) });
const precip = new Precip(scene);
const map = new THREE.Box3();
const tiltShift = qs.get('tilt') !== '0' && innerWidth >= 600 && (engine === 'city' || qs.get('tilt') === '1');
let world: World | null = null, labels: Labels | null = null, hud: Hud | null = null;
let life: StreetLife | null = null, flood: Flood | null = null, fountains: Fountains | null = null;
let city: { gate: (x: number, z: number) => boolean; readonly complete: boolean; detail?: Detail } | null = null;
let uniforms: ReturnType<typeof makeUniforms> | null = null, streamer: TileStreamer | null = null, views: Record<string, View> = {};
let fly: ((now: number) => void) | null = null;
let streets: Streets | null = null;
let transit: Transit | null = null;
let barRect: DOMRect | null = null;
let climate: Climate | null = null;
let setWindows: ((hour: number, day: number) => void) | null = null;

nav.cancelFly = () => { fly = null; };
bar.setRiver(RIVER.typical);
bar.showRiver(false);
new ResizeObserver(() => { barRect = null; }).observe(bar.el);
el('div', '', `<div>adapted from <a href="https://github.com/stared/warsaw-vibe-voxel" target="_blank" rel="noopener">Warsaw in voxels</a> by <a href="https://p.migdal.pl/" target="_blank" rel="noopener">Piotr Migdał</a> & Opus 5.5</div>
  <div>DOGAMI lidar 2014, Oregon imagery 2022, <a href="https://developer.trimet.org/" target="_blank" rel="noopener">TriMet schedules and live data</a>, <a href="https://www.weather.gov/" target="_blank" rel="noopener">NWS weather</a> and <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a></div>`).id = 'credits';
if (qs.get('ui') === '0') document.body.classList.add('noui');
addEventListener('resize', onResize);
addEventListener('keydown', (e) => {
  if (e.key === '/' && !(e.metaKey || e.ctrlKey || e.altKey) && !(e.target as Element).closest?.('input')) { bar.search.input.focus(); e.preventDefault(); }
});
tamePinch(renderer.domElement);
boot();

// phones get the real area over clay (zones.ts); ?engine=full insists on the whole city
function pickEngine(): Engine {
  if (Math.min(screen.width, screen.height) < 600 && !qs.get('shape') && qs.get('engine') !== 'full') {
    phoneZones = true;
    qs.set('shape', 'budget'); qs.set('budget', '0.75');
    history.replaceState(null, '', `?${qs}`);
  }
  return qs.get('shape') ? 'zones' : 'city';
}

function makeRenderer() {
  const r = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance', preserveDrawingBuffer: true });
  r.setPixelRatio(Math.min(devicePixelRatio, 2));
  r.setSize(innerWidth, innerHeight);
  r.shadowMap.enabled = true;
  r.shadowMap.type = THREE.PCFShadowMap;
  r.toneMapping = THREE.NoToneMapping;
  r.outputColorSpace = THREE.SRGBColorSpace;
  $('#app').appendChild(r.domElement);
  return r;
}

function makeControls() {
  const c = new OrbitControls(camera, renderer.domElement);
  Object.assign(c, { enableDamping: true, dampingFactor: 0.16, rotateSpeed: 0.3, minDistance: 4, maxDistance: 7000, screenSpacePanning: false, zoomToCursor: true, zoomSpeed: 2.0 });
  if (coarsePointer()) Object.assign(c, { panSpeed: 1.6, zoomSpeed: 1 }); // the map moves and scales with the fingers
  return c;
}

// a trackpad pinch arrives as Ctrl+wheel, which OrbitControls amplifies 10x: re-sent as a plain wheel at ~3x
function tamePinch(dom: HTMLElement) {
  dom.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !e.isTrusted || nav.mode !== 'orbit') return;
    e.stopImmediatePropagation(); e.preventDefault();
    dom.dispatchEvent(new WheelEvent('wheel', { deltaY: e.deltaY * 3, deltaMode: e.deltaMode, clientX: e.clientX, clientY: e.clientY, bubbles: true, cancelable: true }));
  }, { capture: true, passive: false });
}

function onResize() {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  post.composer.setSize(innerWidth, innerHeight);
  barRect = null;
}

function onMode(m: Mode, ride: Ride | null) {
  document.body.classList.toggle('walking', m !== 'orbit');
  hud?.set(m, ride);
}

const focus = () => (nav.mode === 'orbit' ? controls.target : camera.position);

function setHour(h: number) {
  daylight.apply(h);
  bar.setHour(h);
  transit?.setClock(daylight.day, h);
}

const timesOf = (d: number) => ({ morning: Math.max(7.5, hourAt(d, 6, false)), midday: solarNoon(d), 'golden hour': hourAt(d, 5, true),
  'blue hour': hourAt(d, -7, true), night: Math.min(23.5, Math.max(23, hourAt(d, -14, true))),
  ...(d === portlandNow().day ? { now: portlandNow().hour } : {}) }); // on today, the time slider marks Portland's now

function setDay(d: number) {
  const times: Record<string, number> = timesOf(daylight.day);
  const was = Object.entries(times).find(([k, h]) => k !== 'now' && Math.abs(h - daylight.hour) < 1 / 3)?.[0] as keyof ReturnType<typeof timesOf> | undefined;
  daylight.day = d;
  const now = timesOf(d);
  bar.setDay(d, now);
  offerWeathers(d);
  setHour((was && now[was]) ?? daylight.hour);
}

function offerWeathers(d: number) {
  const snow = climate?.snowy[d - 1] ?? true;
  bar.offer('snow', snow);
  if (!snow && weatherName === 'snow') setWeather('typical');
}

let weatherName = 'typical';
let fade: { from: Weather; to: Weather; t0: number } | null = null;
function setWeather(name: string, now = false) {
  if (name === 'live' && !liveWeatherOK()) name = 'typical';
  weatherName = name;
  const t = name === 'typical' && climate ? typical(climate, daylight.day) : null;
  const lw = name === 'live' ? liveWeather : null;
  const to = lw?.w ?? t?.w ?? WEATHERS[name] ?? WEATHERS.clear;
  // the mark goes into html (bar.setWeather): the observation's words are NWS's, escaped
  bar.setWeather(name, lw ? esc([lw.said, lw.temp === null ? '' : `${Math.round(lw.temp)}°C`].filter(Boolean).join(', ')) : t?.said ?? '');
  fade = now ? null : { from: { ...daylight.weather }, to, t0: performance.now() };
  if (now) { daylight.weather = to; daylight.apply(daylight.hour); }
}

// The weather as observed now at PDX (worker/index.ts): offered on the live clock while the observation is under
// three hours old, and the default there unless the viewer picks another; off the live clock, the typical weather.
let liveWeather: LiveWeather | null = null;
let chosenWeather: string | null = null; // picked in the menu or the link; null: follow the live weather
const liveWeatherOK = () => live && !!liveWeather && Date.now() - Date.parse(liveWeather.at) < 3 * 3600e3;
function followLive() {
  bar.offer('live', liveWeatherOK());
  const want = chosenWeather === null || chosenWeather === 'live' ? (liveWeatherOK() ? 'live' : 'typical') : null;
  if (want && want !== weatherName) setWeather(want);
  transit?.setLiveClock(live);
}
function onLiveWeather(w: LiveWeather | null) {
  if (!w) return; // a failed poll keeps the last observation (it ages out above)
  const changed = JSON.stringify(w.w) !== JSON.stringify(liveWeather?.w) || w.said !== liveWeather?.said;
  liveWeather = w;
  if (weatherName === 'live' && changed) setWeather('live');
  else followLive();
}

function stepWeather(now: number) {
  if (!fade) return;
  const k = Math.min(1, (now - fade.t0) / 1500), e = ease(k), { from, to } = fade;
  daylight.weather = { cloud: lerp(from.cloud, to.cloud, e), rain: lerp(from.rain, to.rain, e), snow: lerp(from.snow, to.snow, e), cover: lerp(from.cover, to.cover, e) };
  daylight.apply(daylight.hour);
  if (k >= 1) fade = null;
}

let shareT = 0;
function share() {
  clearTimeout(shareT);
  shareT = setTimeout(() => {
    const d = dateOf(daylight.day);
    if (live) { qs.delete('date'); qs.delete('hour'); } else { // a live link stays live; a chosen moment is pinned
      qs.set('date', `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
      qs.set('hour', daylight.hour.toFixed(2));
    }
    // a link on the live clock follows the live weather unless it names another; off it, the typical weather is the default
    if (weatherName === 'live' || (weatherName === 'typical' && !live)) qs.delete('weather'); else qs.set('weather', weatherName);
    history.replaceState(null, '', `?${qs}`);
  }, 400);
}

function flyTo(v: Pick<View, 'pos' | 'target' | 'ms'>) {
  const p0 = camera.position.clone(), q0 = controls.target.clone(), t0 = performance.now();
  const p1 = new THREE.Vector3(...v.pos), q1 = new THREE.Vector3(...v.target);
  fly = (now) => {
    const t = Math.min(1, (now - t0) / (v.ms ?? 1600)), e = ease(t);
    camera.position.lerpVectors(p0, p1, e);
    controls.target.lerpVectors(q0, q1, e);
    if (t >= 1) fly = null;
  };
}

// frame a place from the current compass direction, ~30° down, with a label on it; at street level, walk there
function goPlace(x: number, y: number, size: number, pin: Facts | null, name = pin?.name ?? '') {
  if (!world) return;
  const g = world.groundAt(x, y), top = world.top(Math.floor(x), Math.floor(y)), h = Math.max(0, top - g);
  labels?.pin(pin && { ...pin, x, y, z: Math.max(top, g + 2) });
  if (nav.mode !== 'orbit') {
    nav.setWalk({ at: new THREE.Vector3(x + 0.5, g, y + 0.5), deckOK: /^(Most|Kładka|Wiadukt)\b/.test(name) });
    return;
  }
  const t = new THREE.Vector3(x + 0.5, g + Math.min(h * 0.5, 60), y + 0.5);
  const dist = Math.min(800, Math.max(170, size * 1.6 + h * 1.8));
  const az = Math.atan2(camera.position.x - controls.target.x, camera.position.z - controls.target.z), el = 0.52;
  const pos = t.clone().add(new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).multiplyScalar(dist));
  flyTo({ pos: pos.toArray(), target: t.toArray() });
}

function goView(v: View) {
  nav.setOrbit();
  labels?.pin(null);
  flyTo(v);
}

function onLabel(l: Label) {
  const v = Object.values(views).find((w) => w.label === l.name);
  if (v && nav.mode === 'orbit') goView(v);
  else goPlace(l.x, l.y, 60, null, l.name);
}

// moving trams are hard to click from the air: the nearest one to what you look at
function followNearest(kind: Kind) {
  const ag = life?.nearest(kind, focus(), null);
  if (ag) nav.startRide(ag);
}

function searchItems(meta: Meta): SearchItem[] {
  return [
    ...Object.values(meta.views).map((v) => ({ name: v.label, kind: 'viewpoint', featured: true, go: () => goView(v) })),
    ...meta.labels.map((l) => ({ name: l.name, alt: [l.en, l.alt].join(' '), kind: l.kind, go: () => goPlace(l.x, l.y, Math.max(40, (l.R ?? 20) * 1.4), null, l.name) })),
    // street life (sim/life.ts) runs on a district map only: the citywide map has no one to follow yet
    ...(engine === 'lod' ? [] : [
      { name: 'Follow a tram', alt: 'tramwaj tram ride follow jedź', kind: 'action', go: () => followNearest('tram') },
      { name: 'Follow a car', alt: 'samochód car bus autobus ride follow jedź', kind: 'action', go: () => followNearest('car') },
      { name: 'Follow someone', alt: 'person people pieszy przechodzień idź walk with follow', kind: 'action', go: () => followNearest('person') },
    ]),
  ];
}

// keep the focus over the city and the camera within 1.5 km of it
function keepInside() {
  if (map.isEmpty() || nav.turning) return;
  const t = controls.target, p = camera.position, m = 60, M = 1500;
  const cx = THREE.MathUtils.clamp(t.x, map.min.x + m, map.max.x - m), cz = THREE.MathUtils.clamp(t.z, map.min.z + m, map.max.z - m);
  if (cx !== t.x || cz !== t.z) { const d = new THREE.Vector3(cx - t.x, 0, cz - t.z); t.add(d); p.add(d); }
  p.x = THREE.MathUtils.clamp(p.x, map.min.x - M, map.max.x + M);
  p.z = THREE.MathUtils.clamp(p.z, map.min.z - M, map.max.z + M);
}

async function boot() {
  let meta: Meta;
  [meta, climate] = await Promise.all([fetchJson<Meta>(dataUrl('meta.json')), fetchJson<Climate>(dataUrl('climate.json'))]);
  views = meta.views;
  if (meta.chunks) {
    // the citywide map: streamed by distance, and seen from far enough to need a longer view than one district
    engine = 'lod';
    if (phoneZones) { // the phone default doesn't apply here: out of the address bar, so shared links don't carry it
      qs.delete('shape'); qs.delete('budget');
      history.replaceState(null, '', `?${qs}`);
    }
    camera.far = Math.max(camera.far, 1.5 * Math.max(meta.W, meta.D));
    camera.updateProjectionMatrix();
    controls.maxDistance = Math.max(controls.maxDistance, 0.9 * Math.max(meta.W, meta.D));
  }
  uniforms = makeUniforms(meta, engine);
  if (engine !== 'lod') { // map-sized layers: one texture over the whole map, which a city does not fit
    loadFoliage(meta, uniforms).then((city) => bar.setDays({ 'leaves out': city.leaf, 'trees in colour': city.colour, 'leaves down': city.fall, ...DAYS }))
      .catch((e) => console.warn('foliage', e));
    loadWindows(meta, uniforms).then((set) => { setWindows = set; }).catch((e) => console.warn('windows', e));
  }
  streamer = new TileStreamer(meta, makeVoxelMaterial(uniforms), scene);
  world = nav.world = streamer.world;
  nav.streamer = streamer;
  map.set(new THREE.Vector3(0, 0, 0), new THREE.Vector3(meta.W, meta.H, meta.D));
  const v0 = views[qs.get('view') ?? ''] ?? views.overview, cam = qs.get('cam')?.split(',').map(Number);
  camera.position.set(...(cam ? [cam[0], cam[1], cam[2]] as const : v0.pos));
  controls.target.set(...(cam ? [cam[3], cam[4], cam[5]] as const : v0.target));
  daylight.uniforms = uniforms;
  daylight.bloom = post.bloom;
  daylight.ao = post.n8.configuration;
  daylight.theta = (meta.theta_deg || 0) * Math.PI / 180;
  const md = qs.get('date')?.split('-').map(Number);
  setDay(md ? dayOfYear(new Date(new Date().getFullYear(), md[0] - 1, md[1])) : TODAY);
  const w0 = qs.get('weather') ?? '';
  if (w0 in WEATHERS || w0 === 'typical') chosenWeather = w0;
  setWeather(chosenWeather ?? 'typical', true);
  bar.offer('live', false);
  poll<LiveWeather>('weather', 300, onLiveWeather);
  // live: now in Portland; a link with only ?date= pins the day at its golden hour
  setHour(live ? portlandNow().hour : qs.get('hour') ? +qs.get('hour')! : timesOf(daylight.day)['golden hour']);
  if (engine === 'lod') {
    city = (await import('./lod')).installLod({ streamer, meta, camera, uniforms, focus, qs });
  } else if (engine === 'zones') {
    await (await import('./zones')).installZones({ streamer, uniforms: uniforms as typeof uniforms & ZoneUniforms, meta, focus, qs, composer: post.composer, n8: post.n8, camera });
    document.body.classList.remove('loading');
  } else {
    city = await installCity({ streamer, uniforms: uniforms as typeof uniforms & BuildUniforms, meta, scene, focus, camera, caption: new Caption() });
  }
  labels = new Labels(meta.labels, onLabel);
  // street names on the streets (scripts/streets.py): the citywide map only; ?streets=0 leaves them off
  if (engine === 'lod' && qs.get('streets') !== '0') {
    import('./streets').then((m) => m.loadStreets(scene, renderer.capabilities.getMaxAnisotropy(), city?.detail))
      .then((s) => { streets = s; }).catch((e) => console.warn('streets', e));
  }
  // TriMet on its timetable (scripts/transit.py), on the clock; ?transit=0 leaves it off
  if (engine === 'lod' && qs.get('transit') !== '0') {
    import('./transit').then((m) => m.loadTransit(scene)).then((t) => {
      transit = window.__transit = t;
      if (city?.detail) t.fine = city.detail.fine;
      t.setClock(daylight.day, daylight.hour);
      t.setLiveClock(live);
      // TriMet's live delays (worker/index.ts): each vehicle shifted along its timetable by how late it runs
      if (t.canGoLive) poll<LiveVehicles>('vehicles', 15, (v) => t.setLive(v));
    }).catch((e) => console.warn('transit', e));
  }
  if (city) labels.gate = city.gate;
  hud = new Hud(renderer.domElement, nav.mode);
  bar.search.setItems(searchItems(meta));
  fetchJson<{ places: Place[] }>(dataUrl('places.json')).then(({ places }) => bar.search.setItems([...searchItems(meta),
    ...places.map(([name, kind, x, y, size, alt]) => ({ name, alt, kind, go: () => goPlace(x, y, size, { name, kind }) }))]));
  fountains = new Fountains(scene, meta.jets ?? []);
  flood = new Flood(scene, uniforms, meta);
  // the river gauge and street life exist for a district map only (scripts/flood.py, traffic.py): the citywide map
  // doesn't ask for files it doesn't have (each would be a 404 in the console)
  if (engine !== 'lod') {
    flood.load().then(() => { bar.river.input.disabled = false; flood!.setGauge(RIVER.typical); }).catch((e) => console.warn('flood', e));
    fetchJson<TrafficData>(dataUrl('traffic.json')).then((td) => {
      life = nav.life = new StreetLife(scene, td);
      life.world = world;
      window.__life = life;
    }).catch((e) => console.warn('traffic', e));
  }
  $('#loading').classList.add('hidden');
  window.__streamer = streamer;
  window.__ready = true;
}

let lastT = performance.now(), riverT = 0, riverSeen = -1e9;
const frames: number[] = [];
const t0 = lastT;
let clockT = 0;
// the live clock: once a second, Portland's time; past midnight the day turns (and today's typical weather with it);
// the time slider's "now" mark moves along
function tickClock(now: number) {
  if (!live || now - clockT < 1000) return;
  clockT = now;
  const n = portlandNow();
  if (n.day !== daylight.day) {
    setDay(n.day);
    if (weatherName === 'typical') setWeather('typical');
  }
  bar.setHourMarks(timesOf(n.day));
  setHour(n.hour);
}

renderer.setAnimationLoop((now) => {
  fly?.(now);
  tickClock(now);
  stepWeather(now);
  const dt = Math.min(0.1, (now - lastT) / 1000);
  lastT = now;
  adapt(dt);
  nav.update(dt);
  if (nav.mode === 'orbit') { controls.update(); nav.clamp(); keepInside(); }
  const above = camera.position.y - (world ? world.groundAt(camera.position.x, camera.position.z) : 18) + 3;
  post.setHeight(above, tiltShift, camera.position.distanceTo(controls.target));
  const viewDist = camera.position.distanceTo(controls.target);
  daylight.setFogFrom(viewDist);
  const t = (performance.now() - t0) / 1000;
  if (uniforms) { uniforms.uTime.value = t; pkinLight(daylight.day, t, uniforms.uPkinLight.value); }
  setWindows?.(daylight.hour, daylight.day);
  fountains?.update(t, daylight.night);
  precip.update(t, camera.position, daylight.weather, daylight.night);
  streets?.update(camera, daylight.night);
  transit?.update(camera, daylight.night);
  if (city?.complete) document.body.classList.remove('loading');
  if (life) {
    life.group.visible = !city || city.complete;
    if (life.group.visible) life.update(dt, daylight.hour, daylight.night, focus());
  }
  daylight.sky.mesh.position.copy(camera.position);
  streamer?.update(camera);
  daylight.fitShadow(focus(), camera, viewDist, map);
  post.composer.render();
  if (flood && now - riverT > 250) {
    riverT = now;
    if (flood.inView(camera, 2500) || Math.abs(bar.river.value - RIVER.typical) > 20) riverSeen = now;
    bar.showRiver(now - riverSeen < 2000);
  }
  barRect ??= bar.rect;
  labels?.update(camera, world, barRect, hud?.rects ?? []);
});

window.__three = { camera, controls, nav, bar, scene, renderer, flyTo, setHour, setDay, setWeather, map, daylight, post };

// slow frames (the median of 15 over 45 ms): one pixel per CSS pixel
function adapt(dt: number) {
  if (document.body.classList.contains('loading') || renderer.getPixelRatio() <= 1) return;
  frames.push(dt);
  if (frames.length < 15) return;
  const median = frames.sort((a, b) => a - b)[7];
  frames.length = 0;
  if (median > 0.045) { renderer.setPixelRatio(1); onResize(); }
}
