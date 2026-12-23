const required = [
  'PORT',
  'NODE_ENV',
  'PUBLIC_URL',
  'DB_HOST',
  'DB_PORT',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
  'APP_SECRET',
  'UPLOAD_DIR',
];

// Values shipped in .env.dev.example; they are public, so they must never run in production.
const KNOWN_DEV_SECRETS = new Set([
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  'pnu_news_dev_only',
  'root_dev_only',
]);

// ippanel (SMS login codes of the reader accounts). Everything here is optional: without the key the reader accounts simply cannot send
// codes (the main admin sees why), and the rest of the site is not affected. A value that still says CHANGE_ME counts as not set.
export function loadIppanelConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const text = (key) => {
    const value = String(env[key] ?? '').trim();
    return value.includes('CHANGE_ME') ? '' : value;
  };
  const baseUrl = (text('IPPANEL_BASE_URL') || 'https://edge.ippanel.com/v1').replace(/\/+$/, '');
  const localDev = !production && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(baseUrl);
  if (!baseUrl.startsWith('https://') && !localDev) {
    throw new Error('IPPANEL_BASE_URL باید با https:// شروع شود (کلید API در هدر ارسال می‌شود).\nIPPANEL_BASE_URL must start with https://.');
  }
  const dryRun = text('IPPANEL_DRY_RUN') === '1';
  if (dryRun && production) {
    throw new Error('IPPANEL_DRY_RUN=1 فقط برای توسعه است (کد در لاگ چاپ می‌شود و پیامکی نمی‌رود)؛ آن را از .autostart حذف کنید.\nIPPANEL_DRY_RUN=1 is for development only.');
  }
  const fromNumber = text('IPPANEL_FROM_NUMBER');
  if (fromNumber && !/^\+\d{6,15}$/.test(fromNumber)) {
    throw new Error('IPPANEL_FROM_NUMBER باید با قالب بین‌المللی باشد، مثل +983000505.\nIPPANEL_FROM_NUMBER must be in E.164 format.');
  }
  // The name of the variable in the pattern text (a pattern says «%OPT%», not «%code%»); the owner's pattern uses OPT.
  const patternVariable = text('IPPANEL_PATTERN_VARIABLE') || 'OPT';
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,30}$/.test(patternVariable)) {
    throw new Error('IPPANEL_PATTERN_VARIABLE باید فقط حروف انگلیسی، رقم و _ باشد، مثل OPT.\nIPPANEL_PATTERN_VARIABLE must be letters, digits and underscore only.');
  }
  return Object.freeze({ baseUrl, apiKey: text('IPPANEL_API_KEY'), patternCode: text('IPPANEL_PATTERN_CODE'), patternVariable, fromNumber, dryRun });
}

// Web Push (VAPID). Everything here is optional: without the keys push is simply unavailable (the reader hides the button, the rest of the
// site is not affected). Giving only one of the two keys is a mistake and stops the start, so a half-set configuration is never silent.
export function loadPushConfig(env = process.env) {
  const text = (key) => {
    const value = String(env[key] ?? '').trim();
    return value.includes('CHANGE_ME') ? '' : value;
  };
  const publicKey = text('VAPID_PUBLIC_KEY');
  const privateKey = text('VAPID_PRIVATE_KEY');
  if (!publicKey && !privateKey) return Object.freeze({ publicKey: '', privateKey: '', subject: '', proxy: '' });
  if (!publicKey || !privateKey) {
    throw new Error('هر دو متغیر VAPID_PUBLIC_KEY و VAPID_PRIVATE_KEY را بگذارید یا هر دو را بردارید.\nSet both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY, or neither.');
  }
  const decoded = (value) => (/^[A-Za-z0-9_-]+$/.test(value) ? Buffer.from(value, 'base64url') : Buffer.alloc(0));
  const pub = decoded(publicKey);
  if (pub.length !== 65 || pub[0] !== 0x04) {
    throw new Error('VAPID_PUBLIC_KEY معتبر نیست (باید کلید عمومی P-256 به قالب base64url باشد؛ با scripts/generate-vapid-keys.js بسازید).\nVAPID_PUBLIC_KEY is not a valid base64url P-256 public key.');
  }
  if (decoded(privateKey).length !== 32) {
    throw new Error('VAPID_PRIVATE_KEY معتبر نیست (باید ۳۲ بایت به قالب base64url باشد؛ با scripts/generate-vapid-keys.js بسازید).\nVAPID_PRIVATE_KEY is not a valid base64url 32-byte key.');
  }
  const subject = text('VAPID_SUBJECT');
  if (!/^(mailto:[^\s@]+@[^\s@]+\.[^\s@]+|https:\/\/[^\s/]+(\/\S*)?)$/.test(subject)) {
    throw new Error('VAPID_SUBJECT باید یک نشانی mailto: یا https:// معتبر باشد، مثل mailto:webmaster@pnu.ac.ir.\nVAPID_SUBJECT must be a mailto: or https:// address.');
  }
  const proxy = text('PUSH_PROXY');
  if (proxy && !/^https?:\/\/[^\s/]+(:\d+)?\/?$/.test(proxy)) {
    throw new Error('PUSH_PROXY باید مثل http://127.0.0.1:8118 باشد.\nPUSH_PROXY must look like http://127.0.0.1:8118.');
  }
  return Object.freeze({ publicKey, privateKey, subject, proxy });
}

export function loadConfig(env = process.env) {
  const missing = required.filter((key) => !env[key] || env[key].includes('CHANGE_ME'));
  if (missing.length) {
    throw new Error(
      `تنظیمات لازم موجود نیست یا مقدار نمونه دارد: ${missing.join(', ')}\n` +
      `Missing required configuration: ${missing.join(', ')}`,
    );
  }

  const port = Number(env.PORT);
  const dbPort = Number(env.DB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT باید یک عدد معتبر بین ۱ تا ۶۵۵۳۵ باشد.\nPORT must be an integer from 1 to 65535.');
  }
  if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) {
    throw new Error('DB_PORT باید یک عدد معتبر باشد.\nDB_PORT must be a valid port number.');
  }
  if (!/^https?:\/\//.test(env.PUBLIC_URL)) {
    throw new Error('PUBLIC_URL باید با http:// یا https:// شروع شود.\nPUBLIC_URL must use http:// or https://.');
  }
  if (!/^[a-f\d]{64}$/i.test(env.APP_SECRET)) {
    throw new Error('APP_SECRET باید دقیقاً ۶۴ رقم هگزادسیمال باشد.\nAPP_SECRET must be exactly 64 hexadecimal characters.');
  }

  if (env.NODE_ENV === 'production') {
    if (!env.PUBLIC_URL.startsWith('https://')) {
      throw new Error('در حالت production، PUBLIC_URL باید با https:// شروع شود (کوکی‌های نشست فقط روی HTTPS کار می‌کنند).\nPUBLIC_URL must use https:// in production.');
    }
    if (KNOWN_DEV_SECRETS.has(env.APP_SECRET) || KNOWN_DEV_SECRETS.has(env.DB_PASSWORD) || /^(.)\1{63}$/.test(env.APP_SECRET)) {
      throw new Error('APP_SECRET یا DB_PASSWORD مقدار نمونهٔ عمومی یا ضعیف دارد؛ مقدار تصادفی تازه بسازید (مثلاً openssl rand -hex 32).\nAPP_SECRET or DB_PASSWORD is a public sample/weak value; generate a fresh one.');
    }
  }

  return Object.freeze({
    port,
    nodeEnv: env.NODE_ENV,
    publicUrl: env.PUBLIC_URL.replace(/\/$/, ''),
    trustProxy: env.TRUST_PROXY === '1',
    db: Object.freeze({
      host: env.DB_HOST,
      port: dbPort,
      database: env.DB_NAME,
      user: env.DB_USER,
      password: env.DB_PASSWORD,
    }),
    appSecret: env.APP_SECRET,
    ippanel: loadIppanelConfig(env),
    push: loadPushConfig(env),
    uploadDir: env.UPLOAD_DIR,
    geoIpDbPath: String(env.GEOIP_DB_PATH || '/opt/docker/nodejs/workspace/geoip/GeoLite2-City.mmdb').trim(),
    // Host names that may resolve to private addresses for the radio "now playing" request (set by the server operator).
    radioTrustedHosts: Object.freeze(String(env.RADIO_TRUSTED_HOSTS ?? '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean)),
  });
}
