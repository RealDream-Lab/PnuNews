// «همکار»: خواننده‌ای که اجازهٔ دیدن خبرهای داخلی (news.audience = 'staff') را دارد. خبر داخلی را همکارِ یک محدوده فقط از مرکز
// خودش، استان همان مرکز و سازمان مرکزی می‌بیند؛ پس برای هر همکار یک «زنجیرهٔ منطقه» داریم: شهر، استان و کشور (یا از استان به بالا،
// یا فقط کشور). خبر داخلی وقتی دیده می‌شود که منطقهٔ منتشرکننده‌اش (origin_region_id) در این زنجیره باشد.
//
// این تنها جایی است که تصمیم می‌گیرد کسی همکار است یا نه؛ همهٔ خواندن‌های عمومی خبر (فید، دسته‌ها، تک‌خبر، اشتراک‌گذاری، تصویر و
// پیوست) از نتیجهٔ آن استفاده می‌کنند و بدون آن فقط خبر عمومی می‌بینند.

export const AUDIENCES = Object.freeze(['public', 'staff']);

// null: همکار نیست. وگرنه فهرست شناسهٔ منطقه‌ها از خود محل او تا کشور.
export async function colleagueOrigins(pool, reader) {
  if (!reader?.staff) return null; // مرحلهٔ اول: کاربران داشبورد (حساب خوانندهٔ پیوندخورده). فهرست همکاران بعداً اینجا اضافه می‌شود.
  const chain = [];
  let regionId = Number(reader.unit_id);
  for (let step = 0; step < 4 && Number.isSafeInteger(regionId) && regionId > 0; step += 1) {
    const [rows] = await pool.execute('SELECT id, parent_id FROM regions WHERE id = ?', [regionId]);
    if (!rows[0]) break;
    chain.push(Number(rows[0].id));
    regionId = rows[0].parent_id == null ? 0 : Number(rows[0].parent_id);
  }
  return chain.length ? chain : null;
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
