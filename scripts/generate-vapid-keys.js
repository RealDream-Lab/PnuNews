// Prints a new VAPID key pair (Web Push) and the lines to paste into .autostart (server) and .env.dev (Mac).
// It uses only node:crypto, so it works before any dependency is installed. Keep the private key secret: never commit it.
import { generateKeyPairSync } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pub = publicKey.export({ format: 'jwk' });
const priv = privateKey.export({ format: 'jwk' });
const uncompressedPoint = Buffer.concat([Buffer.from([0x04]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url')]);

console.log('# کلیدهای VAPID را در .autostart (سرور) و .env.dev (مک) بگذارید؛ VAPID_PRIVATE_KEY را هیچ‌جا منتشر یا کامیت نکنید.');
console.log(`VAPID_PUBLIC_KEY=${uncompressedPoint.toString('base64url')}`);
console.log(`VAPID_PRIVATE_KEY=${priv.d}`);
console.log('VAPID_SUBJECT=mailto:webmaster@pnu.ac.ir');
console.log('# اختیاری، فقط اگر ارسال مستقیم از سرور به سرویس‌های پوش ممکن نبود: PUSH_PROXY=http://127.0.0.1:8118');
