// All SQL of the push engine, so the engine itself holds only rules and can be tested with a fake store.
// A subscription's endpoint and keys are read only here and only to be handed to the sender; nothing here logs.
const SUBSCRIBERS_BATCH = 200;

export function createPushStore(pool) {
  return {
    async loadNews(newsId) {
      const [rows] = await pool.execute(
        `SELECT id, title, summary, status, audience, deleted_at, expires_at, published_at, is_pinned, push_requested, category_id, source_url, source_hash
         FROM news WHERE id = ? LIMIT 1`,
        [newsId],
      );
      return rows[0] ?? null;
    },

    // true when this call created the row: a news that already has one (sent, skipped or waiting) is never queued again
    async insertPending(newsId) {
      const [result] = await pool.execute("INSERT IGNORE INTO news_push (news_id, state) VALUES (?, 'pending')", [newsId]);
      return result.affectedRows === 1;
    },

    async listPending(limit = 5) {
      const [rows] = await pool.query("SELECT news_id, UNIX_TIMESTAMP(created_at) * 1000 AS created_ms FROM news_push WHERE state = 'pending' ORDER BY created_at, news_id LIMIT ?", [limit]);
      return rows.map((row) => ({ newsId: Number(row.news_id), createdMs: Number(row.created_ms) }));
    },

    async claim(newsId) {
      const [result] = await pool.execute("UPDATE news_push SET state = 'sending' WHERE news_id = ? AND state = 'pending'", [newsId]);
      return result.affectedRows === 1;
    },

    async finish(newsId, { state, reason = '', recipients = 0, delivered = 0, gone = 0, failed = 0 }) {
      await pool.execute(
        `UPDATE news_push SET state = ?, reason = ?, sent_at = UTC_TIMESTAMP(), recipients = ?, delivered = ?, gone = ?, failed = ? WHERE news_id = ?`,
        [state, String(reason).slice(0, 120), recipients, delivered, gone, failed, newsId],
      );
    },

    // After a restart a news can still be "sending": some devices may already have it, so it counts as sent and is never repeated.
    async closeInterrupted() {
      const [result] = await pool.execute("UPDATE news_push SET state = 'sent', reason = 'interrupted', sent_at = UTC_TIMESTAMP() WHERE state = 'sending'");
      return result.affectedRows;
    },

    // The next devices (by id) that should get this news. A device qualifies when:
    //  - it is not disabled and its center is visible;
    //  - the news is aimed at its center, its province or the country (the reader's default view);
    //  - its kind of news fits: «important» devices only get important news, «all_manual» devices every selected one;
    //  - its category and city-tag filters, when set, match the news;
    //  - it has not reached today's cap.
    async nextSubscribers(news, { afterId, day, cap, important }) {
      const [rows] = await pool.execute(
        `SELECT s.id, s.endpoint, s.p256dh, s.auth
         FROM push_subscriptions s
         JOIN regions city ON city.id = s.city_id AND city.type = 'city' AND city.visibility_override <> 'hide'
         JOIN regions province ON province.id = city.parent_id
         LEFT JOIN push_daily_counts today ON today.subscription_id = s.id AND today.day = ?
         WHERE s.id > ? AND s.disabled_at IS NULL
           AND (s.scope = 'all_manual' OR ? = 1)
           AND (s.category_id IS NULL OR s.category_id = ?)
           AND (s.tag_city_id IS NULL OR EXISTS (SELECT 1 FROM news_city_tags tag WHERE tag.news_id = ? AND tag.region_id = s.tag_city_id))
           AND COALESCE(today.sent, 0) < ?
           AND EXISTS (SELECT 1 FROM news_targets target WHERE target.news_id = ? AND target.region_id IN (s.city_id, city.parent_id, province.parent_id))
         ORDER BY s.id
         LIMIT ${SUBSCRIBERS_BATCH}`,
        [day, afterId, important ? 1 : 0, news.category_id, news.id, cap, news.id],
      );
      return rows.map((row) => ({ id: Number(row.id), endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth }));
    },

    // One batch's outcome: delivered devices count towards today's cap, dead ones (404/410) are removed, other failures are counted
    // and a device that failed `maxFailures` times in a row is disabled (it is revived by subscribing again).
    async recordBatch({ delivered, gone, failed, day, maxFailures }) {
      if (delivered.length) {
        await pool.query('UPDATE push_subscriptions SET last_success_at = UTC_TIMESTAMP(), failure_count = 0 WHERE id IN (?)', [delivered]);
        await pool.query(
          `INSERT INTO push_daily_counts (subscription_id, day, sent) VALUES ${delivered.map(() => '(?, ?, 1)').join(', ')} ON DUPLICATE KEY UPDATE sent = sent + 1`,
          delivered.flatMap((id) => [id, day]),
        );
      }
      if (gone.length) await pool.query('DELETE FROM push_subscriptions WHERE id IN (?)', [gone]);
      if (failed.length) {
        // assignments run left to right: the second one sees the already increased count
        await pool.query(
          'UPDATE push_subscriptions SET failure_count = failure_count + 1, last_failure_at = UTC_TIMESTAMP(), disabled_at = IF(failure_count >= ?, UTC_TIMESTAMP(), disabled_at) WHERE id IN (?)',
          [maxFailures, failed],
        );
      }
    },

    async audit(newsId, meta) {
      await pool.execute("INSERT INTO audit_log (user_id, action, entity, entity_id, meta) VALUES (NULL, 'news.push', 'news', ?, ?)", [newsId, JSON.stringify(meta)]);
    },

    // Housekeeping: old daily counters, and devices that have been disabled for more than 30 days.
    async cleanup(day) {
      await pool.execute('DELETE FROM push_daily_counts WHERE day < DATE_SUB(?, INTERVAL 2 DAY)', [day]);
      await pool.execute('DELETE FROM push_subscriptions WHERE disabled_at IS NOT NULL AND disabled_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)');
    },
  };
}
