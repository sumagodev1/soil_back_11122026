import { Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../database/prisma';
import { AppError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { logger } from '../../utils/logger';
import { addDays, today } from '../schedules/schedules.shared';
import { getSetting } from '../settings/settings.service';
import type { OwnFarmer } from './farmer-app.service';
import type { AppLang } from './education.validator';

/**
 * Farmer App weather (F4.2, dashboard block F4.1). Location chain: current location (lat + lng) → a farm of the caller
 * (farmId) → the registration farm pin → the registered village's coordinates; district coordinates are never used.
 * Data comes from a WeatherDriver (OpenWeather One Call 3.0 when configured, otherwise a deterministic SIMULATED driver)
 * through a server cache per ≈1 km grid (sct_weather_cache). Payloads are language-neutral; labels are added per request.
 */
export const CONDITION_CODES = [
  'CLEAR',
  'PARTLY_CLOUDY',
  'CLOUDY',
  'FOG',
  'HAZE',
  'DRIZZLE',
  'RAIN',
  'HEAVY_RAIN',
  'THUNDERSTORM',
  'SNOW',
  'WINDY',
] as const;
export type ConditionCode = (typeof CONDITION_CODES)[number];
export const WIND_DIRECTIONS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
export type WindDirection = (typeof WIND_DIRECTIONS)[number];
export type CoordinatesSource = 'CURRENT_LOCATION' | 'FARM' | 'REGISTERED_VILLAGE';

/** Condition labels (en / mr / hi); English fallback. */
const CONDITION_LABELS: Record<ConditionCode, { en: string; mr: string; hi: string }> = {
  CLEAR: { en: 'Clear', mr: 'निरभ्र', hi: 'साफ़' },
  PARTLY_CLOUDY: { en: 'Partly cloudy', mr: 'अंशतः ढगाळ', hi: 'आंशिक बादल' },
  CLOUDY: { en: 'Cloudy', mr: 'ढगाळ', hi: 'बादल' },
  FOG: { en: 'Fog', mr: 'धुके', hi: 'कोहरा' },
  HAZE: { en: 'Haze', mr: 'धूसर हवा', hi: 'धुंध' },
  DRIZZLE: { en: 'Drizzle', mr: 'रिमझिम पाऊस', hi: 'बूंदाबांदी' },
  RAIN: { en: 'Rain', mr: 'पाऊस', hi: 'बारिश' },
  HEAVY_RAIN: { en: 'Heavy rain', mr: 'मुसळधार पाऊस', hi: 'भारी बारिश' },
  THUNDERSTORM: { en: 'Thunderstorm', mr: 'वादळी पाऊस', hi: 'आंधी-तूफ़ान' },
  SNOW: { en: 'Snow', mr: 'हिमवर्षाव', hi: 'बर्फबारी' },
  WINDY: { en: 'Windy', mr: 'जोरदार वारे', hi: 'तेज़ हवा' },
};
export const conditionLabel = (code: ConditionCode, lang: AppLang) => CONDITION_LABELS[code]?.[lang] || CONDITION_LABELS[code]?.en || code;

export interface WeatherData {
  placeName: string | null;
  current: {
    tempC: number;
    feelsLikeC: number;
    conditionCode: ConditionCode;
    humidityPct: number;
    windKmh: number;
    windDirection: WindDirection;
    rainfallMm: number;
    rainChancePct: number;
  };
  hourly: { time: string; tempC: number; conditionCode: ConditionCode; rainChancePct: number }[];
  daily: { date: string; minC: number; maxC: number; conditionCode: ConditionCode; rainChancePct: number }[];
  alerts: { event: string; severity: string | null; startAt: string; endAt: string; description: string }[];
}
export interface WeatherDriver {
  readonly name: 'SIMULATED' | 'OPENWEATHER';
  fetch(lat: number, lng: number, now: Date): Promise<WeatherData>;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const clampPct = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
const direction = (deg: number) => WIND_DIRECTIONS[Math.round((((deg % 360) + 360) % 360) / 45) % 8]!;
const IST_MS = 330 * 60_000;

// ── Simulated driver ────────────────────────────────────────────────────────
function fnv1a(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Mean daily max / min °C and rain chance % per month (Deccan plateau; monsoon June–September). */
const CLIMATE: [number, number, number][] = [
  [30, 13, 4],
  [32, 14, 4],
  [35, 18, 8],
  [37, 21, 12],
  [37, 23, 20],
  [32, 23, 65],
  [29, 22, 80],
  [28, 22, 75],
  [30, 21, 60],
  [31, 19, 30],
  [30, 16, 12],
  [29, 13, 6],
];
function conditionFor(rain: number, rnd: number, windKmh: number, winterMorning: boolean): ConditionCode {
  if (rain >= 80) return rnd < 0.35 ? 'THUNDERSTORM' : 'HEAVY_RAIN';
  if (rain >= 60) return rnd < 0.2 ? 'THUNDERSTORM' : 'RAIN';
  if (rain >= 45) return rnd < 0.5 ? 'DRIZZLE' : 'RAIN';
  if (rain >= 28) return 'CLOUDY';
  if (windKmh >= 30) return 'WINDY';
  if (winterMorning && rnd < 0.3) return rnd < 0.12 ? 'FOG' : 'HAZE';
  return rain >= 12 || rnd < 0.25 ? 'PARTLY_CLOUDY' : 'CLEAR';
}

/**
 * Deterministic simulated weather (NOT real data): seeded by the rounded coordinates and the IST date + hour, a
 * monthly climate table with a small latitude adjustment and a diurnal temperature curve. Same inputs ⇒ same output.
 */
export const simulatedWeather: WeatherDriver = {
  name: 'SIMULATED',
  async fetch(lat, lng, now) {
    const ist = new Date(now.getTime() + IST_MS);
    const dateIst = ist.toISOString().slice(0, 10);
    const hourIst = ist.getUTCHours();
    const rnd = mulberry32(fnv1a(`${lat.toFixed(2)},${lng.toFixed(2)},${dateIst},${hourIst}`));
    const latAdj = -(lat - 18.5) * 0.25;
    const dayClimate = (day: string, dayRnd: () => number) => {
      const [max, min, rain] = CLIMATE[Number(day.slice(5, 7)) - 1]!;
      return {
        max: max + latAdj + (dayRnd() - 0.5) * 3,
        min: min + latAdj + (dayRnd() - 0.5) * 3,
        rain: clampPct(rain + (dayRnd() - 0.5) * 30),
      };
    };
    const today = dayClimate(dateIst, mulberry32(fnv1a(`${lat.toFixed(2)},${lng.toFixed(2)},${dateIst}`)));
    const tempAt = (hour: number, c: { max: number; min: number }) =>
      c.min + (c.max - c.min) * (0.5 + 0.5 * Math.cos(((hour - 15) / 24) * 2 * Math.PI));
    const month = Number(dateIst.slice(5, 7));
    const monsoon = month >= 6 && month <= 9;
    const winter = month === 12 || month <= 2;

    const temp = tempAt(hourIst, today) + (rnd() - 0.5) * 1.6;
    const rainChance = clampPct(today.rain + (rnd() - 0.5) * 10);
    const humidity = clampPct(35 + rainChance * 0.55 + (rnd() - 0.5) * 10);
    const wind = Math.max(0, Math.round(5 + rnd() * 12 + (monsoon ? 8 : 0)));
    const code = conditionFor(rainChance, rnd(), wind, winter && hourIst < 10);
    const raining = ['DRIZZLE', 'RAIN', 'HEAVY_RAIN', 'THUNDERSTORM'].includes(code);
    const windDeg = monsoon ? 225 + rnd() * 60 : rnd() * 360;

    const nextHour = Math.floor(now.getTime() / 3_600_000) * 3_600_000 + 3_600_000;
    const hourly = Array.from({ length: 24 }, (_, i) => {
      const t = new Date(nextHour + i * 3_600_000);
      const h = new Date(t.getTime() + IST_MS);
      const c =
        h.toISOString().slice(0, 10) === dateIst
          ? today
          : dayClimate(
              h.toISOString().slice(0, 10),
              mulberry32(fnv1a(`${lat.toFixed(2)},${lng.toFixed(2)},${h.toISOString().slice(0, 10)}`)),
            );
      const rain = clampPct(c.rain + (rnd() - 0.5) * 12);
      return {
        time: t.toISOString(),
        tempC: r1(tempAt(h.getUTCHours(), c) + (rnd() - 0.5)),
        conditionCode: conditionFor(rain, rnd(), wind, winter && h.getUTCHours() < 10),
        rainChancePct: rain,
      };
    });
    const daily = Array.from({ length: 7 }, (_, i) => {
      const day = addDays(dateIst, i + 1);
      const c = dayClimate(day, mulberry32(fnv1a(`${lat.toFixed(2)},${lng.toFixed(2)},${day}`)));
      return {
        date: day,
        minC: r1(Math.min(c.min, c.max - 4)),
        maxC: r1(c.max),
        conditionCode: conditionFor(c.rain, rnd(), wind, false),
        rainChancePct: c.rain,
      };
    });
    return {
      placeName: null,
      current: {
        tempC: r1(temp),
        feelsLikeC: r1(temp + (humidity > 60 && temp > 26 ? (humidity - 60) * 0.05 : 0)),
        conditionCode: code,
        humidityPct: humidity,
        windKmh: wind,
        windDirection: direction(windDeg),
        rainfallMm: raining ? r1(rnd() * (code === 'HEAVY_RAIN' || code === 'THUNDERSTORM' ? 12 : 3)) : 0,
        rainChancePct: rainChance,
      },
      hourly,
      daily,
      alerts: [],
    };
  },
};

// ── OpenWeather One Call 3.0 (optional) ─────────────────────────────────────
/** OpenWeather condition id → conditionCode. */
export function owCondition(id: number): ConditionCode {
  if (id >= 200 && id < 300) return 'THUNDERSTORM';
  if (id >= 300 && id < 400) return 'DRIZZLE';
  if (id === 511 || (id >= 600 && id < 700)) return 'SNOW';
  if (id === 500 || id === 501) return 'RAIN';
  if (id >= 500 && id < 600) return 'HEAVY_RAIN';
  if (id === 741) return 'FOG';
  if (id === 771 || id === 781) return 'WINDY';
  if (id >= 700 && id < 800) return 'HAZE';
  if (id === 800) return 'CLEAR';
  if (id === 801 || id === 802) return 'PARTLY_CLOUDY';
  if (id === 803 || id === 804) return 'CLOUDY';
  return 'CLOUDY';
}
type OwWeather = { id: number }[];
interface OwResponse {
  current: {
    temp: number;
    feels_like: number;
    humidity: number;
    wind_speed: number;
    wind_deg: number;
    weather: OwWeather;
    rain?: { '1h'?: number };
  };
  hourly?: { dt: number; temp: number; pop?: number; weather: OwWeather }[];
  daily?: { dt: number; temp: { min: number; max: number }; pop?: number; weather: OwWeather }[];
  alerts?: { event: string; start: number; end: number; description: string; tags?: string[] }[];
}

export const openWeather: WeatherDriver = {
  name: 'OPENWEATHER',
  async fetch(lat, lng, now) {
    const url = new URL('/data/3.0/onecall', env.WEATHER_API_URL);
    url.search = new URLSearchParams({
      lat: String(lat),
      lon: String(lng),
      units: 'metric',
      exclude: 'minutely',
      appid: env.WEATHER_API_KEY,
    }).toString();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), env.WEATHER_TIMEOUT_MS);
    let body: OwResponse;
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      // Never log the URL (it carries the API key).
      if (!res.ok) throw new Error(`OpenWeather answered ${res.status}`);
      body = (await res.json()) as OwResponse;
    } finally {
      clearTimeout(timer);
    }
    const c = body.current;
    const code = (w: OwWeather | undefined) => owCondition(w?.[0]?.id ?? 804);
    const pop = (p: number | undefined) => clampPct((p ?? 0) * 100);
    const istDay = (dt: number) => new Date(dt * 1000 + IST_MS).toISOString().slice(0, 10);
    const tomorrow = addDays(today(now), 1);
    const nextHour = Math.floor(now.getTime() / 3_600_000) * 3_600_000 + 3_600_000;
    const first = body.hourly?.[0];
    return {
      placeName: null,
      current: {
        tempC: r1(c.temp),
        feelsLikeC: r1(c.feels_like),
        conditionCode: code(c.weather),
        humidityPct: clampPct(c.humidity),
        windKmh: Math.round(c.wind_speed * 3.6),
        windDirection: direction(c.wind_deg ?? 0),
        rainfallMm: r1(c.rain?.['1h'] ?? 0),
        rainChancePct: pop(first?.pop),
      },
      hourly: (body.hourly ?? [])
        .filter((h) => h.dt * 1000 >= nextHour)
        .slice(0, 24)
        .map((h) => ({
          time: new Date(h.dt * 1000).toISOString(),
          tempC: r1(h.temp),
          conditionCode: code(h.weather),
          rainChancePct: pop(h.pop),
        })),
      daily: (body.daily ?? [])
        .filter((d) => istDay(d.dt) >= tomorrow)
        .slice(0, 7)
        .map((d) => ({
          date: istDay(d.dt),
          minC: r1(d.temp.min),
          maxC: r1(d.temp.max),
          conditionCode: code(d.weather),
          rainChancePct: pop(d.pop),
        })),
      alerts: (body.alerts ?? []).map((a) => ({
        event: a.event,
        severity: a.tags?.[0] ?? null,
        startAt: new Date(a.start * 1000).toISOString(),
        endAt: new Date(a.end * 1000).toISOString(),
        description: a.description,
      })),
    };
  },
};

/** OPENWEATHER when WEATHER_PROVIDER=openweather and a key is set; otherwise SIMULATED. */
export function weatherDriver(): WeatherDriver {
  return env.WEATHER_PROVIDER === 'openweather' && env.WEATHER_API_KEY ? openWeather : simulatedWeather;
}

// ── Service ─────────────────────────────────────────────────────────────────
export const NO_WEATHER_LOCATION = 'Weather is not available for your location. Allow location access or add your farm location.';
export const WEATHER_DOWN = 'Unable to load weather right now. Please try again.';
const STALE_MAX_MS = 3 * 3_600_000;

interface Spot {
  lat: number;
  lng: number;
  source: CoordinatesSource;
  label: string | null;
}
const num = (d: Prisma.Decimal | null | undefined) => (d === null || d === undefined ? null : Number(d));

/** The location chain (district coordinates are never used). */
async function locate(me: OwnFarmer, q: { lat?: number; lng?: number; farmId?: string }): Promise<Spot> {
  if (q.lat !== undefined && q.lng !== undefined) return { lat: q.lat, lng: q.lng, source: 'CURRENT_LOCATION', label: null };
  if (q.farmId) {
    const farm = await prisma.farm.findFirst({
      where: { id: q.farmId, farmerId: me.id, deletedAt: null },
      select: { name: true, latitude: true, longitude: true, village: { select: { name: true } } },
    });
    if (!farm) throw new NotFoundError('Farm');
    const lat = num(farm.latitude);
    const lng = num(farm.longitude);
    if (lat !== null && lng !== null) return { lat, lng, source: 'FARM', label: farm.village?.name ?? farm.name };
  }
  const f = await prisma.farmerProfile.findUniqueOrThrow({
    where: { id: me.id },
    select: { farmLatitude: true, farmLongitude: true, village: { select: { name: true, latitude: true, longitude: true } } },
  });
  const pinLat = num(f.farmLatitude);
  const pinLng = num(f.farmLongitude);
  if (pinLat !== null && pinLng !== null) return { lat: pinLat, lng: pinLng, source: 'FARM', label: f.village.name };
  const vLat = num(f.village.latitude);
  const vLng = num(f.village.longitude);
  if (vLat !== null && vLng !== null) return { lat: vLat, lng: vLng, source: 'REGISTERED_VILLAGE', label: f.village.name };
  throw new ValidationError([{ field: 'location', message: NO_WEATHER_LOCATION }], NO_WEATHER_LOCATION);
}

export const cacheKeyOf = (provider: string, lat: number, lng: number) => `${provider}:${lat.toFixed(2)},${lng.toFixed(2)}`;

/** Cached data for a point: fresh cache → provider (upsert) → stale cache ≤ 3 h → 503 THIRD_PARTY_ERROR. */
async function dataFor(lat: number, lng: number, refresh: boolean, now: Date, driver: WeatherDriver) {
  const cacheKey = cacheKeyOf(driver.name, lat, lng);
  const [cached, cacheMinutes, refreshMinutes] = await Promise.all([
    prisma.weatherCache.findUnique({ where: { cacheKey } }),
    getSetting<number>('weather.cacheMinutes'),
    getSetting<number>('weather.refreshThresholdMinutes'),
  ]);
  const age = cached ? now.getTime() - cached.fetchedAt.getTime() : Infinity;
  const fresh = age < cacheMinutes * 60_000 && !(refresh && age >= refreshMinutes * 60_000);
  if (cached && fresh) return { data: cached.payload as unknown as WeatherData, fetchedAt: cached.fetchedAt };
  let data: WeatherData;
  try {
    data = await driver.fetch(lat, lng, now);
  } catch (err) {
    logger.error({ provider: driver.name, err: (err as Error)?.message }, 'Weather provider failed');
    if (cached && age <= STALE_MAX_MS) return { data: cached.payload as unknown as WeatherData, fetchedAt: cached.fetchedAt };
    throw new AppError(503, 'THIRD_PARTY_ERROR', WEATHER_DOWN);
  }
  const row = {
    provider: driver.name,
    latitude: new Prisma.Decimal(lat.toFixed(6)),
    longitude: new Prisma.Decimal(lng.toFixed(6)),
    payload: data as unknown as Prisma.InputJsonValue,
    fetchedAt: now,
  };
  try {
    await prisma.weatherCache.upsert({ where: { cacheKey }, create: { cacheKey, ...row }, update: row });
  } catch (err) {
    // A concurrent request stored the same point first: its data is as good as ours.
    logger.warn({ err: (err as Error)?.message }, 'Weather cache write skipped');
  }
  return { data, fetchedAt: now };
}

export const weatherService = {
  /** F4.2 (and the dashboard block): weather for the caller's chosen / default location. */
  async forFarmer(me: OwnFarmer, q: { lat?: number; lng?: number; farmId?: string; refresh?: boolean }, lang: AppLang, now = new Date()) {
    const spot = await locate(me, q);
    const driver = weatherDriver();
    const { data, fetchedAt } = await dataFor(spot.lat, spot.lng, !!q.refresh, now, driver);
    const alertsOn = await getSetting<boolean>('weather.alertsEnabled');
    return {
      locationLabel: spot.source === 'CURRENT_LOCATION' ? (data.placeName ?? 'Current location') : (spot.label ?? data.placeName ?? ''),
      coordinatesSource: spot.source,
      latitude: spot.lat,
      longitude: spot.lng,
      updatedAt: fetchedAt,
      provider: driver.name,
      current: { ...data.current, condition: conditionLabel(data.current.conditionCode, lang) },
      hourly: data.hourly,
      daily: data.daily,
      alerts: alertsOn ? data.alerts : [],
    };
  },

  /** Removes cache rows older than 24 h (daily job). */
  async cleanup(now = new Date()) {
    const r = await prisma.weatherCache.deleteMany({ where: { fetchedAt: { lt: new Date(now.getTime() - 24 * 3_600_000) } } });
    return { removed: r.count };
  },
};
