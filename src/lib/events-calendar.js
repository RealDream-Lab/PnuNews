import eventFile from '../../events.json' with { type: 'json' };

const DAY_MS = 86_400_000;
const TEHRAN = 'Asia/Tehran';
const ISLAMIC_MONTHS = Object.freeze([
  'محرم', 'صفر', 'ربیع‌الاول', 'ربیع‌الثانی', 'جمادی‌الاول', 'جمادی‌الثانی',
  'رجب', 'شعبان', 'رمضان', 'شوال', 'ذی‌القعده', 'ذی‌الحجه',
]);

const GREGORIAN_FORMAT = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
  timeZone: TEHRAN, year: 'numeric', month: 'numeric', day: 'numeric',
});
const PERSIAN_FORMAT = new Intl.DateTimeFormat('en-US-u-ca-persian-nu-latn', {
  timeZone: TEHRAN, year: 'numeric', month: 'numeric', day: 'numeric',
});
const HIJRI_FORMAT = new Intl.DateTimeFormat('en-US-u-ca-islamic-civil-nu-latn', {
  timeZone: TEHRAN, year: 'numeric', month: 'numeric', day: 'numeric',
});
const WEEKDAY_FORMAT = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
  timeZone: TEHRAN, weekday: 'short',
});
const WEEKDAY_NUMBERS = Object.freeze({ Sun: 1, Mon: 2, Tue: 3, Wed: 4, Thu: 5, Fri: 6, Sat: 7 });
const events = eventFile.data;

function dateFromKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new RangeError('Gregorian date must be YYYY-MM-DD.');
  const date = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new RangeError('Gregorian date is invalid.');
  return date;
}

function dateKeyFromParts(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function partsFor(formatter, date) {
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

function dayNumber(dateKey) {
  return Date.parse(`${dateKey}T00:00:00Z`) / DAY_MS;
}

function dateKeyFromDayNumber(value) {
  return new Date(value * DAY_MS).toISOString().slice(0, 10);
}

function addDays(dateKey, amount) {
  return dateKeyFromDayNumber(dayNumber(dateKey) + amount);
}

function nextMonth({ year, month }) {
  return month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
}

function previousMonth({ year, month }) {
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
}

function monthLengthWithFormatter(formatter, year, month, nearDate) {
  let start = null;
  for (let offset = -35; offset <= 35; offset += 1) {
    const candidate = addDays(nearDate, offset);
    const parts = partsFor(formatter, dateFromKey(candidate));
    if (parts.year === year && parts.month === month && parts.day === 1) {
      start = candidate;
      break;
    }
  }
  if (!start) throw new RangeError(`Could not find the start of calendar month ${year}-${month}.`);
  for (let length = 1; length <= 35; length += 1) {
    const parts = partsFor(formatter, dateFromKey(addDays(start, length)));
    if (parts.year !== year || parts.month !== month) return length;
  }
  throw new RangeError(`Could not find the end of calendar month ${year}-${month}.`);
}

function validatedMonthStarts(monthStarts) {
  if (!Array.isArray(monthStarts)) throw new TypeError('Hijri month starts must be an array.');
  return monthStarts.map((row) => {
    const year = Number(row.hijri_year ?? row.year);
    const month = Number(row.hijri_month ?? row.month);
    const startsOn = row.starts_on ?? row.startsOn;
    if (!Number.isInteger(year) || year < 1 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12) {
      throw new RangeError('Hijri month start has an invalid year or month.');
    }
    dateFromKey(startsOn);
    return { year, month, startsOn };
  }).sort((a, b) => a.startsOn.localeCompare(b.startsOn));
}

function hijriPartsForDateKey(dateKey, monthStarts) {
  const baseline = partsFor(HIJRI_FORMAT, dateFromKey(dateKey));
  const starts = validatedMonthStarts(monthStarts);
  let previous = null;
  let following = null;
  for (const row of starts) {
    if (row.startsOn <= dateKey) previous = row;
    else { following = row; break; }
  }

  if (previous) {
    const offset = dayNumber(dateKey) - dayNumber(previous.startsOn);
    const expectedFollowing = nextMonth(previous);
    const followingIsNext = following && following.year === expectedFollowing.year && following.month === expectedFollowing.month;
    const estimatedLength = monthLengthWithFormatter(HIJRI_FORMAT, previous.year, previous.month, previous.startsOn);
    const monthLength = followingIsNext ? dayNumber(following.startsOn) - dayNumber(previous.startsOn) : estimatedLength;
    if (offset >= 0 && offset < monthLength && offset < 30) {
      return { year: previous.year, month: previous.month, day: offset + 1, monthLength };
    }
  }

  return { ...baseline, monthLength: monthLengthWithFormatter(HIJRI_FORMAT, baseline.year, baseline.month, dateKey) };
}

function expectedHijriMonthStart(target, starts, today) {
  const previous = previousMonth(target);
  const confirmedPrevious = starts.find((row) => row.year === previous.year && row.month === previous.month);
  if (confirmedPrevious) {
    const length = monthLengthWithFormatter(HIJRI_FORMAT, previous.year, previous.month, confirmedPrevious.startsOn);
    return addDays(confirmedPrevious.startsOn, length);
  }
  for (let offset = -35; offset <= 35; offset += 1) {
    const candidate = addDays(today, offset);
    const parts = partsFor(HIJRI_FORMAT, dateFromKey(candidate));
    if (parts.year === target.year && parts.month === target.month && parts.day === 1) return candidate;
  }
  throw new RangeError('Could not find the expected start of the Hijri month.');
}

function hasValidAdjacentMonthLengths(date, target, starts) {
  const previousTarget = previousMonth(target);
  const previous = starts.find((row) => row.year === previousTarget.year && row.month === previousTarget.month);
  if (previous) {
    const length = dayNumber(date) - dayNumber(previous.startsOn);
    if (length < 29 || length > 30) return false;
  }
  const followingMonth = nextMonth(target);
  const following = starts.find((row) => row.year === followingMonth.year && row.month === followingMonth.month);
  if (following) {
    const length = dayNumber(following.startsOn) - dayNumber(date);
    if (length < 29 || length > 30) return false;
  }
  return true;
}

function infoForCalendar(calendar, now, dateKey, hijriStarts) {
  const formatter = calendar === 'Persian'
    ? PERSIAN_FORMAT
    : calendar === 'Hijri'
      ? HIJRI_FORMAT
      : GREGORIAN_FORMAT;
  const parts = calendar === 'Hijri'
    ? hijriPartsForDateKey(dateKey, hijriStarts)
    : partsFor(formatter, now);
  const monthLength = calendar === 'Gregorian'
    ? new Date(Date.UTC(parts.year, parts.month, 0)).getUTCDate()
    : calendar === 'Hijri'
      ? parts.monthLength
      : monthLengthWithFormatter(formatter, parts.year, parts.month, dateKey);
  const weekdayLabel = WEEKDAY_FORMAT.format(now);
  return { ...parts, monthLength, weekday: WEEKDAY_NUMBERS[weekdayLabel] };
}

function eventIsOnDate(event, calendars, dateKey) {
  const calendar = calendars[event.calendar];
  if (!calendar) throw new Error(`Unsupported calendar "${event.calendar}" in events.json.`);
  const persianYear = calendars.Persian.year;
  if (event.metadata?.beginningPersianYear != null && persianYear < event.metadata.beginningPersianYear) return false;
  if (event.metadata?.endingPersianYear != null && persianYear > event.metadata.endingPersianYear) return false;

  if (event.rule === 'simple') {
    return calendar.month === event.month && (event.year == null || calendar.year === event.year)
      && calendar.day >= event.day && calendar.day <= (event.endDay ?? event.day);
  }
  if (event.rule === 'single event') {
    return calendar.year === event.year && calendar.month === event.month && calendar.day === event.day;
  }
  if (event.rule === 'end of month') {
    return calendar.month === event.month && calendar.day === calendar.monthLength;
  }
  if (event.rule === 'nth weekday of month') {
    if (calendar.month !== event.month) return false;
    const firstDayWeekday = WEEKDAY_NUMBERS[WEEKDAY_FORMAT.format(dateFromKey(dateKey))] - ((calendar.day - 1) % 7);
    const normalizedFirstDay = ((firstDayWeekday - 1 + 7) % 7) + 1;
    const candidateDay = 1 + ((event.weekday - normalizedFirstDay + 7) % 7) + 7 * (event.nth - 1);
    return candidateDay <= calendar.monthLength && calendar.day === candidateDay;
  }
  if (event.rule === 'last weekday of month') {
    if (calendar.month !== event.month) return false;
    const lastDateKey = addDays(dateKey, calendar.monthLength - calendar.day);
    const lastWeekdayLabel = WEEKDAY_FORMAT.format(dateFromKey(lastDateKey));
    const lastWeekday = WEEKDAY_NUMBERS[lastWeekdayLabel];
    const candidateDay = calendar.monthLength - ((lastWeekday - event.weekday + 7) % 7) + (event.offset ?? 0);
    return calendar.day === candidateDay;
  }
  if (event.rule === 'nth day from') {
    const gregorian = calendars.Gregorian;
    const ordinal = dayNumber(dateKey) - dayNumber(dateKeyFromParts(gregorian.year, 1, 1)) + 1;
    return ordinal === event.nth;
  }
  throw new Error(`Unsupported event rule "${event.rule}" in events.json.`);
}

export function tehranDateKey(value = Date.now()) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new RangeError('Timestamp is invalid.');
  const parts = partsFor(GREGORIAN_FORMAT, date);
  return dateKeyFromParts(parts.year, parts.month, parts.day);
}

export function eventsForDate(value = Date.now(), monthStarts = [], eventRows = events) {
  const now = value instanceof Date ? value : typeof value === 'string' ? dateFromKey(value) : new Date(value);
  if (!Number.isFinite(now.getTime())) throw new RangeError('Timestamp is invalid.');
  const dateKey = tehranDateKey(now);
  const calendars = {
    Gregorian: infoForCalendar('Gregorian', now, dateKey, monthStarts),
    Persian: infoForCalendar('Persian', now, dateKey, monthStarts),
    Hijri: infoForCalendar('Hijri', now, dateKey, monthStarts),
  };
  return eventRows.filter((event) => event.type !== 'Afghanistan' && eventIsOnDate(event, calendars, dateKey));
}

export function hijriMonthStartSetup(value = Date.now(), monthStarts = []) {
  const now = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(now.getTime())) throw new RangeError('Timestamp is invalid.');
  const today = tehranDateKey(now);
  const starts = validatedMonthStarts(monthStarts);
  const current = hijriPartsForDateKey(today, starts);
  const currentIsSaved = starts.some((row) => row.year === current.year && row.month === current.month);
  const chooseNext = current.day >= 28 || (currentIsSaved && current.day > 3);
  const target = chooseNext ? nextMonth(current) : { year: current.year, month: current.month };
  const expectedDate = expectedHijriMonthStart(target, starts, today);
  const saved = starts.find((row) => row.year === target.year && row.month === target.month);
  const candidateDates = [-1, 0, 1]
    .map((offset) => addDays(expectedDate, offset))
    .filter((date) => hasValidAdjacentMonthLengths(date, target, starts));
  if (!candidateDates.length) throw new RangeError('تاریخ‌های ثبت‌شده برای ماه‌های مجاور با طول این ماه سازگار نیستند.');
  return {
    hijri_year: target.year,
    hijri_month: target.month,
    hijri_month_name: ISLAMIC_MONTHS[target.month - 1],
    expected_start: expectedDate,
    candidate_dates: candidateDates,
    starts_on: saved?.startsOn ?? null,
  };
}

export function isAllowedHijriMonthStart(value, setup) {
  if (!setup || !setup.candidate_dates.includes(value)) return false;
  try {
    dateFromKey(value);
    return true;
  } catch {
    return false;
  }
}
