const idPattern = /^[A-Za-z0-9_-]{11}$/;
const hosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']);

export function youtubeId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 300) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.has(host)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  let candidate: string | null = null;
  if (host === 'youtu.be') candidate = parts.length === 1 ? parts[0] : null;
  else if (url.pathname === '/watch') candidate = url.searchParams.get('v');
  else if (parts.length === 2 && ['embed', 'shorts', 'live'].includes(parts[0])) candidate = parts[1];
  return candidate && idPattern.test(candidate) ? candidate : null;
}
