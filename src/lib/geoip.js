import { isIP } from 'node:net';
import { Reader } from '@maxmind/geoip2-node';

export function normalizeGeoIp(value) {
  const ip = String(value ?? '').trim();
  if (ip.startsWith('::ffff:')) {
    const ipv4 = ip.slice(7);
    return isIP(ipv4) === 4 ? ipv4 : null;
  }
  return isIP(ip) ? ip : null;
}

export function createGeoCountryLookup(databasePath) {
  let readerPromise;
  return async (address) => {
    const ip = normalizeGeoIp(address);
    if (!ip || !databasePath) return null;
    try {
      readerPromise ??= Reader.open(databasePath).catch((error) => {
        readerPromise = null;
        throw error;
      });
      const reader = await readerPromise;
      const code = reader.city(ip)?.country?.isoCode;
      return typeof code === 'string' && /^[A-Z]{2}$/.test(code) ? code : null;
    } catch {
      return null;
    }
  };
}
