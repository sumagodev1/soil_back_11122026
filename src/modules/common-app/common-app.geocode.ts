import { env, isTest } from '../../config/env';
import { prisma } from '../../database/prisma';
import { AppError } from '../../shared/errors/AppError';
import { logger } from '../../utils/logger';
import { haversineM } from '../field-work/field.shared';
import { locationsRepository } from '../locations/locations.repository';

/**
 * Reverse geocoding (Common C13). The simulated driver (default, and always in tests) finds the nearest active village
 * with coordinates in the location master; GEOCODE_PROVIDER=google with GEOCODE_API_KEY uses the Google Geocoding API.
 */
export interface GeocodeResult {
  address: string | null;
  village: string | null;
  taluka: string | null;
  district: string | null;
  state: string | null;
  pincode: string | null;
  villageId: string | null;
  talukaId: string | null;
  districtId: string | null;
  stateId: string | null;
  source: 'SIMULATED' | 'GOOGLE';
}

export interface GeocodeDriver {
  reverse(lat: number, lng: number, lang?: string): Promise<GeocodeResult>;
}

/** The simulated driver accepts a village only within this distance. */
export const GEOCODE_SIM_MAX_M = 25_000;
const BOX_DEG = 0.5;
export const GEOCODE_UNAVAILABLE = 'Location service is not available right now. Please try again.';

const empty = (source: GeocodeResult['source']): GeocodeResult => ({
  address: null,
  village: null,
  taluka: null,
  district: null,
  state: null,
  pincode: null,
  villageId: null,
  talukaId: null,
  districtId: null,
  stateId: null,
  source,
});
const addressOf = (r: GeocodeResult) => [r.village, r.taluka, r.district, r.state].filter(Boolean).join(', ') || null;

export const simulatedGeocoder: GeocodeDriver = {
  async reverse(lat, lng) {
    const rows = await prisma.location.findMany({
      where: {
        level: 'VILLAGE',
        isActive: true,
        deletedAt: null,
        latitude: { gte: lat - BOX_DEG, lte: lat + BOX_DEG },
        longitude: { gte: lng - BOX_DEG, lte: lng + BOX_DEG },
      },
      select: { id: true, name: true, latitude: true, longitude: true },
      take: 20_000,
    });
    let best: { id: string; name: string; d: number } | null = null;
    for (const v of rows) {
      const d = haversineM({ latitude: lat, longitude: lng }, { latitude: Number(v.latitude), longitude: Number(v.longitude) });
      if (!best || d < best.d || (d === best.d && v.id < best.id)) best = { id: v.id, name: v.name, d };
    }
    if (!best || best.d > GEOCODE_SIM_MAX_M) return empty('SIMULATED');
    const path = await locationsRepository.ancestors(best.id);
    const at = (level: string) => path.find((p) => p.level === level) ?? null;
    const r: GeocodeResult = {
      ...empty('SIMULATED'),
      village: best.name,
      villageId: best.id,
      taluka: at('TALUKA')?.name ?? null,
      talukaId: at('TALUKA')?.id ?? null,
      district: at('DISTRICT')?.name ?? null,
      districtId: at('DISTRICT')?.id ?? null,
      state: at('STATE')?.name ?? null,
      stateId: at('STATE')?.id ?? null,
    };
    return { ...r, address: addressOf(r) };
  },
};

type GoogleComponent = { long_name: string; types: string[] };
type GoogleAnswer = { status: string; results?: { formatted_address?: string; address_components?: GoogleComponent[] }[] };

/** Google Geocoding API (`latlng=`). The key is never logged. Answers are cached for 24 h (lat/lng rounded to 4 decimals). */
export class GoogleGeocoder implements GeocodeDriver {
  private readonly cache = new Map<string, { at: number; value: GeocodeResult }>();
  private static readonly TTL_MS = 24 * 3600_000;
  private static readonly MAX = 5_000;

  constructor(
    private readonly apiKey: string,
    private readonly timeoutMs: number,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async reverse(lat: number, lng: number, lang = 'en'): Promise<GeocodeResult> {
    const key = `${lat.toFixed(4)},${lng.toFixed(4)},${lang}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < GoogleGeocoder.TTL_MS) return hit.value;
    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('latlng', `${lat},${lng}`);
    url.searchParams.set('language', lang);
    url.searchParams.set('key', this.apiKey);
    let body: GoogleAnswer;
    try {
      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(this.timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = (await res.json()) as GoogleAnswer;
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Reverse geocoding failed');
      throw new AppError(503, 'THIRD_PARTY_ERROR', GEOCODE_UNAVAILABLE);
    }
    let value: GeocodeResult;
    if (body.status === 'ZERO_RESULTS') value = empty('GOOGLE');
    else if (body.status !== 'OK') {
      logger.warn({ status: body.status }, 'Reverse geocoding refused');
      throw new AppError(503, 'THIRD_PARTY_ERROR', GEOCODE_UNAVAILABLE);
    } else value = GoogleGeocoder.map(body.results?.[0]);
    if (this.cache.size >= GoogleGeocoder.MAX) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  static map(result: { formatted_address?: string; address_components?: GoogleComponent[] } | undefined): GeocodeResult {
    const parts = result?.address_components ?? [];
    const of = (...types: string[]) => types.map((t) => parts.find((c) => c.types.includes(t))?.long_name).find(Boolean) ?? null;
    return {
      ...empty('GOOGLE'),
      address: result?.formatted_address || null,
      village: of('locality', 'sublocality', 'sublocality_level_1'),
      taluka: of('administrative_area_level_3'),
      district: of('administrative_area_level_2'),
      state: of('administrative_area_level_1'),
      pincode: of('postal_code'),
    };
  }
}

let override: GeocodeDriver | null = null;
let google: GoogleGeocoder | null = null;
let warned = false;

/** Tests may replace the driver (null restores the default). */
export const setGeocoderForTests = (d: GeocodeDriver | null) => (override = d);

/** The driver in use: a test override, Google when configured (never in tests), the simulated one otherwise. */
export function geocoder(): GeocodeDriver {
  if (override) return override;
  if (isTest || env.GEOCODE_PROVIDER !== 'google') return simulatedGeocoder;
  if (!env.GEOCODE_API_KEY) {
    if (!warned) logger.warn('GEOCODE_PROVIDER=google without GEOCODE_API_KEY: using the simulated geocoder');
    warned = true;
    return simulatedGeocoder;
  }
  google ??= new GoogleGeocoder(env.GEOCODE_API_KEY, env.GEOCODE_TIMEOUT_MS);
  return google;
}
