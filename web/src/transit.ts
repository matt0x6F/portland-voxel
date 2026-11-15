import * as THREE from 'three';
import type { LiveVehicles } from './live';
import { FX_GREEN, FX_GREEN_DARK, STREETCAR_MOLDING, STREETCAR_SKIRT, streetcarPair, TRIMET_BLUE, TRIMET_BLUE_DARK, TRIMET_ORANGE } from './livery';
import { dataUrl, fetchJson, hash } from './util';

// TriMet on its timetable (scripts/transit.py): every MAX train, streetcar, bus and aerial tram cabin where the
// published schedule puts it, at Portland's time. A block (one vehicle's day, its trips back to back) is one vehicle:
// between two trips it waits at the terminus, or leaves the map if its next trip starts somewhere else. Between stops a
// vehicle pulls away, cruises and brakes in the time the schedule gives it, after a stop's dwell (stations always,
// about two bus stops in three) taken out of that time, so it keeps to the timetable. Positions are a function of the
// clock alone: dragging the time slider moves every vehicle to that minute, and from there it runs on in real time.
// Each date plays its own service (a holiday its reduced timetable); past the feed's end, a sample day of its kind.
// Up close, over the map's fine detail, each vehicle is drawn whole in its real paint (src/livery.ts); farther off, as
// a marker in its line's colour a few pixels across, so the citywide view shows the whole network moving.
// On the live clock, TriMet's vehicle feed (worker/index.ts, via src/live.ts) says how late each block's vehicle runs:
// the block plays its timetable that much behind (or ahead), so a late bus is where the timetable put it minutes ago.
// A new delay is eased in (the vehicle runs a little slower or faster for a while) rather than jumped to; blocks the
// feed doesn't mention keep to the timetable.

type Kind = 'max' | 'streetcar' | 'bus' | 'bus60' | 'wes' | 'aerial';
type Net = { routes: [string, string, Kind, string, number?][]; shapes: number[][] }; // [.., TriMet route_id] (newer builds)
type DayData = { dates: string[]; trips: number[][] };
type DayType = 'weekday' | 'saturday' | 'sunday';
type Index = { dates: Record<string, string>; fallback: Record<DayType, string>; end: string };

interface Shape { x: Float32Array; y: Float32Array; z: Float32Array; s: Float32Array }
interface Trip { route: number; shape: number; arr: Float64Array; dep: Float64Array; s: Float64Array; start: number; end: number; id: number }
interface Block { id: number; trips: Trip[]; start: number; end: number; cur: number; kind: Kind; off: number } // off: s behind (-) the timetable, NaN: none yet

// body: a colour, or -1 for a streetcar (each half one of its pair of cab colours); stripe: a colour, or -1 for the
// line's; rear: the stripe drawn as three slanted bands toward the back of each side (TriMet's 2019 scheme), else one
// band along the side under the roof. A streetcar is two halves, so each cab end gets its own colour. sign: a panel in
// the line's colour on each end of the train, where its destination sign is (MAX lines all wear the same paint).
interface Spec { cars: number; len: number; gap: number; w: number; h: number; body: number; band: number; stripe: number; rear: boolean; sign?: boolean; off: number; dwell: number }
const SPEC: Record<Kind, Spec> = {
  max: { cars: 2, len: 28, gap: 1.2, w: 2.65, h: 3.6, body: TRIMET_BLUE, band: TRIMET_BLUE_DARK, stripe: TRIMET_ORANGE, rear: true, sign: true, off: 0, dwell: 20 },
  streetcar: { cars: 2, len: 10, gap: 0, w: 2.46, h: 3.4, body: -1, band: STREETCAR_SKIRT, stripe: STREETCAR_MOLDING, rear: false, off: 0, dwell: 18 },
  bus: { cars: 1, len: 12.2, gap: 0, w: 2.6, h: 3.1, body: TRIMET_BLUE, band: TRIMET_BLUE_DARK, stripe: TRIMET_ORANGE, rear: true, off: 1.8, dwell: 10 },
  bus60: { cars: 2, len: 8.9, gap: 0.6, w: 2.6, h: 3.1, body: FX_GREEN, band: FX_GREEN_DARK, stripe: TRIMET_BLUE, rear: true, off: 1.8, dwell: 14 },
  wes: { cars: 1, len: 26, gap: 0, w: 3.0, h: 4.2, body: 0xe4e4e2, band: 0x6e6e6e, stripe: -1, rear: false, off: 0, dwell: 30 },
  aerial: { cars: 1, len: 8.5, gap: 0, w: 4.2, h: 3.4, body: 0xd5dadd, band: 0xc3c8cc, stripe: 0xb4babe, rear: false, off: 0, dwell: 30 },
};
const STRIPES = [1.5, 2.2, 2.9], STRIPE_W = 0.32, STRIPE_LEAN = -0.3; // rear stripes: centres, m ahead of the back; width; m back per m up
const MAX_SECTIONS = 1500, MAX_MARKERS = 2500, REACH = 5000, LAYOVER = 3600, NEAR = 250;
const EASE = 0.25;  // s per s: how fast a changed delay is taken up (the vehicle runs 25% slower or faster meanwhile)
const JUMP = 600;   // s: a change of delay bigger than this is jumped to, not eased in
const FRESH = 120e3; // ms: a live feed older than this is dropped, and the vehicles go back to the timetable
const MARK_PX = 5; // a far vehicle's marker, pixels across (rail half as big again; a cube seen aslant looks ~1.5x)
const DAYS: DayType[] = ['sunday', 'weekday', 'weekday', 'weekday', 'weekday', 'weekday', 'saturday'];

function decodeShape(flat: number[]): Shape {
  const n = flat.length / 4, x = new Float32Array(n), y = new Float32Array(n), z = new Float32Array(n), s = new Float32Array(n);
  let a = 0, b = 0, c = 0, d = 0;
  for (let i = 0; i < n; i++) {
    a += flat[i * 4]; b += flat[i * 4 + 1]; c += flat[i * 4 + 2]; d += flat[i * 4 + 3];
    x[i] = a / 10; y[i] = b / 10; z[i] = c / 10; s[i] = d / 10;
  }
  return { x, y, z, s };
}

function decodeDay(data: DayData, routes: Net['routes']): Block[] {
  const blocks = new Map<number, Trip[]>();
  data.trips.forEach((r, id) => {
    const n = (r.length - 6) / 3 + 1, arr = new Float64Array(n), dep = new Float64Array(n), s = new Float64Array(n);
    arr[0] = r[3]; s[0] = r[4] / 10; dep[0] = arr[0] + r[5];
    for (let i = 1; i < n; i++) {
      const k = 6 + (i - 1) * 3;
      arr[i] = dep[i - 1] + r[k]; s[i] = s[i - 1] + r[k + 1] / 10; dep[i] = arr[i] + r[k + 2];
    }
    const t: Trip = { route: r[0], shape: r[1], arr, dep, s, start: arr[0], end: dep[n - 1], id };
    if (!blocks.has(r[2])) blocks.set(r[2], []);
    blocks.get(r[2])!.push(t);
  });
  return [...blocks.entries()].map(([id, trips]) => {
    trips.sort((a, b) => a.start - b.start);
    return { id, trips, start: trips[0].start, end: trips[trips.length - 1].end, cur: 0, kind: routes[trips[0].route][2], off: NaN };
  });
}

// distance travelled after `tau` of a run of `T` seconds over `D` metres: pull away, cruise, brake
function run(tau: number, T: number, D: number) {
  if (T <= 0 || tau >= T) return D;
  if (tau <= 0) return 0;
  const a = Math.min(15, T / 2), v = D / (T - a);
  if (tau < a) return 0.5 * v / a * tau * tau;
  if (tau < T - a) return 0.5 * v * a + v * (tau - a);
  const r = T - tau;
  return D - 0.5 * v / a * r * r;
}

interface Pt { x: number; y: number; z: number; dx: number; dy: number; hidden: boolean }
function sample(sh: Shape, s: number, out: Pt): Pt {
  const S = sh.s, n = S.length;
  let lo = 0, hi = n - 1;
  if (s <= S[0]) hi = 1;
  else if (s >= S[n - 1]) lo = n - 2;
  else while (hi - lo > 1) { const m = (lo + hi) >> 1; if (S[m] <= s) lo = m; else hi = m; }
  const L = S[hi] - S[lo] || 1e-6, f = (s - S[lo]) / L; // beyond either end: carried on along the end segment
  const ex = sh.x[hi] - sh.x[lo], ey = sh.y[hi] - sh.y[lo], el = Math.hypot(ex, ey) || 1;
  out.x = sh.x[lo] + ex * f; out.y = sh.y[lo] + ey * f; out.z = sh.z[lo] + (sh.z[hi] - sh.z[lo]) * Math.min(Math.max(f, 0), 1);
  out.dx = ex / el; out.dy = ey / el;
  out.hidden = sh.z[lo] < -900 || sh.z[hi] < -900;
  return out;
}

export class Transit {
  private readonly shapes: Shape[];
  private readonly routes: Net['routes'];
  private readonly colours: THREE.Color[];
  private readonly days = new Map<string, Block[] | 'loading'>();
  private readonly index: Index;
  private readonly markers: THREE.InstancedMesh;
  private readonly parts: THREE.InstancedMesh[] = [];
  private readonly winMat = new THREE.MeshStandardMaterial({ color: 0x26323d, roughness: 0.15, metalness: 0.4, emissive: new THREE.Color(1.0, 0.85, 0.6), emissiveIntensity: 0 });
  private day = 1;
  private secs = 12 * 3600;
  private wall = performance.now(); // the clock runs on real time, not the frame step (capped for animation)
  private liveClock = false;
  private delays = new Map<number, number>(); // TriMet block -> its vehicle's delay, s (negative: late)
  private liveAt = 0;  // ms epoch: the feed's time
  fine: (x: number, z: number) => boolean = () => true;
  shown = 0;
  marked = 0;
  /** built with TriMet's block numbers (scripts/transit.py): an older build's blocks can't be matched to the feed */
  readonly canGoLive: boolean;
  /** vehicles placed by a live delay at the last frame */
  onLive = 0;

  constructor(net: Net, index: Index, scene: THREE.Scene) {
    this.index = index;
    this.routes = net.routes;
    this.canGoLive = net.routes.every((r) => typeof r[4] === 'number');
    this.shapes = net.shapes.map(decodeShape);
    this.colours = net.routes.map((r) => new THREE.Color(r[3]));
    const unit = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
    const std = (o: THREE.MeshStandardMaterialParameters) => new THREE.MeshStandardMaterial({ roughness: 0.4, metalness: 0.15, ...o });
    // body, lower band, stripes (instance colours; up to three a section); windows (lit at night); roof gear
    const mats = [std({ color: 0xffffff }), std({ color: 0xffffff }), std({ color: 0xffffff }), this.winMat, std({ color: 0xcfd2d4, roughness: 0.6 })];
    mats.forEach((m, i) => {
      const cap = i === 2 ? MAX_SECTIONS * (STRIPES.length + 1) : MAX_SECTIONS; // stripes, and a train's end signs
      const mesh = new THREE.InstancedMesh(unit, m, cap);
      if (i < 3) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      mesh.castShadow = i === 0;
      mesh.receiveShadow = i < 3;
      mesh.frustumCulled = false;
      mesh.count = 0;
      scene.add(mesh);
      this.parts.push(mesh);
    });
    this.markers = new THREE.InstancedMesh(unit, new THREE.MeshBasicMaterial({ color: 0xffffff }), MAX_MARKERS);
    this.markers.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_MARKERS * 3), 3);
    this.markers.frustumCulled = false;
    this.markers.count = 0;
    scene.add(this.markers);
  }

  /** the clock: day of the year, hour of the day; between calls it runs on in real time */
  setClock(day: number, hour: number) {
    this.day = day;
    this.secs = hour * 3600;
    this.wall = performance.now();
  }

  /** whether the clock follows Portland's now: live delays apply only then */
  setLiveClock(on: boolean) {
    if (on === this.liveClock) return;
    this.liveClock = on;
    this.forget();
  }

  /** the latest live feed, or null when a poll failed (the last feed is kept until it is FRESH no more) */
  setLive(data: LiveVehicles | null) {
    if (!data) return;
    this.liveAt = data.at;
    this.delays = new Map(data.v.map((v) => [v[0], v[1]]));
  }

  // back to the timetable: the next delay a block gets is taken at once
  private forget() {
    for (const b of this.days.values()) if (b !== 'loading') for (const bl of b) bl.off = NaN;
  }

  private blocksFor(file: string) {
    const b = this.days.get(file);
    if (b === undefined) {
      this.days.set(file, 'loading');
      fetchJson<DayData>(dataUrl(`transit/${file}.json`)).then((d) => this.days.set(file, decodeDay(d, this.routes)))
        .catch((e) => { console.warn('transit', file, e); this.days.delete(file); });
      return null;
    }
    return b === 'loading' ? null : b;
  }

  // the timetable of a day of the year: in the year that puts it nearest today (the clock's days carry no year)
  private fileFor(day: number) {
    const now = new Date(), y = now.getFullYear();
    const date = [y - 1, y, y + 1].map((yy) => new Date(yy, 0, day)).sort((a, b) => Math.abs(+a - +now) - Math.abs(+b - +now))[0];
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    return this.index.dates[key] ?? this.index.fallback[DAYS[date.getDay()]];
  }

  update(camera: THREE.PerspectiveCamera, night: number) {
    const now = performance.now(), dt = Math.min(1, (now - this.wall) / 1000);
    this.secs += (now - this.wall) / 1000;
    this.wall = now;
    const liveOn = this.liveClock && this.canGoLive && Date.now() - this.liveAt < FRESH;
    if (!liveOn && this.delays.size) { this.delays.clear(); this.forget(); }
    let onLive = 0;
    if (this.secs >= 86400) { this.secs -= 86400; this.day++; }
    const m = new THREE.Matrix4(), part = new THREE.Matrix4(), lift = new THREE.Matrix4(), pos = new THREE.Vector3(), q = new THREE.Quaternion(), qp = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0), side = new THREE.Vector3(1, 0, 0), sc = new THREE.Vector3(), c = new THREE.Color();
    const a: Pt = { x: 0, y: 0, z: 0, dx: 0, dy: 0, hidden: false }, b = { ...a }, cam = camera.position;
    let n = 0, nm = 0, ns = 0;
    const shear = new THREE.Matrix4().makeShear(0, 0, 0, STRIPE_LEAN, 0, 0); // z += lean * y: the top of a stripe leans back
    const pxM = MARK_PX * 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) / innerHeight; // metres per pixel at 1 m
    // today's service, and yesterday's running past midnight (its times go on past 24 h)
    for (const [day, t] of [[this.day, this.secs], [this.day - 1, this.secs + 86400]] as const) {
      const blocks = this.blocksFor(this.fileFor(day));
      if (!blocks) continue;
      for (const bl of blocks) {
        const d = liveOn ? this.delays.get(bl.id) : undefined;
        if (d !== undefined) {
          const gap = d - (Number.isNaN(bl.off) ? 0 : bl.off);
          bl.off = Number.isNaN(bl.off) || Math.abs(gap) > JUMP ? d : bl.off + Math.max(-EASE * dt, Math.min(EASE * dt, gap));
        }
        const tb = t + (Number.isNaN(bl.off) ? 0 : bl.off);
        if (tb < bl.start || tb > bl.end) continue;
        const pose = this.where(bl, tb);
        if (!pose) continue;
        if (d !== undefined) onLive++;
        const sh = this.shapes[pose.trip.shape], spec = SPEC[bl.kind];
        sample(sh, pose.s, a);
        if (a.hidden) continue;
        const route = pose.trip.route, col = this.colours[route];
        if (Math.hypot(a.x - cam.x, a.y - cam.z) > REACH || !this.fine(a.x, a.y)) {
          // far off, or over coarse ground: a marker, lifted clear of the coarse blocks
          if (nm >= MAX_MARKERS) continue;
          const d = Math.hypot(a.x - cam.x, a.z - cam.y, a.y - cam.z);
          const size = Math.max(3, d * pxM) * (bl.kind.startsWith('bus') ? 1 : 1.5);
          this.markers.setMatrixAt(nm, m.compose(pos.set(a.x, a.z + 6, a.y), q.identity(), sc.set(size, size, size)));
          this.markers.setColorAt(nm++, col);
          continue;
        }
        for (let k = 0; k < spec.cars && n < MAX_SECTIONS; k++) {
          const front = pose.s - k * (spec.len + spec.gap), back = front - spec.len;
          sample(sh, front, a); sample(sh, back, b);
          if (a.hidden || b.hidden) break;
          const hx = a.x - b.x, hy = a.y - b.y, hl = Math.hypot(hx, hy) || 1;
          // centred between its ends, on the right of the way (grid y points south: right of (dx, dy) is (-dy, dx))
          pos.set((a.x + b.x) / 2 - (hy / hl) * spec.off, (a.z + b.z) / 2, (a.y + b.y) / 2 + (hx / hl) * spec.off);
          q.setFromAxisAngle(up, Math.atan2(hx, hy)).multiply(qp.setFromAxisAngle(side, -Math.atan2(a.z - b.z, hl)));
          m.compose(pos, q, sc.set(1, 1, 1));
          const L = spec.len, W = spec.w, H = spec.h;
          const put = (i: number, y0: number, w: number, h: number, l: number) =>
            this.parts[i].setMatrixAt(n, part.makeScale(w, h, l).premultiply(lift.makeTranslation(0, y0, 0)).premultiply(m));
          put(0, 0.35, W, H - 0.65, L);
          put(1, 0.3, W + 0.04, 0.9, L + 0.02);
          put(3, 0.42 * H, W + 0.08, 0.27 * H, L - 2);
          put(4, H - 0.3, W * 0.6, 0.35, L * 0.5);
          if (spec.stripe < 0) c.copy(col); else c.setHex(spec.stripe);
          if (spec.rear) {
            // three bands up the side from the skirt to the roofline, leaning back, toward the rear of the section
            const h = 0.78 * H - 1.2;
            for (const z of STRIPES) {
              if (ns >= this.parts[2].instanceMatrix.count) break;
              part.makeScale(W + 0.1, h, STRIPE_W).premultiply(shear).premultiply(lift.makeTranslation(0, 1.2, z - L / 2 - STRIPE_LEAN * h / 2)).premultiply(m);
              this.parts[2].setMatrixAt(ns, part);
              this.parts[2].setColorAt(ns++, c);
            }
          } else if (ns < this.parts[2].instanceMatrix.count) {
            this.parts[2].setMatrixAt(ns, part.makeScale(W + 0.06, 0.07 * H + 0.05, L - 0.6).premultiply(lift.makeTranslation(0, 0.72 * H, 0)).premultiply(m));
            this.parts[2].setColorAt(ns++, c);
          }
          if (spec.sign) {
            // the line's colour on the outer end of the first and last car: the destination sign over the cab window
            for (const end of [k === 0 ? 1 : 0, k === spec.cars - 1 ? -1 : 0]) {
              if (!end || ns >= this.parts[2].instanceMatrix.count) continue;
              this.parts[2].setMatrixAt(ns, part.makeScale(W * 0.55, 0.32, 0.1).premultiply(lift.makeTranslation(0, 0.71 * H, end * (L / 2 + 0.03))).premultiply(m));
              this.parts[2].setColorAt(ns++, col);
            }
          }
          if (spec.body < 0) {
            const pair = streetcarPair(bl.id * 7 + 3); // the same car all day: the block's id picks it
            c.setHex(pair[k % 2]);
          } else c.setHex(spec.body);
          this.parts[0].setColorAt(n, c);
          this.parts[1].setColorAt(n, c.setHex(spec.band));
          n++;
        }
      }
    }
    for (const p of this.parts) {
      p.count = p === this.parts[2] ? ns : n;
      p.instanceMatrix.needsUpdate = true;
      if (p.instanceColor) p.instanceColor.needsUpdate = true;
    }
    this.markers.count = nm;
    this.markers.instanceMatrix.needsUpdate = true;
    if (this.markers.instanceColor) this.markers.instanceColor.needsUpdate = true;
    this.winMat.emissiveIntensity = night * 1.4;
    this.shown = n;
    this.marked = nm;
    this.onLive = onLive;
  }

  // where a block's vehicle is at t: on a trip (between stops, or standing at one), at a terminus between two trips
  // that meet there, or nowhere (out of service, or gone to start its next trip elsewhere)
  private where(bl: Block, t: number): { trip: Trip; s: number } | null {
    const T = bl.trips;
    if (bl.cur >= T.length || T[bl.cur].start > t) bl.cur = 0;
    while (bl.cur + 1 < T.length && T[bl.cur + 1].start <= t) bl.cur++;
    const tr = T[bl.cur];
    if (t > tr.end) {
      const nx = T[bl.cur + 1];
      if (!nx || nx.start - tr.end > LAYOVER) return null;
      const a = sample(this.shapes[tr.shape], tr.s[tr.s.length - 1], { x: 0, y: 0, z: 0, dx: 0, dy: 0, hidden: false });
      const b = sample(this.shapes[nx.shape], nx.s[0], { x: 0, y: 0, z: 0, dx: 0, dy: 0, hidden: false });
      return Math.hypot(a.x - b.x, a.y - b.y) < NEAR ? { trip: tr, s: tr.s[tr.s.length - 1] } : null;
    }
    const { arr, dep, s } = tr;
    let lo = 0, hi = arr.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (arr[mid] <= t) lo = mid; else hi = mid; }
    if (t <= dep[lo] || lo === arr.length - 1) return { trip: tr, s: s[lo] };
    const i = lo, span = arr[i + 1] - dep[i], spec = SPEC[bl.kind];
    const stops = bl.kind.startsWith('bus') ? hash(tr.id * 131 + i) < 0.65 : true;
    const dw = stops && i > 0 ? Math.min(spec.dwell, 0.3 * span) : 0;
    return { trip: tr, s: s[i] + run(t - dep[i] - dw, span - dw, s[i + 1] - s[i]) };
  }
}

export async function loadTransit(scene: THREE.Scene) {
  const [net, index] = await Promise.all([fetchJson<Net>(dataUrl('transit/net.json')), fetchJson<Index>(dataUrl('transit/index.json'))]);
  return new Transit(net, index, scene);
}
