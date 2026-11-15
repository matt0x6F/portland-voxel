// Portland's transit paint, shared by the timetabled vehicles (transit.ts) and the district street sim (sim/).
// TriMet's 2019 scheme, now on its buses, the Type 6 MAX trains and the rewrapped Type 2/3s: an all-over "classic blue"
// with bold orange stripes toward the rear of each side (the orange a nod to the first, orange, bus fleet). FX buses
// are green with a few blue stripes. Each Portland Streetcar is painted in two of teal, blue, red and orange, one
// wrapping each cab end (Portland's four quadrants), with a sky-blue molding for the Willamette.
// The hex values are matched by eye to photos, not taken from a published spec.

export const TRIMET_BLUE = 0x1d4f91;
export const TRIMET_BLUE_DARK = 0x16365f; // the skirt, in shade under the body
export const TRIMET_ORANGE = 0xf08a24;
export const FX_GREEN = 0x5fae3a;
export const FX_GREEN_DARK = 0x3f7a27;
export const STREETCAR = [0x14857f, 0x2b5fa8, 0xc23a2e, 0xe2762a]; // teal, blue, red, orange
export const STREETCAR_MOLDING = 0x8ccbe8;
export const STREETCAR_SKIRT = 0x3a3e42;

/** a streetcar's two cab colours, from any integer (the same integer, the same car) */
export function streetcarPair(n: number): [number, number] {
  const k = ((Math.floor(n) % 12) + 12) % 12, a = Math.floor(k / 3), b = (a + 1 + (k % 3)) % 4; // 12 ordered pairs
  return [STREETCAR[a], STREETCAR[b]];
}
