import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import { createPublicRouter } from "../src/routes/public.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { hashToken } from "../src/auth/sessions.js";
import {
  eventsForDate,
  hijriMonthStartSetup,
  isAllowedHijriMonthStart,
  tehranDateKey,
} from "../src/lib/events-calendar.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, "utf8")).version;
const app = readFileSync(`${root}public/reader/app.v${version}.js`, "utf8");
const css = readFileSync(`${root}public/reader/styles.v${version}.css`, "utf8");
const dock = readFileSync(`${root}public/shared/dock.v${version}.js`, "utf8");
const calendar = app.slice(
  app.indexOf("// ---------- Calendar card"),
  app.indexOf("function openPrayerGate()"),
);

test("the server tells its time, uncached, and nothing else", async () => {
  const clock = { now: Date.UTC(2026, 4, 16, 8, 30) };
  const site = express();
  site.use(
    createPublicRouter({
      pool: { query: async () => [[], []], execute: async () => [[], []] },
      config: { publicUrl: "https://news.example.ir" },
      events: new EventEmitter(),
      staticAssets: null,
      clock: () => clock.now,
    }),
  );
  const server = http.createServer(site);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const answer = await new Promise((resolve, reject) =>
      http
        .get(
          {
            host: "127.0.0.1",
            port: server.address().port,
            path: "/api/public/time",
          },
          (res) => {
            let text = "";
            res.on("data", (chunk) => {
              text += chunk;
            });
            res.on("end", () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                json: JSON.parse(text),
              }),
            );
          },
        )
        .on("error", reject),
    );
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, { now: clock.now });
    assert.equal(answer.headers["cache-control"], "no-store");
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("the three lines: weekday, Jalali date like «۲۶ اردیبهشت ۱۴۰۵», and the hour, minute and second in Iran, whatever the phone's zone", () => {
  const formats = new Function(
    `${calendar.slice(calendar.indexOf("const WEEKDAY_FORMAT"), calendar.indexOf("let serverOffset"))}\nreturn { WEEKDAY_FORMAT, JALALI_FORMAT, CLOCK_FORMAT };`,
  )();
  const instant = new Date(Date.UTC(2026, 4, 16, 8, 30)); // 12:00 in Tehran, a Saturday
  assert.equal(formats.WEEKDAY_FORMAT.format(instant), "شنبه");
  assert.equal(formats.JALALI_FORMAT.format(instant), "۲۶ اردیبهشت ۱۴۰۵");
  assert.equal(formats.CLOCK_FORMAT.format(instant), "۱۲:۰۰:۰۰");
  const lateEvening = new Date(Date.UTC(2026, 4, 16, 21, 15)); // already the next day in Tehran
  assert.equal(formats.JALALI_FORMAT.format(lateEvening), "۲۷ اردیبهشت ۱۴۰۵");
  assert.equal(formats.WEEKDAY_FORMAT.format(lateEvening), "یکشنبه");
  assert.equal(
    (calendar.match(/timeZone:\s*["']Asia\/Tehran["']/g) ?? []).length,
    3,
    "all three in Tehran time",
  );
});

test("the card shows the server's time: hidden until the server has answered, repainted on the minute, re-asked when the page comes back", () => {
  assert.match(calendar, /let serverOffset = null;/);
  assert.match(calendar, /if \(serverOffset === null\) return false;/);
  assert.match(
    calendar,
    /const now = new Date\(serverNow\(\)\);/,
    "never the phone's own clock directly",
  );
  assert.ok(
    !/new Date\(\)|Date\.now\(\)\)\s*;?\s*\n\s*calendarNode/.test(
      calendar.replace(/const serverNow = .*\n/, ""),
    ),
    "no other reading of the phone clock for the card",
  );
  assert.match(
    calendar,
    /second:\s*["']2-digit["']/,
    "the visible clock includes seconds",
  );
  assert.match(
    calendar,
    /clock\.textContent = CLOCK_FORMAT\.format\(tickNow\)/,
    "the one-second tick updates only the clock text",
  );
  assert.match(
    calendar,
    /tickNow\.getSeconds\(\) === 0/,
    "date and prayer cards refresh at the minute boundary",
  );
  assert.match(
    calendar,
    /if \(document\.hidden\) return;/,
    "the timer stops in the background",
  );
  assert.match(
    calendar,
    /1000 - \(serverNow\(\) % 1000\) \+ 50/,
    "the clock tick is aligned to the server second",
  );
  assert.match(
    calendar,
    /fetch\(["']\/api\/public\/time["'], \{\s*cache:\s*["']no-store["']\s*\}\)/,
  );
  assert.match(
    calendar,
    /serverOffset = now \+ \(Date\.now\(\) - asked\) \/ 2 - Date\.now\(\);/,
  );
  assert.match(
    calendar,
    /document\.addEventListener\(["']visibilitychange["'], \(\) => \{\s*if \(!document\.hidden\) \{\s*syncServerTime\(\);\s*syncTodayEvents\(\);/,
  );
});

test("the strip order: the account card, then the calendar, then the prayer card, then the news", () => {
  const compactApp = app.replace(/\s+/g, "").replace(/,(?=[)\]])/g, "");
  assert.match(
    compactApp,
    /constshowPrayer=prayerPointer\.matches&&prefs\.prayer&&prayerView&&prayerView\.kind!==["']location["'];/,
  );
  assert.match(
    compactApp,
    /constcards=\[showAccount&&accountButton,showCalendar&&calendarNode,showPrayer&&prayerNode\]\.filter\(Boolean\);/,
  );
  assert.match(
    compactApp,
    /pinnedStrip\.insertBefore\(node,pinnedStrip\.children\[index\]\?\?null\)/,
  );
  assert.match(
    compactApp,
    /pinnedStrip\.hidden=!\(cards\.length\|\|pinnedStrip\.querySelector\(["']\[data-news-id\]["']\)\);/,
  );
});

test("the card looks like its neighbours: three lines, as wide as the longest one", () => {
  for (const cls of ["calendar-line", "calendar-date", "calendar-time"])
    assert.ok(calendar.includes(`class="${cls}"`), cls);
  assert.match(
    css,
    /\.calendar-card\{[^}]*width:max-content;min-width:9\.5rem;max-width:min\(22rem,88%\)/,
  );
  assert.match(
    calendar,
    /<bdi dir="ltr">\$\{escapeHtml\(CLOCK_FORMAT\.format\(now\)\)\}<\/bdi>/,
  );
});

test("the compact calendar follows the main card and keeps weekday right, live time centered, and Jalali date left", () => {
  const compactCalendar = calendar
    .replace(/\s+/g, "")
    .replace(/,(?=[)\]])/g, "");
  const html = readFileSync(`${root}public/index.html`, "utf8");
  assert.match(
    html,
    /<header class="site-header">[\s\S]*id="calendar-compact"[\s\S]*<\/header>/,
    "the compact bar is anchored inside the sticky header",
  );
  assert.match(
    html,
    /id="calendar-compact" class="calendar-compact" dir="rtl"[^>]*aria-hidden="true"/,
  );
  for (const cls of [
    "calendar-compact-weekday",
    "calendar-compact-time",
    "calendar-compact-date",
  ])
    assert.ok(html.includes(`class="${cls}"`), cls);
  assert.match(html, /calendar-compact-time"><bdi dir="ltr"><\/bdi>/);
  assert.match(calendar, /paintCompactCalendar\(now\);/);
  assert.match(
    calendar,
    /paintCompactCalendar\(tickNow\);/,
    "the compact time uses the exact same server-aligned second tick",
  );
  assert.match(
    compactCalendar,
    /if\(hasLayout&&!app\.hidden&&horizontal&&rect\.bottom>headerBottom&&rect\.top<window\.innerHeight\)calendarWasVisible=true;/,
    "it must first have actually been in view",
  );
  assert.match(
    compactCalendar,
    /calendarWasVisible&&hasLayout&&!app\.hidden&&window\.scrollY>0&&rect\.bottom<=headerBottom/,
    "it appears only after the original card has scrolled above the sticky header",
  );
  assert.match(
    compactCalendar,
    /constheaderBottom=siteHeader\?\.getBoundingClientRect\(\)\.bottom\?\?0;/,
    "it measures the current lower edge of the sticky header before positioning the compact bar",
  );
  assert.match(
    calendar,
    /if \(siteHeader\) observer\.observe\(siteHeader\);/,
    "it tracks the responsive sticky header height",
  );
  assert.match(
    calendar,
    /observer\.observe\(calendarNode\);/,
    "it recalculates when the main card changes size",
  );
  assert.match(css, /\.header-inner\{[^}]*min-height:42px/);
  assert.match(
    css,
    /\.calendar-compact\{[^}]*position:absolute;inset-block-start:100%/,
  );
  assert.match(
    css,
    /\.calendar-compact\.is-visible\{[^}]*opacity:1;visibility:visible/,
  );
  assert.match(
    css,
    /\.calendar-compact\{[^}]*transition:opacity \.24s ease,transform \.38s cubic-bezier\(\.2,\.75,\.25,1\),visibility 0s linear \.38s/,
  );
  assert.ok(
    css.includes("calc((100vw - 1120px)/2 + var(--pad))"),
    "the weekday and date align with the centered three-column feed edges",
  );
  assert.match(
    css,
    /@media\(prefers-reduced-motion:reduce\)\{\.calendar-compact\{transition:none;transform:none\}\}/,
  );
});

test("the calendar card is part of the first screen: the loading layer and the first strip wait for the server time, so nothing pops in after the loader", () => {
  const compactApp = app.replace(/\s+/g, "").replace(/,(?=[)\]])/g, "");
  // the gate is defined at the very top, before the startup loader can hide
  assert.ok(
    compactApp.indexOf("constserverTimeReady=newPromise") > 0 &&
      compactApp.indexOf("constserverTimeReady=newPromise") <
        compactApp.indexOf("asyncfunctionmaybeHideStartupLoader("),
  );
  assert.match(
    compactApp,
    /Promise\.all\(\[document\.fonts\?\.ready,serverTimeReady,accountReady,\.\.\.pictures\.map\(settle\)\]\),newPromise\(\(resolve\)=>setTimeout\(resolve,1800\)\)/,
    "the layer waits for server time and account state, but never longer than for fonts and pictures",
  );
  assert.match(
    compactApp,
    /awaitPromise\.race\(\[Promise\.all\(\[prayerReady,serverTimeReady,accountReady\]\),newPromise\(\(resolve\)=>setTimeout\(resolve,1500\)\)\]\);pinnedStrip\.hidden=!pinned\.length;/,
    "the first strip is built after the time and account check or bounded wait",
  );
  const sync = app.slice(
    app.indexOf("async function syncServerTime()"),
    app.indexOf('document.addEventListener("visibilitychange"'),
  );
  assert.match(
    sync,
    /\} catch \{[^}]*\}\s*resolveServerTime\(\);[^\n]*\n\s*refreshPrayerCountdown\(\);\n\s*syncPrayerCard\(\);/,
    "an answer and a failure both open the gate and refresh the prayer time",
  );
  assert.ok(!/return;/.test(sync), "no early exit can skip the gate");
});

const testEvent = (calendar, rule, values = {}) => ({
  calendar,
  rule,
  holiday: false,
  month: 1,
  day: 1,
  type: "Iran",
  title: "رویداد آزمایشی",
  ...values,
});

test("the events calendar matches inclusive ranges and recurring weekday rules, excluding Afghanistan", () => {
  const actualRangeStart = eventsForDate("2026-03-27").find((item) =>
    item.title.includes("پیر هریشت"),
  );
  const actualRangeEnd = eventsForDate("2026-03-31").find((item) =>
    item.title.includes("پیر هریشت"),
  );
  assert.ok(actualRangeStart && actualRangeEnd);
  assert.ok(
    !eventsForDate("2026-03-26").some((item) =>
      item.title.includes("پیر هریشت"),
    ),
  );
  assert.ok(
    !eventsForDate("2026-04-01").some((item) =>
      item.title.includes("پیر هریشت"),
    ),
  );

  const rangeEvents = eventsForDate(
    "2026-03-02",
    [],
    [
      testEvent("Gregorian", "simple", {
        month: 3,
        day: 1,
        endDay: 3,
        title: "بازه",
      }),
      testEvent("Gregorian", "simple", {
        month: 3,
        day: 1,
        endDay: 1,
        title: "روز دیگر",
      }),
      testEvent("Gregorian", "simple", {
        month: 3,
        day: 1,
        endDay: 3,
        type: "Afghanistan",
        title: "افغانستان",
      }),
    ],
  );
  assert.deepEqual(
    rangeEvents.map((item) => item.title),
    ["بازه"],
  );

  const weekdayEvents = eventsForDate(
    "2026-11-19",
    [],
    [
      testEvent("Gregorian", "nth weekday of month", {
        month: 11,
        nth: 3,
        weekday: 5,
        title: "پنجشنبهٔ سوم",
      }),
      testEvent("Gregorian", "last weekday of month", {
        month: 11,
        weekday: 6,
        title: "جمعهٔ آخر",
      }),
    ],
  );
  assert.deepEqual(
    weekdayEvents.map((item) => item.title),
    ["پنجشنبهٔ سوم"],
  );
  assert.equal(
    eventsForDate(
      "2026-11-27",
      [],
      [
        testEvent("Gregorian", "last weekday of month", {
          month: 11,
          weekday: 6,
          title: "جمعهٔ آخر",
        }),
      ],
    )[0].title,
    "جمعهٔ آخر",
  );
});

test("the events calendar supports ordinal dates and confirmed Hijri month boundaries", () => {
  const eclipse = eventsForDate("2022-10-25").find(
    (item) => item.rule === "single event",
  );
  assert.equal(eclipse?.title, "خورشیدگرفتگی جزئی قابل مشاهده در ایران");
  assert.ok(
    !eventsForDate("2022-10-26").some((item) => item.rule === "single event"),
  );

  assert.equal(
    eventsForDate(
      "2026-09-13",
      [],
      [
        testEvent("Gregorian", "nth day from", {
          month: 1,
          day: 1,
          nth: 256,
          title: "روز برنامه‌نویس",
        }),
      ],
    )[0].title,
    "روز برنامه‌نویس",
  );

  const starts = [
    { hijri_year: 1448, hijri_month: 1, starts_on: "2026-06-17" },
    { hijri_year: 1448, hijri_month: 2, starts_on: "2026-07-17" },
  ];
  assert.equal(
    eventsForDate("2026-07-16", starts, [
      testEvent("Hijri", "end of month", { month: 1, title: "پایان ماه" }),
    ])[0].title,
    "پایان ماه",
  );
});

test("the Hijri start picker offers only the calculated day and its neighbours", () => {
  const setup = hijriMonthStartSetup(Date.parse("2026-12-28T12:00:00+03:30"));
  assert.equal(setup.candidate_dates.length, 3);
  assert.deepEqual(setup.candidate_dates, [
    new Date(Date.parse(`${setup.expected_start}T00:00:00Z`) - 86_400_000)
      .toISOString()
      .slice(0, 10),
    setup.expected_start,
    new Date(Date.parse(`${setup.expected_start}T00:00:00Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10),
  ]);
  assert.ok(isAllowedHijriMonthStart(setup.expected_start, setup));
  assert.ok(!isAllowedHijriMonthStart("1900-01-01", setup));
});

test("the public events endpoint returns today in Tehran and does not expose Afghanistan events", async () => {
  const now = Date.parse("2026-12-28T08:30:00Z");
  const site = express();
  site.use(
    createPublicRouter({
      pool: { query: async () => [[], []], execute: async () => [[], []] },
      config: { publicUrl: "https://news.example.ir" },
      events: new EventEmitter(),
      staticAssets: null,
      clock: () => now,
    }),
  );
  const server = http.createServer(site);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const answer = await new Promise((resolve, reject) =>
      http
        .get(
          {
            host: "127.0.0.1",
            port: server.address().port,
            path: "/api/public/events/today",
          },
          (res) => {
            let text = "";
            res.on("data", (chunk) => {
              text += chunk;
            });
            res.on("end", () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                json: JSON.parse(text),
              }),
            );
          },
        )
        .on("error", reject),
    );
    assert.equal(answer.status, 200);
    assert.equal(answer.json.date, tehranDateKey(now));
    assert.deepEqual(
      answer.json.events,
      eventsForDate(now).map(({ title, holiday, type }) => ({
        title,
        holiday,
        type,
      })),
    );
    assert.ok(answer.json.events.every((item) => item.type !== "Afghanistan"));
    assert.equal(answer.headers["cache-control"], "no-store");
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("only the senior admin can confirm a Hijri month start, and the saved day must be one of the three suggestions", async () => {
  const log = [];
  const user = {
    id: 7,
    username: "admin",
    full_name: "مدیر",
    role: "super_admin",
    region_id: 1,
    is_active: 1,
    must_change_password: 0,
    remember: 0,
  };
  const connection = {
    beginTransaction: async () => log.push("BEGIN"),
    commit: async () => log.push("COMMIT"),
    rollback: async () => log.push("ROLLBACK"),
    release() {},
    execute: async (sql, params = []) => {
      log.push({ sql, params });
      return [{ affectedRows: 1 }];
    },
  };
  const pool = {
    query: async () => [[]],
    execute: async (sql, params = []) => {
      if (sql.includes("FROM sessions s JOIN users u")) {
        const expectedHash = hashToken("test-token");
        assert.deepEqual(params[1], expectedHash);
        return [[user]];
      }
      return [{ affectedRows: 1 }];
    },
    getConnection: async () => connection,
  };
  const app = express();
  app.use(express.json());
  app.use(
    "/api/admin",
    createAdminRouter({
      pool,
      config: {
        publicUrl: "https://news.example.ir",
        nodeEnv: "test",
        trustProxy: false,
        push: {},
      },
      uploadRoot: "/tmp/pnunews-calendar-test",
      clock: () => Date.parse("2026-12-28T08:30:00Z"),
    }),
  );
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/admin/calendar/hijri-month-start`;
    const setupResponse = await fetch(base, {
      headers: { cookie: "pnu_session=test-token" },
    });
    const { setup } = await setupResponse.json();
    assert.equal(setupResponse.status, 200);
    const rejected = await fetch(base, {
      method: "PUT",
      headers: {
        cookie: "pnu_session=test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        hijri_year: setup.hijri_year,
        hijri_month: setup.hijri_month,
        starts_on: "1900-01-01",
      }),
    });
    assert.equal(rejected.status, 400);
    assert.ok(
      !log.includes("BEGIN"),
      "an invalid date never opens a database transaction",
    );
    const saved = await fetch(base, {
      method: "PUT",
      headers: {
        cookie: "pnu_session=test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        hijri_year: setup.hijri_year,
        hijri_month: setup.hijri_month,
        starts_on: setup.expected_start,
      }),
    });
    assert.equal(saved.status, 200);
    assert.ok(log.includes("COMMIT"));
    const auditEntry = log.find(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        entry.sql.includes("INSERT INTO audit_log"),
    );
    assert.equal(
      auditEntry?.params[3],
      null,
      "the audit entity has no numeric row id; its Hijri year and month are stored in metadata",
    );

    user.role = "province_admin";
    const forbidden = await fetch(base, {
      headers: { cookie: "pnu_session=test-token" },
    });
    assert.equal(forbidden.status, 403);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("today's event cards appear before the important-news strip and outside the dock", () => {
  const html = readFileSync(`${root}public/index.html`, "utf8");
  const events = html.indexOf('id="today-events"');
  const pinned = html.indexOf('class="pinned-wrap"');
  const radio = html.indexOf('id="radio-root"');
  assert.ok(events > 0 && events < pinned);
  assert.ok(events < radio);
  assert.match(
    html,
    /id="today-events" class="today-events"[^>]*hidden/,
  );
  assert.match(html, /id="today-events" class="today-events" aria-label="مناسبت‌های امروز" hidden/);
  assert.match(html, /id="today-events-list" class="today-events-list" aria-live="polite"/);
  assert.doesNotMatch(html, /today-events-heading|today-events-count/);
  assert.doesNotMatch(html, /events-ticker/);
  assert.match(app, /syncTodayEvents\(\);/);
  assert.match(app, /todayEventsDate !== tehranDateKey\(tickNow\)/);
  assert.match(css, /\.site-dock\{position:fixed;inset-inline:0;bottom:0/);
  assert.match(css, /\.today-events\{display:flex;align-items:center/);
  assert.match(css, /\.today-events-list\{flex:1;min-width:0;display:flex/);
  assert.match(css, /\.today-event-card\{flex:0 0 min\(58vw,17rem\);[^}]*min-height:2\.5rem/);
  assert.match(css, /@media\(min-width:640px\)\{\.today-event-card\{flex-basis:min\(38vw,25rem\)\}\}/);
  assert.match(app, /todayEventsList\.addEventListener\(\s*"wheel",\s*\(event\) => \{\s*if \(event\.ctrlKey \|\| Math\.abs\(event\.deltaX\) >= Math\.abs\(event\.deltaY\)\)\s*return;/);
  assert.match(app, /event\.preventDefault\(\);\s*const \{ max, position \} = todayEventsRange\(\);/);
  assert.match(app, /max <= 2 \|\|\s*\(event\.deltaY > 0 && position >= max - 1\) \|\|\s*\(event\.deltaY < 0 && position <= 1\)/);
  assert.match(app, /if \([\s\S]*?max <= 2[\s\S]*?\)\s*return;\s*todayEventsList\.scrollLeft \+=/);
  assert.match(app, /todayEventsList\.scrollLeft \+=\s*\(event\.deltaMode === 1 \? event\.deltaY \* 16 : event\.deltaY\) \*\s*\(getComputedStyle\(todayEventsList\)\.direction === "rtl" \? -1 : 1\)/);
  assert.doesNotMatch(css, /events-ticker|events-ticker-scroll/);
  assert.doesNotMatch(dock, /events-ticker|setEventsTickerVisible/);
});

test("today's section hides when there are no events and renders multiple events as separate cards", () => {
  assert.match(
    app,
    /if \(!prefs\.events\) \{\s*todayEvents\.hidden = true;\s*return;\s*\}/,
  );
  assert.match(app, /for \(const item of items\) \{/);
  assert.match(app, /card\.className = `today-event-card\$\{item\.holiday \? " is-holiday" : ""\}`;/);
  assert.match(app, /todayEventsList\.append\(card\);/);
  assert.match(app, /holiday\.textContent = "تعطیل رسمی";/);
  assert.match(app, /renderTodayEvents\(\[\], "دریافت مناسبت‌های امروز ممکن نشد\."\);/);
});

test("the today-events setting defaults on, persists, and immediately hides or restores its cards", () => {
  const html = readFileSync(`${root}public/index.html`, "utf8");
  assert.match(
    html,
    /<label class="setting-row"><span class="setting-text"><strong>مناسبت‌های امروز<\/strong><\/span><input type="checkbox" role="switch" class="switch" data-pref="events"><\/label>/,
  );
  assert.match(app, /events: true,/);
  assert.match(app, /prefs\[key\] = event\.target\.checked;\s*try \{\s*localStorage\.setItem\(PREFS_KEY, JSON\.stringify\(prefs\)\);/);
  assert.match(app, /else if \(key === "events"\) \{\s*renderTodayEvents\(todayEventsItems, todayEventsMessage\);/);
});

test("events refresh as soon as the Tehran date changes", () => {
  const compactCalendar = calendar.replace(/\s+/g, "").replace(/,(?=[)\]])/g, "");
  const dateCheck = compactCalendar.indexOf(
    "if(todayEventsDate!==tehranDateKey(tickNow))syncTodayEvents();",
  );
  const minuteCheck = compactCalendar.indexOf("if(tickNow.getSeconds()===0)");
  assert.ok(dateCheck >= 0 && dateCheck < minuteCheck);
});
