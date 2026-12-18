import { createHash } from "node:crypto";
import { appEvents, emitNewsPublished } from "./events.js";
import { normalizeNewsInput } from "./news/content.js";
import { parseProxyNews, portalUrl } from "./portal-parse.js";
import { attachCover, localizeCover, removeCoverFiles } from "./lib/portal-cover.js";
import {
  PORTAL_CACHE_TTL_MS,
  PORTAL_SOURCE_URL,
  createCachedPortalPayload,
  fetchPortalArticleImages,
  fetchPortalHtml,
} from "./portal-scrape.js";

export const PORTAL_LIMIT = 20;
export const PORTAL_CATEGORY_NAME = "خبرهای پورتال سازمان مرکزی";
const BOT_USERNAME = "news-bot";
const BOT_NAME = "بات خبرخوان";
const BOT_UNIT = "پورتال سازمان مرکزی";
const USER_AGENT = "Mozilla/5.0 (compatible; PNU-News-Reader/1.0)";

const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ],
  );

export function createPortalImporter({
  pool,
  uploadRoot,
  fetchImpl = fetch,
  clock = Date.now,
  events = appEvents,
  logger = console,
  // By default the news list is read straight from the portal (src/portal-scrape.js). PORTAL_NEWS_URL points the
  // importer at a JSON source instead (the old proxy.php?action=pnu_news format); PORTAL_NEWS_FALLBACK_URL is such a
  // JSON source that is only asked when the portal itself cannot be reached.
  sourceUrl = process.env.PORTAL_NEWS_URL || null,
  fallbackUrl = process.env.PORTAL_NEWS_FALLBACK_URL || null,
  fetchHtml = fetchPortalHtml,
  fetchArticleImages = (url) => fetchPortalArticleImages({ url, fetchHtml }),
  // Downloads a news cover from the portal and turns it into our own WebP set (src/lib/portal-cover.js). Replaceable in tests.
  fetchCover = (url, referer) => localizeCover({ url, referer, uploadRoot, now: new Date(clock()) }),
}) {
  let running = false;
  let timer = null;
  const portalFeed = createCachedPortalPayload({ fetchHtml, clock });

  async function getSetting(key) {
    const [rows] = await pool.execute("SELECT v FROM settings WHERE k = ?", [
      key,
    ]);
    return rows[0]?.v ?? null;
  }
  async function setSetting(key, value) {
    await pool.execute(
      "INSERT INTO settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)",
      [key, value],
    );
  }

  async function status() {
    let lastRun = null;
    try {
      lastRun = JSON.parse(
        (await getSetting("portal_news_last_run")) || "null",
      );
    } catch {
      lastRun = null;
    }
    return {
      enabled: (await getSetting("portal_news_enabled")) !== "0",
      last_run: lastRun,
      source: sourceUrl || PORTAL_SOURCE_URL,
      limit: PORTAL_LIMIT,
      refresh_minutes: Math.round(PORTAL_CACHE_TTL_MS / 60_000),
    };
  }

  // The bot user, the category and the country region are created on first use and found again afterwards.
  async function ensureSetup() {
    const [countries] = await pool.query(
      "SELECT id FROM regions WHERE type = 'country' ORDER BY id LIMIT 1",
    );
    if (!countries.length)
      throw new Error("منطقهٔ «کل کشور» در پایگاه داده پیدا نشد.");
    const countryId = Number(countries[0].id);

    const [bots] = await pool.execute(
      "SELECT id, is_system FROM users WHERE username = ?",
      [BOT_USERNAME],
    );
    let botId;
    if (bots.length) {
      if (!bots[0].is_system)
        throw new Error(
          "نام کاربری news-bot قبلاً برای کاربر دیگری استفاده شده است.",
        );
      botId = Number(bots[0].id);
    } else {
      // "!" is not a valid password hash and the account is inactive, so nobody can ever sign in as the bot.
      const [created] = await pool.execute(
        `INSERT INTO users (username, password_hash, full_name, role, region_id, is_active, must_change_password, is_system)
         VALUES (?, '!', ?, 'super_admin', ?, 0, 0, 1)`,
        [BOT_USERNAME, BOT_NAME, countryId],
      );
      botId = Number(created.insertId);
    }

    let categoryId = Number(await getSetting("portal_news_category_id")) || 0;
    if (categoryId) {
      const [found] = await pool.execute(
        "SELECT id FROM categories WHERE id = ?",
        [categoryId],
      );
      if (!found.length) categoryId = 0;
    }
    if (!categoryId) {
      const [byName] = await pool.execute(
        "SELECT id FROM categories WHERE name = ?",
        [PORTAL_CATEGORY_NAME],
      );
      if (byName.length) categoryId = Number(byName[0].id);
      else {
        const [top] = await pool.query(
          "SELECT COALESCE(MAX(sort_order), 0) AS top FROM categories",
        );
        const [created] = await pool.execute(
          "INSERT INTO categories (name, sort_order, is_active) VALUES (?, ?, 1)",
          [PORTAL_CATEGORY_NAME, Number(top[0].top) + 1],
        );
        categoryId = Number(created.insertId);
      }
      await setSetting("portal_news_category_id", String(categoryId));
    }
    return { botId, categoryId, countryId };
  }

  async function fetchJson(url) {
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { "user-agent": USER_AGENT, accept: "application/json" },
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new Error(
        `اتصال به سرور رادیو برقرار نشد (${error.cause?.code || error.name}).`,
      );
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {}
    if (!response.ok)
      throw new Error(
        `پاسخ نامعتبر از سرور رادیو: ${response.status}${payload?.message ? ` — ${payload.message}` : ""}`,
      );
    return payload;
  }

  async function loadPayload({ force = false } = {}) {
    if (sourceUrl) return fetchJson(sourceUrl);
    try {
      return await portalFeed({ force });
    } catch (error) {
      if (!fallbackUrl) throw error;
      logger.warn?.(
        `[portal-news] دریافت مستقیم از پورتال ناموفق بود (${error.message})؛ منبع جایگزین استفاده می‌شود.`,
      );
      return fetchJson(fallbackUrl);
    }
  }

  async function importOne(item, setup) {
    // The portal sometimes returns the same article with a different letter case in the path (DouranPortal / douranportal),
    // so the identity of an article is its lower-cased link.
    const sourceHash = createHash("sha256")
      .update(item.link.toLowerCase())
      .digest("hex");
    const [existing] = await pool.execute(
      "SELECT id FROM news WHERE source_hash = ?",
      [sourceHash],
    );
    if (existing.length) {
      // The portal's editors sometimes replace a news cover after it was published, and the old file is deleted then.
      // So a news that is still in the portal's list always takes the address the portal shows now (this also fills
      // news imported before the address was stored). An address we already have is left alone.
      if (item.image)
        await pool.execute(
          "UPDATE news SET source_image_url = ? WHERE id = ? AND (source_image_url IS NULL OR source_image_url <> ?)",
          [item.image, Number(existing[0].id), item.image],
        );
      return false;
    }
    const now = new Date(clock());
    const published =
      item.timestamp_ms && item.timestamp_ms < now.getTime()
        ? new Date(item.timestamp_ms)
        : now;
    const text = normalizeNewsInput({
      title: item.title.slice(0, 240),
      summary: item.abstract.slice(0, 600),
      body_html: `${item.abstract ? `<p>${escapeHtml(item.abstract)}</p>` : ""}<p><a href="${escapeHtml(item.link)}" rel="noopener noreferrer">مشاهدهٔ متن کامل در پورتال دانشگاه</a></p>`,
    });
    if (!text.title) return false;
    // Prefer the listing thumbnail, then inspect safe image candidates in the article itself. Every accepted picture is
    // downloaded, validated and stored as our own WebP cover before the news is saved.
    let cover = null;
    let coverUrl = item.image;
    const attempted = new Set();
    const tryCover = async (url) => {
      const safeUrl = portalUrl(url);
      if (!safeUrl || attempted.has(safeUrl)) return false;
      attempted.add(safeUrl);
      try {
        cover = await fetchCover(safeUrl, item.link);
        coverUrl = safeUrl;
        return true;
      } catch (error) {
        logger.warn?.(`[portal-news] عکس «${text.title.slice(0, 60)}» از ${safeUrl} دریافت نشد: ${error.message}`);
        return false;
      }
    };
    if (item.image) await tryCover(item.image);
    if (!cover) {
      try {
        const candidates = await fetchArticleImages(item.link);
        for (const candidate of candidates.slice(0, 8)) if (await tryCover(candidate)) break;
      } catch (error) {
        logger.warn?.(`[portal-news] استخراج عکس‌های متن خبر «${text.title.slice(0, 60)}» ناموفق بود: ${error.message}`);
      }
    }
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [news] = await connection.execute(
        `INSERT INTO news (title, summary, body_html, search_text, category_id, status, published_at, origin_region_id,
                           published_by_user_id, publisher_name, publisher_unit, created_by, updated_by, source_url, source_hash, source_image_url)
         VALUES (?, ?, ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          text.title,
          text.summary,
          text.body_html,
          text.search_text,
          setup.categoryId,
          published,
          setup.countryId,
          setup.botId,
          BOT_NAME,
          BOT_UNIT,
          setup.botId,
          setup.botId,
          item.link,
          sourceHash,
          coverUrl,
        ],
      );
      const newsId = Number(news.insertId);
      await connection.execute(
        "INSERT INTO news_targets (news_id, region_id) VALUES (?, ?)",
        [newsId, setup.countryId],
      );
      await connection.execute(
        "INSERT INTO audit_log (user_id, action, entity, entity_id, meta) VALUES (?, 'news.import', 'news', ?, ?)",
        [setup.botId, newsId, JSON.stringify({ source: item.link })],
      );
      if (cover) await attachCover(connection, newsId, cover, coverUrl);
      await connection.commit();
      emitNewsPublished(events, newsId);
      events.emit("news.changed", { id: newsId });
      return true;
    } catch (error) {
      await connection.rollback();
      if (cover) await removeCoverFiles(cover).catch(() => {});
      if (error.code === "ER_DUP_ENTRY") return false;
      throw error;
    } finally {
      connection.release();
    }
  }

  async function runOnce({ force = false } = {}) {
    if (running) return { created: 0, total: 0, skipped: true };
    if (!force && (await status()).enabled === false)
      return { created: 0, total: 0, disabled: true };
    running = true;
    const result = {
      at: new Date(clock()).toISOString(),
      created: 0,
      total: 0,
      error: null,
    };
    try {
      const items = parseProxyNews(await loadPayload({ force }), PORTAL_LIMIT);
      if (!items.length) throw new Error("فهرست خبر خالی است.");
      result.total = items.length;
      const setup = await ensureSetup();
      let failures = 0;
      for (const item of [...items].reverse()) {
        // oldest first, so ids follow the publishing order
        try {
          if (await importOne(item, setup)) result.created += 1;
        } catch (error) {
          failures += 1;
          result.error = `ثبت ${failures} خبر ناموفق بود: ${error.message}`;
          logger.error?.(`[portal-news] ${error.message}`);
        }
      }
    } catch (error) {
      result.error = error.message;
      logger.error?.(`[portal-news] ${error.message}`);
    } finally {
      running = false;
      try {
        await setSetting("portal_news_last_run", JSON.stringify(result));
      } catch {}
    }
    if (result.created)
      logger.info?.(
        `[portal-news] ${result.created} خبر تازه از پورتال دریافت شد.`,
      );
    return result;
  }

  function start({
    intervalMs = PORTAL_CACHE_TTL_MS,
    initialDelayMs = 20_000,
  } = {}) {
    stop();
    const tick = () => {
      runOnce().catch((error) =>
        logger.error?.(`[portal-news] ${error.message}`),
      );
    };
    timer = setTimeout(function loop() {
      tick();
      timer = setTimeout(loop, intervalMs);
      timer.unref?.();
    }, initialDelayMs);
    timer.unref?.();
  }
  function stop() {
    clearTimeout(timer);
    timer = null;
  }

  return {
    runOnce,
    start,
    stop,
    status,
    setEnabled: (enabled) =>
      setSetting("portal_news_enabled", enabled ? "1" : "0"),
  };
}
