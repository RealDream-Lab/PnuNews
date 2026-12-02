-- فهرست همکاران (کانال اختصاصی): شمارهٔ موبایل، نام و نام خانوادگی و «محل» (مرکز، استان یا سازمان مرکزی) که مدیر همان محل بارگذاری می‌کند.
-- هر شماره فقط یک ردیف دارد (یعنی فقط در یک محل). وضعیت:
--   active  : عضو است؛ با ورود با شمارهٔ خودش خودکار همکار می‌شود.
--   left    : خودش کانال را ترک کرده؛ خودکار برنمی‌گردد، ولی خودش می‌تواند دوباره بپیوندد.
--   removed : مدیر اخراجش کرده؛ فقط مدیر همان محل یا مدیر ارشد می‌تواند برگرداند.
CREATE TABLE IF NOT EXISTS colleague_members (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone VARCHAR(16) NOT NULL,
  first_name VARCHAR(80) NOT NULL,
  last_name VARCHAR(80) NOT NULL,
  position VARCHAR(120) NULL,
  region_id BIGINT UNSIGNED NOT NULL,
  status ENUM('active','left','removed') NOT NULL DEFAULT 'active',
  added_by BIGINT UNSIGNED NULL,
  status_changed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_colleague_phone (phone),
  KEY idx_colleague_region (region_id, status),
  CONSTRAINT fk_colleague_region FOREIGN KEY (region_id) REFERENCES regions(id) ON DELETE CASCADE,
  CONSTRAINT fk_colleague_added_by FOREIGN KEY (added_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- درخواست همکاری کسی که در فهرست نیست: مدیر محل انتخاب‌شده تأیید یا رد می‌کند. تا تأیید، او فقط یک خوانندهٔ عادی است.
CREATE TABLE IF NOT EXISTS colleague_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone VARCHAR(16) NOT NULL,
  first_name VARCHAR(80) NOT NULL,
  last_name VARCHAR(80) NOT NULL,
  position VARCHAR(120) NULL,
  region_id BIGINT UNSIGNED NOT NULL,
  status ENUM('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
  reason VARCHAR(200) NULL,
  decided_by BIGINT UNSIGNED NULL,
  decided_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_colleague_request_phone (phone, status, created_at),
  KEY idx_colleague_request_region (region_id, status),
  CONSTRAINT fk_colleague_request_region FOREIGN KEY (region_id) REFERENCES regions(id) ON DELETE CASCADE,
  CONSTRAINT fk_colleague_request_decider FOREIGN KEY (decided_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
