type Artwork = { artworkUrl: string; previewUrl?: string };
const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
function safeUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; } catch { return false; }
}

/** Share in-flight work and remember misses so rendering cannot flood the catalog. */
export function createArtworkLookup(fetcher: typeof fetch = fetch, now = Date.now) {
  const cache = new Map<string, { expires: number; result: Promise<Artwork | null> }>();
  return function lookup(title: string, artist: string): Promise<Artwork | null> {
    const key = JSON.stringify([normalize(title), normalize(artist)]);
    const previous = cache.get(key);
    if (previous && previous.expires > now()) return previous.result;
    const entry = { expires: Infinity, result: Promise.resolve<Artwork | null>(null) };
    entry.result = (async () => {
      try {
        const response = await fetcher(`https://itunes.apple.com/search?term=${encodeURIComponent(`${title} ${artist}`.trim())}&entity=song&limit=1`, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error('catalog unavailable');
        const data = await response.json() as { results?: { trackName?: string; artistName?: string; artworkUrl100?: string; previewUrl?: string }[] };
        const match = Array.isArray(data.results) ? data.results.find(item => item && typeof item.trackName === 'string' && typeof item.artistName === 'string' && normalize(item.trackName) === normalize(title) && normalize(item.artistName) === normalize(artist) && safeUrl(item.artworkUrl100)) : undefined;
        entry.expires = now() + (match ? 24 * 60 * 60_000 : 10 * 60_000);
        return match ? { artworkUrl: match.artworkUrl100!.replace('100x100bb', '200x200bb'), ...(safeUrl(match.previewUrl) ? { previewUrl: match.previewUrl } : {}) } : null;
      } catch { entry.expires = now() + 60_000; return null; }
    })();
    cache.set(key, entry);
    // Keep pending requests shared even when a large library fills the cache.
    if (cache.size > 200) for (const [oldKey, old] of cache) { if (old.expires !== Infinity) { cache.delete(oldKey); break; } }
    return entry.result;
  };
}
export const lookupArtwork = createArtworkLookup();
