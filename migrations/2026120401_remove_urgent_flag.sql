-- «خبر فوری» حذف شد: خبر یا عادی است یا مهم. خبرهای فوریِ هنوز در مهلت (۷۲ ساعت از انتشار) مهم می‌شوند تا از صفحه نیفتند؛
-- بقیه که مهلتشان گذشته بود قبلاً خودکار از فوری درآمده‌اند.
UPDATE news SET is_pinned = 1 WHERE is_urgent = 1 AND status = 'published' AND deleted_at IS NULL AND published_at > UTC_TIMESTAMP() - INTERVAL 72 HOUR;
ALTER TABLE news DROP COLUMN IF EXISTS is_urgent;
