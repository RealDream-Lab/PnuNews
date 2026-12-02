// «همکار»: خواننده‌ای که اجازهٔ دیدن خبرهای داخلی (news.audience = 'staff') را دارد. خبر داخلی را همکارِ یک محدوده فقط از مرکز
// خودش، استان همان مرکز و سازمان مرکزی می‌بیند؛ پس برای هر همکار یک «زنجیرهٔ منطقه» داریم: شهر، استان و کشور (یا از استان به بالا،
// یا فقط کشور). خبر داخلی وقتی دیده می‌شود که منطقهٔ منتشرکننده‌اش (origin_region_id) در این زنجیره باشد.
//
// این تنها جایی است که تصمیم می‌گیرد کسی همکار است یا نه؛ همهٔ خواندن‌های عمومی خبر (فید، دسته‌ها، تک‌خبر، اشتراک‌گذاری، تصویر و
// پیوست) از نتیجهٔ آن استفاده می‌کنند و بدون آن فقط خبر عمومی می‌بینند.

export const AUDIENCES = Object.freeze(['public', 'staff']);

// زنجیرهٔ منطقه از یک محل تا کشور: [شهر، استان، کشور]، [استان، کشور] یا [کشور]. null اگر محل شناخته نشود.
export async function regionChain(pool, startId) {
  const chain = [];
  let regionId = Number(startId);
  for (let step = 0; step < 4 && Number.isSafeInteger(regionId) && regionId > 0; step += 1) {
    const [rows] = await pool.execute('SELECT id, parent_id FROM regions WHERE id = ?', [regionId]);
    if (!rows[0]) break;
    chain.push(Number(rows[0].id));
    regionId = rows[0].parent_id == null ? 0 : Number(rows[0].parent_id);
  }
  return chain.length ? chain : null;
}

// ردیف فهرست همکاران برای یک شماره (یا null).
export async function memberRecord(pool, phone) {
  if (!phone) return null;
  const [rows] = await pool.execute('SELECT id, phone, first_name, last_name, position, region_id, status FROM colleague_members WHERE phone = ? LIMIT 1', [phone]);
  return rows[0] ?? null;
}

// null: همکار نیست. وگرنه فهرست شناسهٔ منطقه‌ها از خود محل او تا کشور. همکار کسی است که
//  - کاربر داشبورد است (حساب خوانندهٔ پیوندخورده؛ محلش محل کارش است)، یا
//  - شمارهٔ او در فهرست همکاران (colleague_members) با وضعیت «فعال» است (ترک‌کرده و اخراج‌شده نیست).
export async function colleagueOrigins(pool, reader) {
  if (!reader) return null;
  if (reader.staff) return regionChain(pool, reader.unit_id);
  if (!reader.phone) return null;
  const member = await memberRecord(pool, reader.phone);
  return member?.status === 'active' ? regionChain(pool, member.region_id) : null;
}

// محل‌هایی که یک مدیر می‌تواند فهرست همکارانشان را مدیریت کند: مدیر ارشد همه، مدیر استان استان خودش و مراکزش، مدیر مرکز مرکز خودش،
// روابط عمومی سازمان مرکزی کشور. کاربر حوزه هیچ.
export async function manageableRegions(pool, user) {
  const [rows] = await pool.execute('SELECT id, name, type, parent_id FROM regions ORDER BY FIELD(type, \'country\', \'province\', \'city\'), sort_order, name');
  const all = rows.map((row) => ({ id: Number(row.id), name: row.name, type: row.type, parent_id: row.parent_id == null ? null : Number(row.parent_id) }));
  const own = Number(user.region_id);
  if (user.role === 'super_admin') return all;
  if (user.role === 'country_admin') return all.filter((region) => region.id === own);
  if (user.role === 'province_admin') return all.filter((region) => region.id === own || region.parent_id === own);
  if (user.role === 'city_admin') return all.filter((region) => region.id === own);
  return [];
}

// بخش SQL «این خبر برای این بیننده دیده می‌شود» (بدون شرط‌های وضعیت و زمان). برای غیرهمکار فقط خبر عمومی با مقصد؛ برای همکار، خبر
// داخلیِ منطقه‌های زنجیره‌اش هم اضافه می‌شود. publicTargetSql شرط مقصدِ خبر عمومی است (هر درخواست شرط خودش را دارد).
export function audienceVisibility(origins, publicTargetSql, publicValues = [], { staffExtraSql = '', staffExtraValues = [] } = {}) {
  const publicBranch = `(n.audience = 'public' AND ${publicTargetSql})`;
  if (!origins?.length) return { sql: publicBranch, values: [...publicValues] };
  const marks = origins.map(() => '?').join(', ');
  return {
    sql: `(${publicBranch} OR (n.audience = 'staff' AND n.origin_region_id IN (${marks})${staffExtraSql ? ` AND ${staffExtraSql}` : ''}))`,
    values: [...publicValues, ...origins, ...staffExtraValues],
  };
}
