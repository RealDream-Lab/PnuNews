-- تگ شهر خبر: نام شهرهایی که خبر دربارهٔ آن‌هاست (مرکز منتشرکننده و مراکز مقصد خبر).
-- هنگام هر ذخیرهٔ خبر در پنل مدیریت از روی مبدأ و مقصدهای خبر دوباره ساخته می‌شود؛ خبرهای قدیمی با اولین ذخیره تگ می‌گیرند.
-- خواننده در پنجرهٔ دسته‌بندی فقط تگ شهرهای هم‌استانی خودش را می‌بیند و با آن‌ها فید را فیلتر می‌کند.
CREATE TABLE IF NOT EXISTS news_city_tags (
  news_id BIGINT UNSIGNED NOT NULL,
  region_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (news_id, region_id),
  KEY idx_news_city_tags_region_news (region_id, news_id),
  CONSTRAINT fk_news_city_tags_news FOREIGN KEY (news_id) REFERENCES news(id) ON DELETE CASCADE,
  CONSTRAINT fk_news_city_tags_region FOREIGN KEY (region_id) REFERENCES regions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
