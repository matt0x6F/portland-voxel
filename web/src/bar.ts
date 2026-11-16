import { PlaceSearch } from './search';
import { dateOf } from './sun';
import { $, el } from './util';

const hhmm = (h: number) => { const m = Math.round(h * 60); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
const dayMonth = (d: number) => dateOf(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

interface SliderSpec {
  min: number;
  max: number;
  step: number;
  marks: Record<string, number>;
  near: number;
  show: (v: number) => string;
  onInput: (v: number) => void;
  onChange?: (v: number) => void;
}

class Slider {
  readonly input: HTMLInputElement;
  private readonly val: HTMLElement;

  constructor(host: HTMLElement, private readonly spec: SliderSpec) {
    const { min, max, step } = spec;
    const row = el('label', 'row', `<span class="val"></span><span class="track"><input type="range" min="${min}" max="${max}" step="${step}"></span>`, host);
    this.input = $<HTMLInputElement>('input', row);
    this.val = $('.val', row);
    this.input.addEventListener('input', () => {
      const v = +this.input.value;
      this.show(v);
      spec.onInput(v);
    });
    this.input.addEventListener('change', () => spec.onChange?.(+this.input.value));
    this.input.addEventListener('keydown', (e) => { if (/^(Arrow|Page|Home|End)/.test(e.key)) e.stopPropagation(); }); // the walk keys still walk
  }

  set(v: number) {
    this.input.value = String(v);
    this.show(v);
  }

  private show(v: number) {
    const { marks, near } = this.spec;
    const mark = Object.keys(marks).filter((k) => Math.abs(marks[k] - v) <= near).sort((a, b) => Math.abs(marks[a] - v) - Math.abs(marks[b] - v))[0];
    this.val.innerHTML = `${this.spec.show(v)}${mark ? ` <span class="mark">${mark}</span>` : ''}`;
  }

  setMarks(marks: Record<string, number>) { this.spec.marks = marks; }
  get value() { return +this.input.value; }
}

const choices = (cls: string, label: string, names: string[], host: HTMLElement) =>
  el('div', `row ${cls}`, `<span class="val">${label}</span><span class="choices">${names.map((n) => `<button data-v="${n}">${n}</button>`).join('')}</span>`, host);

const a = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
const OSM = a('https://www.openstreetmap.org/copyright', '© OpenStreetMap');
// always on show: the sources by name, OpenStreetMap's notice included (ODbL wants it visible on the map)
const FOOT = `<span class="src">${OSM} · DOGAMI · TriMet · NWS</span><button class="more" aria-expanded="false" aria-controls="about">About</button>`;
// one click away: what each source gave, and the project this grew from
const ABOUT = `<p>Buildings, trees and ground from ${a('https://coast.noaa.gov/digitalcoast/', 'DOGAMI / OLC lidar')} (2014),
  roof and leaf colours from Oregon's 2022 orthophoto, streets, names and facades from ${OSM} contributors.
  Trains and buses from ${a('https://developer.trimet.org/', "TriMet's schedules and live data")},
  weather from the ${a('https://www.weather.gov/', 'NWS')} and ${a('https://open-meteo.com/', 'Open-Meteo')}.</p>
  <p class="origin">Adapted from ${a('https://github.com/stared/warsaw-vibe-voxel', 'Warsaw in voxels')} by ${a('https://p.migdal.pl/', 'Piotr Migdał')}, with Opus 5.5.</p>`;

export class Bar {
  readonly el = el('div', '');
  readonly search: PlaceSearch;
  private readonly time: Slider;
  private readonly date: Slider;
  private readonly sky: HTMLElement;

  constructor({ days, weathers, onDay, onDayEnd, onHour, onWeather }: {
    days: Record<string, number>;
    weathers: string[];
    onDay: (d: number) => void;
    onDayEnd: (d: number) => void;
    onHour: (h: number) => void;
    onWeather: (w: string) => void;
  }) {
    this.el.id = 'bar';
    el('h1', '', 'Portland in voxels', this.el);
    this.search = new PlaceSearch(this.el, 'Search Portland…');
    this.date = new Slider(this.el, { min: 1, max: 365, step: 1, marks: days, near: 3, show: dayMonth, onInput: onDay, onChange: onDayEnd });
    // the whole day: the clock follows Portland's live time (main.ts), small hours included
    this.time = new Slider(this.el, { min: 0, max: 24 - 1 / 60, step: 1 / 60, marks: {}, near: 1 / 3, show: hhmm, onInput: onHour });
    this.sky = choices('sky', 'Weather', weathers, this.el);
    this.sky.addEventListener('click', (e) => { const b = (e.target as HTMLElement).closest('button'); if (b) onWeather(b.dataset.v!); });
    const more = $<HTMLButtonElement>('.more', el('div', 'foot', FOOT, this.el));
    const about = el('div', 'about', ABOUT, this.el);
    about.id = 'about';
    about.hidden = true;
    more.addEventListener('click', () => { about.hidden = !about.hidden; more.setAttribute('aria-expanded', String(!about.hidden)); });
  }

  setDay(d: number, times: Record<string, number>) { this.date.set(d); this.time.setMarks(times); }
  setDays(days: Record<string, number>) { this.date.setMarks(days); this.date.set(this.date.value); }
  setHour(h: number) { if (document.activeElement !== this.time.input) this.time.set(h); }
  setHourMarks(times: Record<string, number>) { this.time.setMarks(times); }
  setWeather(w: string, mark: string) {
    this.sky.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === w));
    $('.val', this.sky).innerHTML = `Weather${mark ? ` <span class="mark">${mark}</span>` : ''}`;
  }
  offer(w: string, possible: boolean) { $<HTMLButtonElement>(`button[data-v="${w}"]`, this.sky).disabled = !possible; }
  get rect() { return this.el.getBoundingClientRect(); }
}
