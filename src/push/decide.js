// Decides, from the news itself and the settings, whether a news is announced by push. Pure, so every rule is testable.
// The caller has already checked that push is turned on and configured.
export const STALE_PUBLISHED_MS = 24 * 3_600_000; // a news published (or back-dated) more than a day ago is not "news" for a notification

// news: a row of `news`; returns { push: true } or { push: false, reason }.
export function decideNewsPush(news, settings, now) {
  if (!news || news.deleted_at) return { push: false, reason: 'deleted' };
  if (news.status !== 'published') return { push: false, reason: 'not published' };
  // Internal (colleagues-only) news is never announced to the public, and a payload must never carry it.
  if (news.audience !== 'public') return { push: false, reason: 'not public' };
  // Portal imports have their own opt-in setting and bypass the manual-news selection policy, so every eligible new import can be announced.
  const automatic = Boolean(news.source_url || news.source_hash);
  if (automatic && !settings.include_automatic) return { push: false, reason: 'automatic' };
  const publishedAt = new Date(news.published_at).getTime();
  if (!Number.isFinite(publishedAt) || publishedAt > now) return { push: false, reason: 'not due' };
  if (now - publishedAt > STALE_PUBLISHED_MS) return { push: false, reason: 'old' };
  if (news.expires_at && new Date(news.expires_at).getTime() <= now) return { push: false, reason: 'expired' };

  const important = Number(news.is_pinned) === 1;
  const requested = Number(news.push_requested) === 1;
  const wanted = automatic || settings.trigger === 'all_public' ? true : settings.trigger === 'checked_only' ? requested : important || requested;
  // `important` only sets how urgent the push service should treat it; every device that turned notifications on gets the news
  return wanted ? { push: true, important } : { push: false, reason: 'not selected' };
}

// What a notification says. Plain text only (a notification cannot show markup), short enough to read at a glance.
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
export function plainText(value, max) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity])
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function buildPayload(news, now) {
  return {
    title: plainText(news.title, 90) || 'خبر تازهٔ پیام‌نور',
    body: plainText(news.summary, 140),
    newsId: Number(news.id),
    sentAt: now,
  };
}
