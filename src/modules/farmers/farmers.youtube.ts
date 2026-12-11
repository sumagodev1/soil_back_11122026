import { isTest } from '../../config/env';
import { logger } from '../../utils/logger';

/**
 * YouTube links for a farmer's "My Videos" (Admin Panel §6.1: youtube.com / youtu.be only; title and thumbnail
 * fetched automatically). Accepted forms: watch?v=<id>, youtu.be/<id>, shorts/<id>, embed/<id>, live/<id>.
 */
export const YOUTUBE_URL_MESSAGE = 'Enter a youtube.com or youtu.be video link';

const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const ID = /^[A-Za-z0-9_-]{11}$/;

export interface YouTubeLink {
  videoId: string;
  /** Canonical https://www.youtube.com/watch?v=<id>. */
  url: string;
  thumbnailUrl: string;
}

export const canonicalUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;
export const thumbnailOf = (id: string) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

/** The video id of a youtube.com / youtu.be link, or null. */
export function parseYouTubeUrl(raw: string): YouTubeLink | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  let id: string | null | undefined = null;
  if (host === 'youtu.be') {
    id = /^\/([^/]+)\/?$/.exec(u.pathname)?.[1];
  } else if (HOSTS.has(host)) {
    if (/^\/watch\/?$/.test(u.pathname)) id = u.searchParams.get('v');
    else id = /^\/(?:shorts|embed|live)\/([^/]+)\/?$/.exec(u.pathname)?.[1];
  }
  if (!id || !ID.test(id)) return null;
  return { videoId: id, url: canonicalUrl(id), thumbnailUrl: thumbnailOf(id) };
}

/**
 * The video title from YouTube oEmbed (3 s timeout). null when it cannot be fetched (private or removed
 * video, no network). Skipped in tests so they never call the internet.
 */
export async function fetchYouTubeTitle(canonical: string): Promise<string | null> {
  if (isTest) return null;
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonical)}&format=json`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { title?: unknown };
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    return title ? title.slice(0, 200) : null;
  } catch (err) {
    logger.debug({ err }, 'YouTube oEmbed title lookup failed');
    return null;
  }
}
