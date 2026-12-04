import { cleanPersonName, normalizeDigits, normalizePhone } from './reader-auth.js';

// فایل CSV فهرست همکاران: «شمارهٔ موبایل، نام، نام خانوادگی، سمت (اختیاری)». سرستون اختیاری است و ترتیب ستون‌ها از روی آن خوانده می‌شود؛
// جداکننده می‌تواند ویرگول، نقطه‌ویرگول، تب یا ویرگول فارسی باشد (اکسل فارسی معمولاً نقطه‌ویرگول می‌گذارد). ارقام فارسی و عربی پذیرفته می‌شود.
export const COLLEAGUE_CSV_MAX_CHARS = 400_000;
export const COLLEAGUE_CSV_MAX_ROWS = 2000;

const HEADER_WORDS = {
  phone: ['شماره', 'شمارهموبایل', 'موبایل', 'تلفن', 'همراه', 'شمارههمراه', 'phone', 'mobile', 'tel'],
  first: ['نام', 'firstname', 'first_name', 'first', 'name', 'givenname'],
  last: ['نامخانوادگی', 'فامیل', 'فامیلی', 'lastname', 'last_name', 'last', 'family', 'surname'],
  position: ['سمت', 'عنوان', 'پست', 'position', 'title', 'role'],
};
// header words compared without spaces, half-spaces, diacritics (the hamza of «شمارهٔ»), tatweel and punctuation
const squash = (cell) => normalizeDigits(cell).toLowerCase().normalize('NFC').replace(/[\u064B-\u065F\u0670\u0640\u200c\s_\-.:]/g, '').replace(/ۀ/g, 'ه');

function detectDelimiter(firstLine) {
  const counts = [',', ';', '\t', '،'].map((delimiter) => [delimiter, firstLine.split(delimiter).length - 1]);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ',';
}

// A small CSV reader (quotes, doubled quotes, line breaks inside quotes) that returns an array of rows of strings.
function readCells(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { cell += '"'; index += 1; } else quoted = false;
      } else cell += char;
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === delimiter) { row.push(cell); cell = ''; }
    else if (char === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (char !== '\r') cell += char;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((cells) => cells.some((value) => value.trim() !== ''));
}

// → { rows: [{ line, phone, first_name, last_name, position }], problems: [{ line, reason }], total }
export function parseColleagueCsv(input) {
  const text = String(input ?? '').replace(/^\uFEFF/, '');
  if (text.length > COLLEAGUE_CSV_MAX_CHARS) return { rows: [], problems: [{ line: 0, reason: 'فایل بزرگ‌تر از حد مجاز است.' }], total: 0 };
  const firstLine = text.split('\n').find((line) => line.trim()) ?? '';
  const cells = readCells(text, detectDelimiter(firstLine));
  if (cells.length === 0) return { rows: [], problems: [{ line: 0, reason: 'فایل خالی است.' }], total: 0 };

  // a header row: the first row has no phone number in it; its words say which column is which
  let columns = { phone: 0, first: 1, last: 2, position: 3 };
  let dataStart = 0;
  if (!cells[0].some((value) => normalizePhone(value))) {
    const mapped = {};
    cells[0].forEach((value, index) => {
      const word = squash(value);
      for (const [key, words] of Object.entries(HEADER_WORDS)) if (mapped[key] === undefined && words.includes(word)) mapped[key] = index;
    });
    if (mapped.phone !== undefined) {
      columns = { phone: mapped.phone, first: mapped.first ?? mapped.phone + 1, last: mapped.last ?? mapped.phone + 2, position: mapped.position ?? -1 };
      dataStart = 1;
    } else if (!cells[0].some((value) => /\d{7,}/.test(normalizeDigits(value)))) {
      // words we do not know but no number in them either: still a header (a mistyped phone has digits, so it stays a data row and is reported)
      dataStart = 1;
    }
  }

  const rows = [];
  const problems = [];
  const seen = new Map();
  const body = cells.slice(dataStart);
  if (body.length > COLLEAGUE_CSV_MAX_ROWS) {
    return { rows: [], problems: [{ line: 0, reason: `بیشتر از ${COLLEAGUE_CSV_MAX_ROWS} ردیف است؛ فایل را به چند بخش تقسیم کنید.` }], total: body.length };
  }
  body.forEach((row, offset) => {
    const line = offset + 1 + dataStart; // as the person sees it in a sheet
    const phone = normalizePhone(row[columns.phone] ?? '');
    if (!phone) { problems.push({ line, reason: 'شمارهٔ موبایل معتبر نیست.' }); return; }
    const first = cleanPersonName(row[columns.first] ?? '');
    if (!first) { problems.push({ line, reason: 'نام معتبر نیست.' }); return; }
    const last = cleanPersonName(row[columns.last] ?? '');
    if (!last) { problems.push({ line, reason: 'نام خانوادگی معتبر نیست.' }); return; }
    if (seen.has(phone)) { problems.push({ line, reason: `این شماره در ردیف ${seen.get(phone)} هم هست.` }); return; }
    seen.set(phone, line);
    const position = columns.position >= 0 ? String(row[columns.position] ?? '').trim().replace(/\s+/g, ' ').slice(0, 120) : '';
    rows.push({ line, phone, first_name: first, last_name: last, position: position || null });
  });
  return { rows, problems, total: body.length };
}
