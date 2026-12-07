-- اعلان (Web Push): اشتراک هر دستگاه و ثبت ارسال هر خبر.
-- اشتراک ناشناس است: فقط نشانی سرویس پوش مرورگر، دو کلید رمزنگاری آن، مرکز (شهر) و ترجیح‌های خواننده. شماره یا حساب خواننده در آن نیست.
-- نشانی اشتراک (endpoint) محرمانه است و هیچ‌جا در پاسخ API و لاگ نمی‌آید؛ شناسه‌ی اشتراک هش SHA-256 آن است.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  endpoint_hash CHAR(64) NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh VARCHAR(128) NOT NULL,
  auth VARCHAR(64) NOT NULL,
  city_id BIGINT UNSIGNED NULL,
  scope ENUM('important','all_manual') NOT NULL DEFAULT 'important',
  category_id BIGINT UNSIGNED NULL,
  tag_city_id BIGINT UNSIGNED NULL,
  service VARCHAR(16) NOT NULL,
  ua_family VARCHAR(40) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  last_success_at DATETIME NULL,
  last_failure_at DATETIME NULL,
  failure_count INT UNSIGNED NOT NULL DEFAULT 0,
  disabled_at DATETIME NULL,
  UNIQUE KEY uq_push_subscriptions_endpoint (endpoint_hash),
  KEY idx_push_subscriptions_audience (disabled_at, city_id, scope),
  CONSTRAINT fk_push_subscriptions_city FOREIGN KEY (city_id) REFERENCES regions(id) ON DELETE SET NULL,
  CONSTRAINT fk_push_subscriptions_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
  CONSTRAINT fk_push_subscriptions_tag_city FOREIGN KEY (tag_city_id) REFERENCES regions(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- یک ردیف برای هر خبر: نگهبان «هر خبر فقط یک‌بار اعلان می‌خورد» (ویرایش، انتشار دوباره و راه‌اندازی دوباره سرور هم تکرارش نمی‌کند).
CREATE TABLE IF NOT EXISTS news_push (
  news_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  state ENUM('pending','sending','sent','skipped') NOT NULL DEFAULT 'pending',
  reason VARCHAR(120) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at DATETIME NULL,
  recipients INT UNSIGNED NOT NULL DEFAULT 0,
  delivered INT UNSIGNED NOT NULL DEFAULT 0,
  gone INT UNSIGNED NOT NULL DEFAULT 0,
  failed INT UNSIGNED NOT NULL DEFAULT 0,
  KEY idx_news_push_state (state, created_at),
  CONSTRAINT fk_news_push_news FOREIGN KEY (news_id) REFERENCES news(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- شمار اعلان‌های امروز هر دستگاه (برای سقف روزانه)؛ ردیف‌های روزهای گذشته هر روز پاک می‌شوند.
CREATE TABLE IF NOT EXISTS push_daily_counts (
  subscription_id BIGINT UNSIGNED NOT NULL,
  day DATE NOT NULL,
  sent INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id, day),
  CONSTRAINT fk_push_daily_counts_subscription FOREIGN KEY (subscription_id) REFERENCES push_subscriptions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
