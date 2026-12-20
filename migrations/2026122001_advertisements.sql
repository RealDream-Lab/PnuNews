ALTER TABLE users MODIFY role ENUM('super_admin','country_admin','province_admin','city_admin','domain_user','advertising_manager') NOT NULL;

CREATE TABLE IF NOT EXISTS advertisements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(240) NOT NULL,
  summary VARCHAR(300) NOT NULL DEFAULT '',
  advertiser_name VARCHAR(160) NOT NULL,
  target_url VARCHAR(2048) NOT NULL,
  starts_at DATETIME NOT NULL,
  ends_at DATETIME NOT NULL,
  weight SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  active TINYINT(1) NOT NULL DEFAULT 1,
  cover_stored_name VARCHAR(255) NULL,
  cover_size_bytes BIGINT UNSIGNED NULL,
  cover_width INT UNSIGNED NULL,
  cover_height INT UNSIGNED NULL,
  cover_dominant_color CHAR(7) NULL,
  impressions BIGINT UNSIGNED NOT NULL DEFAULT 0,
  clicks BIGINT UNSIGNED NOT NULL DEFAULT 0,
  created_by BIGINT UNSIGNED NOT NULL,
  updated_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_advertisements_eligibility (active, starts_at, ends_at, id),
  KEY idx_advertisements_created_by (created_by),
  CONSTRAINT fk_advertisements_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT fk_advertisements_updated_by FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS advertisement_targets (
  advertisement_id BIGINT UNSIGNED NOT NULL,
  region_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (advertisement_id, region_id),
  KEY idx_advertisement_targets_region (region_id, advertisement_id),
  CONSTRAINT fk_advertisement_targets_ad FOREIGN KEY (advertisement_id) REFERENCES advertisements(id) ON DELETE CASCADE,
  CONSTRAINT fk_advertisement_targets_region FOREIGN KEY (region_id) REFERENCES regions(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS advertisement_impressions (
  advertisement_id BIGINT UNSIGNED NOT NULL,
  session_hash BINARY(32) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (advertisement_id, session_hash),
  KEY idx_advertisement_impressions_created (created_at),
  CONSTRAINT fk_advertisement_impressions_ad FOREIGN KEY (advertisement_id) REFERENCES advertisements(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
