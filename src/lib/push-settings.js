// Settings of the push notifications. They live in the `settings` table like the other site settings; a row that was never written
// (or was damaged by hand) falls back to the default here, so the migration inserts none. Push is OFF until the main admin turns it on.
//
// The API talks in short names (`enabled`); the table keys are the long ones.
export const PUSH_TRIGGERS = Object.freeze(['all_public', 'important_or_checked', 'checked_only']);

export const PUSH_SETTING_DEFAULTS = Object.freeze({
  push_enabled: '0',
  // Which news are announced. all_public: every public news (the default: a device that turned notifications on gets them all, there is
  // no «important only» choice for the reader). important_or_checked: a news marked «مهم» or ticked «ارسال اعلان». checked_only: only the ticked ones.
  push_trigger: 'all_public',
  // News imported from the portal arrive in bulk; they are announced only when this is on (and the policy is all_public).
  push_include_automatic: '0',
  push_quiet_enabled: '1',
  push_quiet_start: '22',
  push_quiet_end: '7',
  push_daily_cap: '3',
});

const FIELDS = Object.freeze({
  enabled: { key: 'push_enabled', kind: 'boolean', label: 'اعلان خبر' },
  trigger: { key: 'push_trigger', kind: 'enum', values: PUSH_TRIGGERS, label: 'خبرهای دارای اعلان' },
  include_automatic: { key: 'push_include_automatic', kind: 'boolean', label: 'اعلان خبرهای خودکار پورتال' },
  quiet_enabled: { key: 'push_quiet_enabled', kind: 'boolean', label: 'ساعت سکوت' },
  quiet_start: { key: 'push_quiet_start', kind: 'integer', min: 0, max: 23, label: 'شروع ساعت سکوت' },
  quiet_end: { key: 'push_quiet_end', kind: 'integer', min: 0, max: 23, label: 'پایان ساعت سکوت' },
  daily_cap: { key: 'push_daily_cap', kind: 'integer', min: 1, max: 20, label: 'سقف روزانهٔ اعلان هر دستگاه' },
});

export const PUSH_SETTING_KEYS = Object.freeze(Object.values(FIELDS).map((field) => field.key));

function parseStored(field, raw) {
  const fallback = PUSH_SETTING_DEFAULTS[field.key];
  if (field.kind === 'boolean') return raw === '1';
  if (field.kind === 'enum') return field.values.includes(raw) ? raw : fallback;
  const number = Number(raw);
  return Number.isInteger(number) && number >= field.min && number <= field.max ? number : Number(fallback);
}

// rows: [{ k, v }] from the settings table. Always returns every field, filled from the defaults where needed.
export function pushSettingsFromRows(rows = []) {
  const stored = Object.fromEntries(rows.map((row) => [row.k, row.v]));
  return Object.fromEntries(Object.entries(FIELDS).map(([name, field]) => [name, parseStored(field, stored[field.key] ?? PUSH_SETTING_DEFAULTS[field.key])]));
}

export async function loadPushSettings(pool) {
  const [rows] = await pool.query('SELECT k, v FROM settings WHERE k IN (?)', [PUSH_SETTING_KEYS]);
  return pushSettingsFromRows(rows);
}

// body: what the main admin's panel sends (the panel itself comes in a later version). Strict: unknown names, wrong types and
// out-of-range numbers are refused instead of being corrected. Returns the rows to write.
export function validatePushSettingsUpdate(body) {
  const refuse = (error) => ({ ok: false, error });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse('تنظیمات ارسالی معتبر نیست.');
  const names = Object.keys(body);
  if (!names.length || names.some((name) => !Object.hasOwn(FIELDS, name))) return refuse('تنظیمات ارسالی معتبر نیست.');
  const rows = [];
  for (const name of names) {
    const field = FIELDS[name];
    const value = body[name];
    if (field.kind === 'boolean') {
      if (typeof value !== 'boolean') return refuse(`مقدار «${field.label}» باید روشن یا خاموش باشد.`);
      rows.push([field.key, value ? '1' : '0']);
    } else if (field.kind === 'enum') {
      if (typeof value !== 'string' || !field.values.includes(value)) return refuse(`مقدار «${field.label}» معتبر نیست.`);
      rows.push([field.key, value]);
    } else {
      if (!Number.isInteger(value) || value < field.min || value > field.max) return refuse(`«${field.label}» باید عددی از ${field.min} تا ${field.max} باشد.`);
      rows.push([field.key, String(value)]);
    }
  }
  return { ok: true, rows };
}
