import { readLimitedText, resolvesToPublicAddress } from './net-guard.js';

const MAX_REDIRECTS = 3;

export class NowPlayingError extends Error {
  constructor(code, detail = '') {
    super(`${code}${detail ? `: ${detail}` : ''}`);
    this.code = code;
    this.detail = detail;
  }
}

// What the administrator sees when the now-playing address does not work.
export function describeNowPlayingError(error) {
  const detail = error?.detail ? ` (${error.detail})` : '';
  switch (error?.code) {
    case 'internal': return `نام دامنه یا نشانی${detail} به شبکهٔ داخلی یا نشانی غیرعمومی می‌رسد (یا اصلاً resolve نمی‌شود) و سرور برای امنیت آن را نمی‌خواند. اگر مطمئن هستید، نام میزبان را در RADIO_TRUSTED_HOSTS فایل .autostart بگذارید و برنامه را restart کنید.`;
    case 'network': return `سرور برنامه به نشانی اکنون‌پخش وصل نشد${detail}. اتصال شبکه، فایروال و گواهی TLS سرور رادیو را از داخل سرور برنامه بررسی کنید. تا آن موقع، پخش‌کنندهٔ سایت خودش از مرورگر بازدیدکننده می‌خواند (اگر آن مرورگر به سرور رادیو برسد و سرور رادیو CORS را مجاز کرده باشد، که در AzuraCast پیش‌فرض است).`;
    case 'status': return `سرور رادیو پاسخ خطا داد${detail}.`;
    case 'json': return 'پاسخ سرور رادیو JSON معتبر نیست؛ نشانی باید به API اکنون‌پخش (مثلاً /api/nowplaying/1) اشاره کند.';
    case 'https': return 'در سایت امن HTTPS نشانی HTTP پذیرفته نمی‌شود.';
    case 'redirects': return 'نشانی بیش از حد ریدایرکت می‌شود.';
    case 'unsupported': return 'فقط نشانی HTTP یا HTTPS بدون نام کاربری و گذرواژه پذیرفته می‌شود.';
    case 'live': return 'پاسخ سرور رادیو وضعیت پخش زندهٔ AzuraCast را ندارد.';
    default: return 'خواندن اکنون‌پخش ناموفق بود.';
  }
}

// Empty field: try the usual AzuraCast address of the stream's own server.
export function resolveNowPlayingUrl({ nowPlayingUrl = '', streamUrl = '' } = {}) {
  if (nowPlayingUrl) return new URL(nowPlayingUrl);
  if (!streamUrl) return null;
  try { return new URL('/api/nowplaying', streamUrl); } catch { return null; }
}

function clean(value, maxLength = 200) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength) : '';
}

// "Artist - Title" (what Icecast/Shoutcast send as one string) -> { artist, title }
function splitCombined(text) {
  const value = clean(text);
  const index = value.indexOf(' - ');
  if (index > 0) return { artist: value.slice(0, index).trim(), title: value.slice(index + 3).trim() };
  return { artist: '', title: value };
}

function fromSong(song) {
  if (!song || typeof song !== 'object') return null;
  let title = clean(song.title ?? song.name);
  let artist = clean(song.artist ?? song.artist_name);
  if (!title && !artist && song.text) ({ title, artist } = splitCombined(song.text));
  return title || artist ? { title, artist } : null;
}

function stationEntry(data, streamUrl = '') {
  if (!Array.isArray(data)) return data && typeof data === 'object' ? data : null;
  const stations = data.filter((item) => item && typeof item === 'object');
  const wanted = String(streamUrl || '');
  return (wanted && stations.find((item) => {
    const station = item.station ?? {};
    return station.listen_url === wanted || (Array.isArray(station.mounts) && station.mounts.some((mount) => mount?.url === wanted));
  })) || stations[0] || null;
}

// Understands the usual "now playing" JSON shapes:
//  - AzuraCast: { now_playing: { song: {...} } } for one station, or an array with one entry per station
//  - AzuraCast static file / generic: { song: {...} }
//  - Icecast status-json.xsl: { icestats: { source: {title, artist} | [..] } }
//  - Shoutcast v2: { songtitle: "Artist - Title" }
export function parseNowPlaying(data, { streamUrl = '' } = {}) {
  if (Array.isArray(data)) return parseNowPlaying(stationEntry(data, streamUrl));
  if (!data || typeof data !== 'object') return null;
  const direct = fromSong(data.now_playing?.song) ?? fromSong(data.song);
  if (direct) return direct;
  const source = data.icestats?.source;
  const sources = Array.isArray(source) ? source : source ? [source] : [];
  for (const item of sources) {
    const found = fromSong({ title: item.title, artist: item.artist }) ?? (item.yp_currently_playing ? fromSong({ text: item.yp_currently_playing }) : null);
    if (found) return found;
  }
  if (typeof data.songtitle === 'string') return fromSong({ text: data.songtitle });
  return null;
}

export function parseLiveStatus(data, { streamUrl = '' } = {}) {
  const station = stationEntry(data, streamUrl);
  return typeof station?.live?.is_live === 'boolean' ? station.live.is_live : null;
}

function parseBroadcastStart(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const milliseconds = value < 1_000_000_000_000 ? value * 1000 : value;
    const date = new Date(milliseconds);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const timestamp = value.trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(timestamp)
    ? `${timestamp.replace(' ', 'T')}Z`
    : timestamp;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function parseLiveBroadcast(data, { streamUrl = '' } = {}) {
  const station = stationEntry(data, streamUrl);
  if (typeof station?.live?.is_live !== 'boolean') return null;
  if (!station.live.is_live) return { isLive: false, title: null, startedAt: null };
  const title = clean(station.now_playing?.song?.title ?? station.now_playing?.song?.name)
    || clean(station.live?.streamer_name);
  return {
    isLive: true,
    title: title || null,
    startedAt: parseBroadcastStart(station.live?.broadcast_start),
  };
}

async function fetchRadioJson(startUrl, {
  fetchImpl = fetch, publicUrl = '', resolvesPublic = resolvesToPublicAddress, timeoutMs = 5000,
} = {}) {
  let url = new URL(startUrl);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new NowPlayingError('unsupported');
    if (publicUrl.startsWith('https://') && url.protocol === 'http:') throw new NowPlayingError('https');
    if (!await resolvesPublic(url.hostname)) throw new NowPlayingError('internal', url.hostname);
    let upstream;
    try {
      upstream = await fetchImpl(url, { signal, redirect: 'manual', headers: { accept: 'application/json' } });
    } catch (error) {
      throw new NowPlayingError('network', error.cause?.code || error.name || error.message);
    }
    const location = upstream.headers?.get?.('location');
    if (upstream.status >= 300 && upstream.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    if (!upstream.ok) throw new NowPlayingError('status', String(upstream.status));
    try { return JSON.parse(await readLimitedText(upstream, 256 * 1024)); } catch { throw new NowPlayingError('json'); }
  }
  throw new NowPlayingError('redirects');
}

// Redirects are followed by hand and every hop is checked so neither the metadata poll nor the stream reader
// can be redirected to the internal network.
export async function openRadioStream(startUrl, {
  fetchImpl = fetch, publicUrl = '', resolvesPublic = resolvesToPublicAddress, timeoutMs = 12_000, requireHttps = false,
} = {}) {
  const controller = new AbortController();
  let url = new URL(startUrl);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new NowPlayingError('unsupported');
      if ((requireHttps || publicUrl.startsWith('https://')) && url.protocol === 'http:') throw new NowPlayingError('https');
      if (!await resolvesPublic(url.hostname)) throw new NowPlayingError('internal', url.hostname);
      let upstream;
      const timeout = setTimeout(() => controller.abort(new Error('stream connection timed out')), timeoutMs);
      try {
        upstream = await fetchImpl(url, {
          signal: controller.signal,
          redirect: 'manual',
          headers: { accept: 'audio/mpeg, audio/*;q=0.9, */*;q=0.1' },
        });
      } catch (error) {
        throw new NowPlayingError('network', error.cause?.code || error.name || error.message);
      } finally {
        clearTimeout(timeout);
      }
      const location = upstream.headers?.get?.('location');
      if (upstream.status >= 300 && upstream.status < 400 && location) {
        await upstream.body?.cancel().catch(() => {});
        url = new URL(location, url);
        continue;
      }
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        throw new NowPlayingError('status', String(upstream.status));
      }
      if (!upstream.body) throw new NowPlayingError('network', 'empty audio stream');
      return { response: upstream, controller, url };
    }
    throw new NowPlayingError('redirects');
  } catch (error) {
    controller.abort();
    throw error;
  }
}

// Fetches the administrator-supplied URL. Redirects (http -> https, a trailing slash, ...) are followed by hand,
// and every hop is checked again, so the server still cannot be pointed at the internal network.
export async function fetchNowPlaying(startUrl, options = {}) {
  const { streamUrl = '' } = options;
  const data = await fetchRadioJson(startUrl, options);
  return parseNowPlaying(data, { streamUrl });
}

export async function fetchLiveStatus(startUrl, options = {}) {
  const broadcast = await fetchLiveBroadcast(startUrl, options);
  return broadcast.isLive;
}

export async function fetchLiveBroadcast(startUrl, options = {}) {
  const { streamUrl = '' } = options;
  const data = await fetchRadioJson(startUrl, options);
  const broadcast = parseLiveBroadcast(data, { streamUrl });
  if (!broadcast) throw new NowPlayingError('live');
  return broadcast;
}

// Public-address check that lets the operator whitelist host names (config.radioTrustedHosts).
export function makeRadioResolver(trustedHosts = [], base = resolvesToPublicAddress) {
  const trusted = new Set(trustedHosts);
  return async (hostname) => trusted.has(String(hostname).toLowerCase()) || base(hostname);
}
