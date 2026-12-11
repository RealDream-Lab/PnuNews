import { canManageRegion } from '../auth/policy.js';
import { loadPushSettings, validatePushSettingsUpdate } from '../lib/push-settings.js';

// The main admin's side of push: the settings, and a plain status (how many devices, which push services, the latest sends).
// Free of express, so it can be tested with a fake pool. Nothing here returns a subscription address or a key.
const FORBIDDEN = { status: 403, body: { error: 'فقط مدیر ارشد به تنظیمات اعلان دسترسی دارد.' } };
const SETTING_KEY = { enabled: 'push_enabled', trigger: 'push_trigger', include_automatic: 'push_include_automatic', quiet_enabled: 'push_quiet_enabled', quiet_start: 'push_quiet_start', quiet_end: 'push_quiet_end', daily_cap: 'push_daily_cap' };

const NAME_OF_KEY = Object.fromEntries(Object.entries(SETTING_KEY).map(([name, key]) => [key, name]));

async function settingsView({ pool, config, sender }) {
  return {
    settings: await loadPushSettings(pool),
    keys_configured: Boolean(config?.push?.publicKey && config.push.privateKey && config.push.subject),
    library_installed: await sender.ready(),
    proxy: Boolean(config?.push?.proxy),
  };
}

export async function getPushSettings(context, user) {
  if (!canManageRegion(user)) return FORBIDDEN;
  return { status: 200, body: await settingsView(context) };
}

export async function updatePushSettings(context, user, body, ip = null) {
  if (!canManageRegion(user)) return FORBIDDEN;
  const checked = validatePushSettingsUpdate(body);
  if (!checked.ok) return { status: 400, body: { error: checked.error } };
  const { pool } = context;
  const current = await loadPushSettings(pool);
  const wanted = Object.fromEntries(checked.rows.map(([key, value]) => [NAME_OF_KEY[key], value]));
  const parsed = pushValues(body);
  const changed = Object.keys(parsed).filter((name) => parsed[name] !== current[name]);
  if (!changed.length) return { status: 200, body: await settingsView(context) };

  // Turning it on needs the server to be able to send at all: keys in .autostart and the library installed.
  if (parsed.enabled === true && !current.enabled) {
    const view = await settingsView(context);
    if (!view.keys_configured) return { status: 400, body: { error: 'کلیدهای VAPID روی سرور تنظیم نشده است؛ مستندات عملیات را ببینید.' } };
    if (!view.library_installed) return { status: 400, body: { error: 'کتابخانهٔ web-push روی سرور نصب نیست.' } };
  }
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const name of changed) {
      await connection.execute('INSERT INTO settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [SETTING_KEY[name], wanted[name]]);
    }
    await connection.execute(
      "INSERT INTO audit_log (user_id, action, entity, entity_id, meta, ip) VALUES (?, 'push.settings.update', 'settings', NULL, ?, ?)",
      [user.id, JSON.stringify({ changed: Object.fromEntries(changed.map((name) => [name, { from: current[name], to: parsed[name] }])) }), ip],
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  return { status: 200, body: await settingsView(context) };
}

// the typed values of a body that already passed validatePushSettingsUpdate
function pushValues(body) {
  return Object.fromEntries(Object.entries(body).filter(([name]) => Object.hasOwn(SETTING_KEY, name)));
}

export async function getPushStatus({ pool }, user) {
  if (!canManageRegion(user)) return FORBIDDEN;
  const [[services], [centers], [recent], [pending]] = await Promise.all([
    pool.execute('SELECT service, COUNT(*) AS total, SUM(disabled_at IS NULL) AS active FROM push_subscriptions GROUP BY service ORDER BY total DESC'),
    pool.execute(
      `SELECT s.city_id AS id, r.name, COUNT(*) AS total
       FROM push_subscriptions s LEFT JOIN regions r ON r.id = s.city_id
       WHERE s.disabled_at IS NULL GROUP BY s.city_id, r.name ORDER BY total DESC, r.name LIMIT 10`,
    ),
    pool.execute(
      `SELECT p.news_id, n.title, p.state, p.reason, p.recipients, p.delivered, p.gone, p.failed, p.created_at, p.sent_at
       FROM news_push p JOIN news n ON n.id = p.news_id ORDER BY p.created_at DESC, p.news_id DESC LIMIT 10`,
    ),
    pool.execute("SELECT COUNT(*) AS total FROM news_push WHERE state = 'pending'"),
  ]);
  const total = services.reduce((sum, row) => sum + Number(row.total), 0);
  const active = services.reduce((sum, row) => sum + Number(row.active), 0);
  return {
    status: 200,
    body: {
      devices: { total, active, disabled: total - active },
      services: services.map((row) => ({ service: row.service, total: Number(row.total), active: Number(row.active) })),
      centers: centers.map((row) => ({ id: row.id == null ? null : Number(row.id), name: row.name ?? '—', total: Number(row.total) })),
      recent: recent.map((row) => ({
        news_id: Number(row.news_id), title: row.title, state: row.state, reason: row.reason,
        recipients: Number(row.recipients), delivered: Number(row.delivered), gone: Number(row.gone), failed: Number(row.failed),
        created_at: row.created_at, sent_at: row.sent_at,
      })),
      pending: Number(pending[0]?.total ?? 0),
    },
  };
}

