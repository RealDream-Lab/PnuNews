import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('..', import.meta.url);
const dashboardRoot = new URL('../public/dashboard/', import.meta.url);
const version = JSON.parse(await readFile(new URL('package.json', root), 'utf8')).version;
const [html, script] = await Promise.all([
  readFile(new URL('index.html', dashboardRoot), 'utf8'),
  readFile(new URL(`dashboard.v${version}.js`, dashboardRoot), 'utf8'),
]);

test('advertising manager navigation is limited to dashboard, advertisements, and their own profile', () => {
  assert.match(html, /data-view="advertisements" data-show-roles="super_admin,advertising_manager"/);
  assert.match(html, /data-view="dashboard" data-show-roles="advertising_manager"/);
  assert.match(html, /data-view="profile"(?![^>]*data-manager-hidden)/);
  assert.match(script, /state\.user\?\.role === "advertising_manager" && !\["dashboard", "advertisements", "profile"\]\.includes\(view\)/);
  assert.match(script, /if \(state\.user\.role === "advertising_manager"\)[\s\S]*?\[data-super-only\][\s\S]*?element\.hidden = true;[\s\S]*?goToView\("dashboard"\);[\s\S]*?return;/);
  assert.match(script, /if \(state\.user\?\.role === "advertising_manager"\) loadAdvertisementDashboard\(\)/);
  const managerBranch = script.slice(script.indexOf('if (state.user.role === "advertising_manager") {'), script.indexOf('  document.querySelectorAll("[data-manager-only]").forEach((element) => { element.hidden = true; });'));
  assert.doesNotMatch(managerBranch, /api\("\/api\/admin\/(?:regions|categories|stats)"\)/);
});

test('advertisement event handlers bind to the existing dashboard view', () => {
  assert.match(html, /id="advertisements-view"/);
  assert.match(script, /getElementById\("advertisements-view"\)\.addEventListener\("click"/);
  assert.doesNotMatch(script, /getElementById\("advertisement-view"\)/);
});

test('opening the advertisement form hides its list without referencing an undefined variable', () => {
  const resetForm = script.slice(script.indexOf('function resetAdvertisementForm('), script.indexOf('\nasync function editAdvertisement('));
  assert.match(resetForm, /const list = document\.getElementById\("advertisement-list"\)/);
  assert.match(resetForm, /list\.hidden = true;[\s\S]*?form\.hidden = false;/);
});

test('advertisement form requires its title, supports optional copy, defaults to country targeting, and schedules by date', () => {
  for (const field of ['title', 'public_label', 'summary', 'advertiser_name', 'target_url', 'weight', 'active', 'ad_starts_at_display', 'ad_ends_at_display'])
    assert.match(html, new RegExp(`name="${field}"`), `missing ${field}`);
  assert.match(html.match(/name="title"[^>]+/)?.[0] ?? '', /required/);
  assert.doesNotMatch(html.match(/name="public_label"[^>]+/)?.[0] ?? '', /required/);
  assert.doesNotMatch(html.match(/name="summary"[^>]+/)?.[0] ?? '', /required/);
  assert.match(html, /وزن ۲ تقریبا دو برابر وزن ۱ نمایش می‌گیرد/);
  assert.match(html, /data-jalali-for="ad_starts_at">انتخاب تاریخ/);
  assert.match(html, /data-jalali-for="ad_ends_at">انتخاب تاریخ/);
  assert.match(html, /id="jalali-time-grid" class="time-grid"/);
  assert.match(script, /placeholder="جست‌وجوی استان" aria-label="جست‌وجوی استان"/);
  assert.match(script, /region\.type === "province" && Number\(region\.parent_id\) === Number\(country\.id\)/);
  assert.match(script, /const useProvinces = selected\.length > 0 && !chosen\.has\(Number\(country\?\.id\)\)/);
  assert.match(script, /value="country" \$\{useProvinces \? "" : "checked"\}/);
  assert.doesNotMatch(script, /typeNames = \{ country:.*city:/);
  assert.match(script, /advertisementDateBoundary\(state\.adDates\.ad_starts_at, false\)/);
  assert.match(script, /advertisementDateBoundary\(state\.adDates\.ad_ends_at, true\)/);

  assert.match(script, /const day = endOfDay \? gregorian\.day \+ 1 : gregorian\.day/);
  assert.match(script, /hour = 12;\s*minute = 0;/);
  assert.match(html, /برچسب عمومی \(اختیاری\)/);
  assert.match(html, /class="ad-identity-row ad-span-2"[\s\S]*?name="title"[\s\S]*?name="public_label"[\s\S]*?name="advertiser_name"/);
  assert.match(html, /class="ad-schedule-row ad-span-2"[\s\S]*?name="ad_starts_at_display"[\s\S]*?name="ad_ends_at_display"[\s\S]*?name="weight"[\s\S]*?name="active"/);
  assert.match(html, /<fieldset id="advertisement-targets" class="ad-target-picker ad-span-2">/);
  assert.doesNotMatch(html, /<div>fieldset id="advertisement-targets"/);
  assert.match(html, /<span>تصویر را اینجا بکشید و رها کنید یا برای انتخاب کلیک کنید<\/span>/);
  assert.match(html, /name="public_label" maxlength="120" value="تبلیغ"/);
  assert.match(html, /اگر خالی باشد، نوار هم نمایش داده نمی‌شود/);
  assert.doesNotMatch(html, /ad-fixed-label/);
  assert.match(script, /public_label: String\(fields\.get\("public_label"\) \|\| ""\)\.trim\(\)/);
  assert.match(script, /const title = String\(fields\.get\("title"\) \|\| ""\)\.trim\(\);\s*if \(!title\) throw new Error/);
  assert.match(script, /\$\{JALALI_MONTHS\[month - 1\]\} \$\{toFaDigits\(year\)\}/);
  assert.doesNotMatch(script, /JALALI_MONTHS\[month - 1\]\} \$\{faDigits\.format\(year\)/);
  assert.match(html, /id="advertisement-cover-drop" class="ad-cover-drop"/);
  assert.match(script, /coverDrop\.addEventListener\("drop"/);
  assert.match(script, /coverDrop\.addEventListener\("dragover"/);
  assert.match(html, /id="jalali-apply"[\s\S]*?تأیید/);
  assert.match(html, /type="submit">ذخیره</);
});

test('advertisement UI wires create, edit, activation, deletion confirmation, cover upload, and impression/click reporting', () => {
  assert.match(script, /api\("\/api\/admin\/advertisements"\)/);
  assert.match(script, /api\(`\/api\/admin\/advertisements\/\$\{id\}`\)/);
  assert.match(script, /method: id \? "PATCH" : "POST", body: payload/);
  assert.match(script, /form\.elements\.id\.value = savedId/);
  assert.match(script, /api\(`\/api\/admin\/advertisements\/\$\{savedId\}\/cover`/);
  assert.match(script, /upload\.append\("cover", state\.advertisements\.coverFile\)/);
  assert.match(script, /function toggleAdvertisement\(input\)/);
  assert.match(script, /data-ad-delete="\$\{Number\(item\.id\)\}"/);
  assert.match(script, /async function deleteAdvertisement\(button\)/);
  assert.match(script, /method: "DELETE"/);
  assert.match(script, /حذف دائمی تبلیغ/);
  assert.match(script, /totals\.impressions/);
  assert.match(script, /totals\.clicks/);
  assert.match(script, /پایان‌یافته · قابل ویرایش و فعال‌سازی دوباره/);
  assert.match(script, /function prepareQuickCover\(original\)/);
  assert.match(script, /coverDrop\.addEventListener\("drop"[\s\S]*?prepareAdvertisementCover\(event\.dataTransfer\.files\?\.\[0\]\)/);
});

test('settings exposes a two-step deleted-news cleanup preview and report', () => {
  assert.match(html, /id="cleanup-preview"/);
  assert.match(html, /id="cleanup-apply"[^>]+hidden/);
  assert.match(html, /id="cleanup-result"[^>]+role="status"/);
  assert.match(script, /api\("\/api\/admin\/cleanup\/deleted-news"\)/);
  assert.match(script, /method: "POST",[\s\S]*?confirm: true,[\s\S]*?news_count: preview\.news_count/);
  assert.match(script, /async function previewDeletedNewsCleanup\(\)/);
  assert.match(script, /async function applyDeletedNewsCleanup\(\)/);
  assert.match(script, /پیش‌نمایش/);
  assert.match(script, /files_deleted/);
});

test('only super admin can grant and manage the persisted advertising_manager role in country scope', () => {
  assert.match(script, /actor === "super_admin" && unit\.type === "country"[\s\S]*?roles\.push\("advertising_manager"\)/);
  assert.match(script, /user\.role === "advertising_manager" && state\.user\?\.role !== "super_admin"[\s\S]*?مدیریت این نقش فقط با مدیر ارشد است/);
  assert.match(script, /advertising_manager: "مدیر تبلیغات"/);
});
