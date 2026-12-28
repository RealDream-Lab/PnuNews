# معماری

PnuNews یک برنامهٔ ESM مبتنی بر Node.js 24، Express 5 و MariaDB است؛ فایل‌های ثابت بدون مرحلهٔ build سرو می‌شوند. نقطهٔ ورود تولید `server.js` است؛ پیکربندی از متغیرهای محیطی خوانده می‌شود (`src/config.js`) و مهاجرت‌ها (`migrations/`) پیش از پذیرش درخواست اجرا می‌شوند. تصمیم‌ها و دلیل‌هایشان در [`DECISIONS.md`](DECISIONS.md) و راه‌اندازی در [`OPERATIONS.md`](OPERATIONS.md) است.

## ساختار

| مسیر | چه |
|---|---|
| `src/app.js` | ساخت برنامه: هدرها و CSP، محافظ CSRF، مسیرها، مدیریت خطا (بدون مقدار حساس در لاگ) |
| `src/routes/` | `public` (خواننده)، `auth` و `admin` (مدیران)، `reader-auth` و `reader-bookmarks` (حساب خوانندگان)، `readers-admin` (بخش مدیر ارشد) |
| `src/lib/` | منطق بدون وابستگی به HTTP: `ippanel`، `reader-auth`، `reader-session`، `sms-budget`، `bookmark-merge`، `reader-settings`، `log-redact` |
| `public/reader` + `public/shared` | خواننده و ماژول‌های مشترک؛ نام فایل‌ها نسخه دارند و `npm run bump` همه را با هم عوض می‌کند |
| `public/dashboard` | پنل مدیریت |
| `test/` | آزمون‌های `node:test`؛ هر فایل تازه باید در اسکریپت `test` در `package.json` ثبت شود |

## حساب خوانندگان

سامانه‌ای **جدا** از کاربران مدیریتی است (جدول، کوکی و نشست جدا؛ نقش‌ها و ۲FA مدیران را نمی‌بیند).

- **داده:** `reader_users`، `reader_sessions`، `reader_otps`، `reader_bookmarks`، `sms_log` (مهاجرت `2026112001`). تنظیم‌ها در جدول `settings` (`reader_signup_enabled`، `sms_cost_rial`، `sms_min_remaining`، `sms_daily_cap`) و مقدار پیش‌فرضشان در کد.
- **ورود:** `POST /api/reader/auth/request-code` ← کد ۶ رقمی (HMAC وابسته به شماره، ۳ دقیقه، ۵ تلاش) با ippanel ← `verify` (شمارهٔ شناخته: نشست؛ شمارهٔ تازه: توکن امضاشدهٔ ۱۰ دقیقه‌ای) ← `signup`. نشست ۹۰ روزه، کوکی `httpOnly` و فقط هش توکن در دیتابیس.
- **بودجه (`sms-budget`):** پیش از هر ارسال سقف ۲۴ ساعت و اعتبار (کش ۵ دقیقه) بررسی می‌شود؛ اعتبار کم یا ۵ شکست در ۱۰ دقیقه ثبت‌نام را خودکار خاموش می‌کند. خاموش بودن فقط ورود و ثبت‌نام جدید را می‌بندد.
- **نشانک و همگام‌سازی:** خواننده نشانک را همیشه اول در `localStorage` می‌نویسد (`bookmarks`)؛ با ورود، `bookmark-sync` همهٔ رکوردها (با علامت حذف) را به `POST /api/reader/bookmarks/sync` می‌فرستد و پاسخ ادغام‌شده (آخرین تغییر برنده؛ تابع خالص `bookmark-merge`) را می‌پذیرد. خودکار: پس از تغییر، با برگشت اینترنت یا توجه، و هر ۲ دقیقه.
- **پنل:** `/api/admin/readers/*` فقط مدیر ارشد (`settings`، `sms-status`، `users`)؛ فهرست کاربران قابل ویرایش (`PATCH /users/:id`: نام، نام خانوادگی، دانشجو و شمارهٔ دانشجویی، مرکز؛ شمارهٔ موبایل ثابت است) و حذف (`DELETE /users/:id`) است، آن هم فقط برای مدیر ارشد.

## اعلان (Web Push)

اشتراک **ناشناس و مخصوص دستگاه** است (نه حساب خواننده): نشانی سرویس پوش مرورگر، دو کلید رمزنگاری، مرکز (شهر) و ترجیح‌ها (نوع خبر، دستهٔ اختیاری، شهر تگ اختیاری هم‌استانی).

- **داده (مهاجرت `2026120801`):** `push_subscriptions` (شناسه = هش SHA-256 نشانی؛ خود نشانی محرمانه است و هیچ‌جا در پاسخ یا لاگ نمی‌آید)، `news_push` (نگهبان «هر خبر یک‌بار»)، `push_daily_counts` (سقف روزانهٔ هر دستگاه). تنظیم‌ها در جدول `settings` با کلیدهای `push_*` و پیش‌فرض در `src/lib/push-settings.js`؛ پیش‌فرض **خاموش**.
- **کد:** منطق بدون express در `src/push/api.js` و اعتبارسنجی در `src/push/subscriptions.js`؛ `src/routes/push.js` فقط سیم‌کشی و سقف نرخ است. مسیرها: `GET /api/public/push/config`، `POST /subscribe`، `PATCH /preferences`، `POST /unsubscribe` (زیر `/api/public/push`، پیش از روتر عمومی).
- **امنیت:** نشانی اشتراک فقط وقتی پذیرفته می‌شود که `https` و بدون نام‌کاربری، پورت و اتصال به‌جز دامنهٔ واقعی سرویس‌های پوش (`fcm.googleapis.com`، `push.services.mozilla.com`، `push.apple.com`، `notify.windows.com`) باشد؛ چون سرور بعداً به همین نشانی POST می‌زند (SSRF). کلیدها باید P-256 معتبر باشند. مرکز باید شهر دیده‌شونده، دسته فعال و شهر تگ هم‌استانی همان مرکز باشد.
- **ارسال:** `src/push/sender.js` یک پیام را با `web-push` (تنبل بارگذاری‌شده) می‌فرستد و فقط کد وضعیت، «مرده بودن» (۴۰۴/۴۱۰) و دلیل پاک‌سازی‌شده برمی‌گرداند. `src/push/test-send.js` + `src/routes/push-admin.js` اعلان آزمایشیِ مدیر ارشد را می‌سازند (زیر `/api/admin/push`).
- **تجمیع اعلان‌ها (`public/sw.js`):** اعلان تازه‌ای که اعلان‌های دیده‌نشده‌ٔ قبلی دارد، همه را در یک اعلان «N خبر تازه» با برچسب `pnu-digest` جمع می‌کند (هر اعلان خبرش را در `data.items` دارد تا ادغام شود). کلیک روی هر اعلان، چه تکی و چه تجمیعی، همیشه ریشهٔ سایت (`/`) را باز می‌کند؛ شناسهٔ خبر فقط برای تجمیع نگه داشته می‌شود. نشان کوچک اعلان برای شمار ۱ تا ۹ و `۹+` از PNGهای شفافِ ازپیش‌رندرشده با فونت `Vazirmatn-Bold.v1.woff2` استفاده می‌کند؛ سیستم‌عامل رنگِ شکل سفید را برای زمینهٔ روشن یا تیره تنظیم می‌کند. این PNGها با `node scripts/generate-push-badges.js` و ImageMagick تولید می‌شوند؛ فونت در زمان اجرای اعلان بارگیری نمی‌شود. تصویر بزرگ اعلان `pnu-notification-icon.v7.png` با پس‌زمینهٔ روشن و مات است تا پیکسل‌های شفاف روی اعلان روشن سیاه دیده نشوند. مجموعهٔ آیکون‌های نصب نیز آیکون تک‌رنگ `pnu-monochrome-512.v6.png` دارد.
- **سمت خواننده:** سطر تنظیمات و منطق در `public/reader/app.*.js` و ماژول تنبل `public/shared/push.*.js` (محیط، روشن/خاموش، ترجیح‌ها)؛ در `public/sw.js` رویدادهای `push`، `notificationclick` و `pushsubscriptionchange` (انتخاب خواننده در کش `pnunews-push-v1`).
- **موتور ارسال:** `src/push/engine.js` (قواعد: صف، ساعت سکوت، سقف، تلاش دوباره، توقف)، `src/push/decide.js` (کدام خبر اعلان می‌شود و متن اعلان)، `src/push/schedule.js` (ساعت و روز تهران)، `src/push/store.js` (همهٔ SQL موتور). در `server.js` پس از زمان‌بند راه می‌افتد (`createPushEngine`) و به `news.published` گوش می‌دهد؛ هر ۲۰ ثانیه هم صف را می‌خواند. ستون `news.push_requested` (مهاجرت `2026120901`) تیک «ارسال اعلان» است.
- **پنل:** `src/push/admin-api.js` (تنظیمات، وضعیت) با مسیرهای `GET/PUT /api/admin/push/settings` و `GET /api/admin/push/status` در `src/routes/push-admin.js`؛ صفحهٔ «اعلان‌ها» و تیک «ارسال اعلان» در `public/dashboard/` و مسیر `POST /api/admin/news/:id/push`. `GET /api/admin/news/:id` اطلاعات `push` (وضعیت ارسال همان خبر) هم برمی‌گرداند.
- **پیکربندی:** `VAPID_PUBLIC_KEY`، `VAPID_PRIVATE_KEY`، `VAPID_SUBJECT`، اختیاری `PUSH_PROXY` (`loadPushConfig`)؛ ساخت کلید با `scripts/generate-vapid-keys.js` (فقط `node:crypto`).
- **خبرهای خودکار پورتال (اصلاح نسخهٔ ۰.۱.۱۹۷):** رویداد `news.published` خبر واردشده را به صف می‌رساند. `push_include_automatic` پیش‌فرض روشن است و مهاجرت `2026121701` آن را برای نصب‌های فعلی روشن می‌کند؛ این خبرها مستقل از فیلتر خبرهای دستی اعلان می‌شوند. گزینهٔ کلی `push_enabled`، کلیدهای VAPID، سن خبر، ساعت سکوت و سقف روزانه همچنان محدودکننده‌اند.
- **عکس جلد خبر پورتال:** ابتدا تصویر فهرست و سپس تصویرهای `og:image`/Twitter و تصویرهای lazy-load مقاله (فقط HTTPS زیر `pnu.ac.ir`) بررسی می‌شوند؛ تصویر موفق به attachment محلی WebP تبدیل می‌شود. فید عمومی فقط attachment محلی یا جلد پیش‌فرض محلی را ارائه می‌کند. ابزار `scripts/localize-portal-covers.js` همین fallback را برای خبرهای قدیمی هم انجام می‌دهد.

## خواننده در مرورگر

شروع با `index.html` + `theme` + `app` + `styles`؛ از ماژول‌های مشترک فقط `dock`، `live-plan`، `quick-search`، `network-error` و `bookmarks` ایستا import می‌شوند. این‌ها **تنبل** بارگذاری می‌شوند: `reader-account` و `digits` (با اولین ضربه روی دکمهٔ حساب)، `bookmark-sync` (فقط برای وارد شده)، `inline-edit` (فقط برای مدیران)، `prayer-card`، `build-date`. CSP اجازهٔ `style=""` درون‌خطی نمی‌دهد، پس هیچ قالبی از آن استفاده نمی‌کند.

## امنیت در یک نگاه

CSRF: هر درخواست تغییردهنده باید JSON و هم‌مبدأ باشد. کوکی خواننده `httpOnly`، `SameSite=Lax`، در تولید `Secure` با پیشوند `__Host-`. سقف‌ها: ۶۰ ثانیه، ۵ کد در ساعت برای هر شماره، ۳۰ برای هر نشانی IP، ۳۰۰ پیامک در ۲۴ ساعت. پاسخ درخواست کد برای شمارهٔ دارای حساب و بدون حساب یکسان است. هر ورودی پیش از رسیدن به دیتابیس بررسی می‌شود؛ مقدارها همیشه پارامتر SQL‌اند. کد، کلید ippanel، توکن‌ها و شماره‌ها در لاگ و پاسخ‌های عمومی نمی‌آیند (آزمون `reader-security`).
