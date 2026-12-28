CREATE TABLE IF NOT EXISTS hijri_month_starts (
  hijri_year SMALLINT UNSIGNED NOT NULL,
  hijri_month TINYINT UNSIGNED NOT NULL,
  starts_on DATE NOT NULL,
  updated_by BIGINT UNSIGNED NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (hijri_year, hijri_month),
  UNIQUE KEY uq_hijri_month_starts_date (starts_on),
  CONSTRAINT fk_hijri_month_starts_updated_by FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
