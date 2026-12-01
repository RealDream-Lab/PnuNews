-- «مخاطب» خبر: عمومی (همه) یا فقط همکاران. خبر «فقط همکاران» برای عموم نه دیده می‌شود و نه پیدا؛ همکارِ هر محدوده فقط خبر داخلی
-- مرکز خودش، استان خودش و سازمان مرکزی را می‌بیند (بر پایهٔ منطقهٔ منتشرکننده، origin_region_id). پیش‌فرض: عمومی؛ پس هیچ خبر موجودی تغییر نمی‌کند.
ALTER TABLE news ADD COLUMN IF NOT EXISTS audience ENUM('public','staff') NOT NULL DEFAULT 'public';
ALTER TABLE news ADD KEY IF NOT EXISTS idx_news_audience_status (audience, status, published_at);
