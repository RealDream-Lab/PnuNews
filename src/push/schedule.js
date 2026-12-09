// Time rules of the push notifications. Iran has no daylight saving any more, but the zone is asked by name so a future change
// needs no code change. All functions are pure: the clock is a parameter.
export const TIME_ZONE = 'Asia/Tehran';

const hourFormat = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', hourCycle: 'h23' });
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

export const tehranHour = (ms) => Number(hourFormat.format(new Date(ms)));
// «YYYY-MM-DD» of the Tehran day: the key of the daily cap
export const tehranDay = (ms) => dayFormat.format(new Date(ms));

// settings: { quiet_enabled, quiet_start, quiet_end } (hours 0 to 23). The window may cross midnight (22 to 7); start = end means no window.
export function inQuietHours(ms, settings) {
  if (!settings.quiet_enabled || settings.quiet_start === settings.quiet_end) return false;
  const hour = tehranHour(ms);
  return settings.quiet_start < settings.quiet_end
    ? hour >= settings.quiet_start && hour < settings.quiet_end
    : hour >= settings.quiet_start || hour < settings.quiet_end;
}
