import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getPushSettings, getPushStatus, updatePushSettings } from '../src/push/admin-api.js';

const admin = { id: 1, role: 'super_admin' };
const keys = { push: { publicKey: 'PUB', privateKey: 'PRIV', subject: 'mailto:a@pnu.ac.ir', proxy: '' } };
const sender = (installed = true) => ({ ready: async () => installed });

function fakePool({ rows = [] } = {}) {
  const writes = [];
  const connection = {
    began: 0, committed: 0, rolledBack: 0, released: 0,
    async beginTransaction() { this.began += 1; },
    async commit() { this.committed += 1; },
    async rollback() { this.rolledBack += 1; },
    release() { this.released += 1; },
    async execute(sql, params) { writes.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); return [{ affectedRows: 1 }]; },
  };
  return {
    writes, connection,
    async query() { return [rows]; },
    async getConnection() { return connection; },
    async execute(sql) {
      const text = sql.replace(/\s+/g, ' ');
      if (text.includes('GROUP BY service')) return [[{ service: 'fcm', total: 7, active: 6 }, { service: 'apple', total: 2, active: 2 }]];
      if (text.includes('GROUP BY s.city_id')) return [[{ id: 12, name: 'تهران جنوب', total: 5 }, { id: null, name: null, total: 1 }]];
      if (text.includes('FROM news_push p JOIN news n')) return [[{ news_id: 9, title: 'خبر', state: 'sent', reason: '', recipients: 8, delivered: 7, gone: 1, failed: 0, created_at: '2026-12-09T08:00:00Z', sent_at: '2026-12-09T08:00:05Z' }]];
      if (text.includes("state = 'pending'")) return [[{ total: 2 }]];
      throw new Error(`unexpected SQL ${text}`);
    },
  };
}

test('only the main admin reaches the settings, the status and the write', async () => {
  for (const user of [null, { id: 2, role: 'province_admin' }, { id: 3, role: 'city_admin' }]) {
    const context = { pool: fakePool(), config: keys, sender: sender() };
    assert.equal((await getPushSettings(context, user)).status, 403);
    assert.equal((await getPushStatus(context, user)).status, 403);
    assert.equal((await updatePushSettings(context, user, { enabled: true })).status, 403);
    assert.equal(context.pool.writes.length, 0);
  }
});

test('settings view: the values, whether the keys and the library are there, and whether a proxy is used', async () => {
  const view = await getPushSettings({ pool: fakePool({ rows: [{ k: 'push_enabled', v: '1' }, { k: 'push_daily_cap', v: '5' }] }), config: { push: { ...keys.push, proxy: 'http://127.0.0.1:8118' } }, sender: sender() }, admin);
  assert.deepEqual(view.body, { settings: { enabled: true, trigger: 'all_public', include_automatic: true, quiet_enabled: true, quiet_start: 22, quiet_end: 7, daily_cap: 5 }, keys_configured: true, library_installed: true, proxy: true });
  const bare = await getPushSettings({ pool: fakePool(), config: { push: {} }, sender: sender(false) }, admin);
  assert.deepEqual({ keys: bare.body.keys_configured, library: bare.body.library_installed, proxy: bare.body.proxy, enabled: bare.body.settings.enabled }, { keys: false, library: false, proxy: false, enabled: false });
  assert.ok(!JSON.stringify(view).includes('PRIV') && !JSON.stringify(view).includes('PUB'), 'no key ever leaves the server');
});

test('saving: only what changed is written, in one transaction with an audit row that holds the old and new values', async () => {
  const pool = fakePool();
  const result = await updatePushSettings({ pool, config: keys, sender: sender() }, admin, { daily_cap: 4, trigger: 'checked_only', quiet_start: 22 }, '10.0.0.5');
  assert.equal(result.status, 200);
  const upserts = pool.writes.filter((write) => write.sql.startsWith('INSERT INTO settings'));
  assert.deepEqual(upserts.map((write) => write.params), [['push_daily_cap', '4'], ['push_trigger', 'checked_only']], 'quiet_start was already 22: not written');
  const audit = pool.writes.find((write) => write.sql.includes("'push.settings.update'"));
  assert.deepEqual(JSON.parse(audit.params[1]), { changed: { trigger: { from: 'all_public', to: 'checked_only' }, daily_cap: { from: 3, to: 4 } } });
  assert.equal(audit.params[0], 1);
  assert.equal(audit.params[2], '10.0.0.5');
  assert.deepEqual([pool.connection.began, pool.connection.committed, pool.connection.rolledBack, pool.connection.released], [1, 1, 0, 1]);
  // nothing to change: nothing written
  const same = fakePool();
  assert.equal((await updatePushSettings({ pool: same, config: keys, sender: sender() }, admin, { daily_cap: 3 })).status, 200);
  assert.equal(same.writes.length, 0);
});

test('saving: a database failure rolls back and nothing is half written', async () => {
  const pool = fakePool();
  pool.connection.execute = async (sql) => { if (sql.includes('audit_log')) throw new Error('db down'); };
  await assert.rejects(updatePushSettings({ pool, config: keys, sender: sender() }, admin, { daily_cap: 9 }), /db down/);
  assert.deepEqual([pool.connection.committed, pool.connection.rolledBack, pool.connection.released], [0, 1, 1]);
});

test('saving: strict input; push cannot be turned on without keys or without the library, but can always be turned off', async () => {
  const context = { pool: fakePool(), config: keys, sender: sender() };
  for (const body of [null, {}, { daily_cap: 99 }, { daily_cap: '3' }, { enabled: 'yes' }, { nope: 1 }, { quiet_start: 24 }, { trigger: 'all' }]) {
    assert.equal((await updatePushSettings(context, admin, body)).status, 400, JSON.stringify(body));
  }
  assert.equal(context.pool.writes.length, 0);

  const noKeys = await updatePushSettings({ pool: fakePool(), config: { push: {} }, sender: sender() }, admin, { enabled: true });
  assert.equal(noKeys.status, 400);
  assert.match(noKeys.body.error, /VAPID/);
  const noLibrary = await updatePushSettings({ pool: fakePool(), config: keys, sender: sender(false) }, admin, { enabled: true });
  assert.equal(noLibrary.status, 400);
  assert.match(noLibrary.body.error, /web-push/);

  const on = fakePool();
  assert.equal((await updatePushSettings({ pool: on, config: keys, sender: sender() }, admin, { enabled: true })).status, 200);
  assert.deepEqual(on.writes.find((write) => write.sql.startsWith('INSERT INTO settings')).params, ['push_enabled', '1']);
  const off = fakePool({ rows: [{ k: 'push_enabled', v: '1' }] });
  assert.equal((await updatePushSettings({ pool: off, config: { push: {} }, sender: sender(false) }, admin, { enabled: false })).status, 200, 'switching off never needs keys');
  assert.deepEqual(off.writes.find((write) => write.sql.startsWith('INSERT INTO settings')).params, ['push_enabled', '0']);
});

test('status: counts by service and center, the latest sends and the waiting ones; never an address', async () => {
  const result = await getPushStatus({ pool: fakePool() }, admin);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.devices, { total: 9, active: 8, disabled: 1 });
  assert.deepEqual(result.body.services, [{ service: 'fcm', total: 7, active: 6 }, { service: 'apple', total: 2, active: 2 }]);
  assert.deepEqual(result.body.centers, [{ id: 12, name: 'تهران جنوب', total: 5 }, { id: null, name: '—', total: 1 }]);
  assert.equal(result.body.pending, 2);
  assert.equal(result.body.recent[0].news_id, 9);
  assert.equal(result.body.recent[0].delivered, 7);
  assert.ok(!/endpoint|p256dh|auth/.test(JSON.stringify(result.body)));
});

test('news editor: the «ارسال اعلان» switch has its own route, refuses staff-only and portal news, and the dashboard wires it', () => {
  const server = readFileSync(new URL('../src/routes/news-admin.js', import.meta.url), 'utf8');
  assert.match(server, /router\.post\('\/:id\/push'/);
  assert.match(server, /UPDATE news SET push_requested = \?, updated_by = \? WHERE id = \?/);
  assert.match(server, /context\.news\.audience !== 'public'/);
  assert.match(server, /context\.news\.source_url \|\| context\.news\.source_hash/);
  assert.match(server, /SELECT state, reason, sent_at, recipients, delivered FROM news_push WHERE news_id = \? LIMIT 1/);
  const html = readFileSync(new URL('../public/dashboard/index.html', import.meta.url), 'utf8');
  assert.match(html, /<button type="button" data-view="push" data-super-only>/);
  assert.match(html, /id="push-view" class="admin-view" data-panel="push" hidden/);
  assert.match(html, /name="push_requested" type="checkbox"/);
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const dashboard = readFileSync(new URL(`../public/dashboard/dashboard.v${version}.js`, import.meta.url), 'utf8');
  assert.match(dashboard, /if \(view === "push" && state\.user\?\.role !== "super_admin"\) view = "dashboard";/);
  assert.match(dashboard, /else if \(actualView === "push"\) loadPush\(\);/);
  assert.match(dashboard, /const flags = \[\["is_pinned", "pin"\], \["push_requested", "push"\]\];/);
  assert.match(dashboard, /push: form\.elements\.push_requested\.checked,/);
  assert.match(dashboard, /initPushPanel\(\);/);
  assert.match(dashboard, /\/api\/admin\/push\/settings/);
});

test('the «آخرین ارسال‌ها» table has a full-width card of its own and may scroll inside it (it is not squeezed into the narrow column)', () => {
  const html = readFileSync(new URL('../public/dashboard/index.html', import.meta.url), 'utf8');
  const view = html.slice(html.indexOf('id="push-view"'), html.indexOf('id="readers-view"'));
  const gridEnd = view.indexOf('push-recent-card');
  assert.ok(gridEnd > view.indexOf('id="push-status"'), 'after the two columns');
  // the card sits right after the grid closed: the text before it ends the second column and the grid
  assert.match(view.slice(0, gridEnd + 'push-recent-card"'.length), /<\/section>\s*<\/div>\s*<\/div>\s*<section class="panel settings-card push-recent-card"$/);
  assert.match(view, /class="readers-grid"/);
  assert.equal((view.match(/class="readers-col"/g) ?? []).length, 2, 'two independent stacks, so cards never touch');
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const css = readFileSync(new URL(`../public/dashboard/styles.v${version}.css`, import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL(`../public/dashboard/dashboard.v${version}.js`, import.meta.url), 'utf8');
  assert.match(css, /#push-status \.push-total strong,#push-status \.push-meta strong,#push-status \.push-stats strong\{font-family:Vazirmatn,system-ui,sans-serif;font-variant-numeric:tabular-nums\}/);
  assert.match(css, /@media\(max-width:767px\)\{#push-status \.push-total strong\{font-size:2rem;line-height:1\.3\}#push-status \.push-meta strong,#push-status \.push-stats strong\{font-size:1\.15rem;line-height:1\.3\}\}/);
  assert.match(dashboard, /<p class="push-meta"><strong>\$\{faDigits\.format\(status\.devices\.disabled\)\}<\/strong> دستگاه غیرفعال/);
  assert.match(css, /\.push-recent-card\{min-width:0\}/);
  assert.match(css, /\.push-recent-card \.table-panel\{min-width:0;max-width:100%;overflow-x:auto\}/);
  assert.match(css, /#push-recent\{min-width:0\}/);
});

test('one policy for every device: the reader has no «other news» switch, and the dashboard offers «all public news» and the portal switch', () => {
  const reader = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(!/push-extra|push-options/.test(reader), 'no second switch for the reader');
  assert.match(reader, /<strong>اعلان خبرها<\/strong>/);
  const dashboard = readFileSync(new URL('../public/dashboard/index.html', import.meta.url), 'utf8');
  assert.match(dashboard, /<option value="all_public">همهٔ خبرهای عمومی<\/option>/);
  assert.match(dashboard, /name="include_automatic" type="checkbox"|name="include_automatic"/);
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const app = readFileSync(new URL(`../public/reader/app.v${version}.js`, import.meta.url), 'utf8');
  assert.ok(!/pushExtra|scope: pushExtra/.test(app));
  assert.match(readFileSync(new URL(`../public/dashboard/dashboard.v${version}.js`, import.meta.url), 'utf8'), /include_automatic: form\.elements\.include_automatic\.checked/);
});

test('reader settings: every row is just a label and a switch (no description under it), so a phone shows them all without scrolling', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const dialog = html.slice(html.indexOf('<dialog id="settings-dialog"'), html.indexOf('</dialog>', html.indexOf('<dialog id="settings-dialog"')));
  const rows = dialog.match(/<label[^>]*class="setting-row"[^>]*>[\s\S]*?<\/label>/g) ?? [];
  assert.ok(rows.length >= 6, 'the rows are still there');
  for (const row of rows) assert.match(row, /<span class="setting-text"><strong[^>]*>[^<]+<\/strong><\/span>|<span class="setting-text"><strong[^>]*>[^<]+<\/strong><small id="push-hint" hidden><\/small><\/span>/, row.slice(0, 80));
  // the only <small> left is the push row's status line, empty and hidden until it has something to say (connecting, a refusal, the iPhone steps)
  assert.deepEqual(dialog.match(/<small[^>]*>/g), ['<small id="push-hint" hidden>']);
  assert.match(dialog, /<strong id="pref-siblings-title">/);
  assert.match(dialog, /class="info-dialog settings-dialog"/);
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const styles = readFileSync(new URL(`../public/reader/styles.v${version}.css`, import.meta.url), 'utf8');
  const settingsSheet = /\.settings-dialog\{([^}]+)\}/.exec(styles)?.[1] ?? '';
  const settingsPanel = /\.settings-dialog \.info-panel\{([^}]+)\}/.exec(styles)?.[1] ?? '';
  assert.match(settingsSheet, /inset:auto 0 0/);
  assert.match(settingsSheet, /max-height:88dvh/);
  assert.match(settingsPanel, /border-radius:22px 22px 0 0/);
  assert.match(settingsPanel, /var\(--safe-bottom\)/);
  const app = readFileSync(new URL(`../public/reader/app.v${version}.js`, import.meta.url), 'utf8');
  assert.match(app, /getElementById\('settings-button'\)\.addEventListener\('click', \(\) => \{\s*renderSettings\(\);\s*settingsDialog\.showModal\(\);\s*\}\);/);
  assert.ok(!app.includes('pref-siblings-hint'), 'the province name moved into the row title');
  assert.match(app, /pushHint\.hidden = !text;/);
  assert.match(app, /getElementById\('pref-siblings-title'\)\.textContent = province/);
});
