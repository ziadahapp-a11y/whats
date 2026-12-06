import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAccount, checkCapacity, checkTemplate, normalizeSaudiMobile, preflight, screenRecipients, type RecipientRow } from "./preflight";

const NOW = Date.parse("2026-10-28T12:00:00Z");
const DAY = 86_400_000;
const GOOD = { status: "CONNECTED", code_verification_status: "VERIFIED", quality_rating: "GREEN", messaging_limit_tier: "TIER_1K" };
const TPL = { name: "t", language: "ar", status: "APPROVED", category: "MARKETING", quality: "GREEN", paramCount: 1 };
const row = (over: Partial<RecipientRow> = {}): RecipientRow => ({ phone: "0500000001", consentSource: "dashboard", consentAt: "2026-09-01", params: ["أحمد"], ...over });
const ctx = (over = {}) => ({ now: NOW, optedOut: new Set<string>(), lastMarketingAt: new Map<string, number>(), paramCount: 1, ...over });

test("Saudi mobile numbers in every spelling normalise to 9665xxxxxxxx", () => {
  for (const ok of ["0501234567", "501234567", "+966 50 123 4567", "00966501234567", "٠٥٠١٢٣٤٥٦٧", "۰۵۰۱۲۳۴۵۶۷", "966501234567.0", "9660501234567", 501234567, "(050) 123-4567"]) {
    assert.equal(normalizeSaudiMobile(ok), "966501234567", String(ok));
  }
  for (const bad of ["0412345678", "abc", "", "05012345", "96650123456789", "0501234567890", "1234567", null, undefined, {}]) {
    assert.equal(normalizeSaudiMobile(bad), null, String(bad));
  }
});

test("international numbers that start with their country code are accepted", () => {
  assert.equal(normalizeSaudiMobile("+14155550123"), "14155550123");
  assert.equal(normalizeSaudiMobile("00201001234567"), "201001234567");
  assert.equal(normalizeSaudiMobile("971501234567"), "971501234567");
  assert.equal(normalizeSaudiMobile("+44 7911 123456"), "447911123456");
  assert.equal(normalizeSaudiMobile("+1 (415) 555-0123"), "14155550123");
});

test("account checks fail closed", () => {
  assert.ok(checkAccount(GOOD).every((c) => c.ok));
  assert.equal(checkAccount(null)[0].ok, false);
  const bad = (over: object) => checkAccount({ ...GOOD, ...over }).filter((c) => !c.ok).map((c) => c.id);
  assert.deepEqual(bad({ status: "PENDING" }), ["account.connected"]);
  assert.deepEqual(bad({ status: undefined }), ["account.connected"]);
  assert.deepEqual(bad({ code_verification_status: "NOT_VERIFIED" }), [], "verification is not a send gate");
  assert.deepEqual(bad({ quality_rating: "YELLOW" }), ["account.quality"]);
  assert.deepEqual(bad({ quality_rating: "UNKNOWN" }), [], "a not-yet-rated number may send, capped");
  assert.deepEqual(bad({ quality_rating: undefined }), ["account.quality"]);
  assert.deepEqual(bad({ messaging_limit_tier: "TIER_BANANA" }), ["account.tier"]);
  assert.deepEqual(bad({ messaging_limit_tier: undefined }), ["account.tier"]);
});

test("template checks", () => {
  assert.ok(checkTemplate(TPL, "ar").every((c) => c.ok));
  assert.equal(checkTemplate(null, "ar")[0].ok, false);
  const bad = (over: object, lang = "ar") => checkTemplate({ ...TPL, ...over }, lang).filter((c) => !c.ok).map((c) => c.id);
  assert.deepEqual(bad({ status: "PENDING" }), ["template.approved"]);
  assert.deepEqual(bad({ status: "PAUSED" }), ["template.approved"]);
  assert.deepEqual(bad({ category: "UTILITY" }), ["template.category"]);
  assert.deepEqual(bad({}, "en"), ["template.language"]);
  assert.deepEqual(bad({ quality: "RED" }), ["template.quality"]);
});

test("every recipient rule blocks with its own reason", () => {
  const c = ctx({ optedOut: new Set(["966500000002"]), lastMarketingAt: new Map([["966500000003", NOW - 2 * DAY]]) });
  const { accepted, blocked } = screenRecipients(
    [
      row(), // 1 ok
      row(), // 2 duplicate
      row({ phone: "0500000002" }), // 3 opted out
      row({ phone: "0500000003" }), // 4 cooldown
      row({ phone: "0500000004", consentSource: "" }), // 5
      row({ phone: "0500000005", consentAt: undefined }), // 6
      row({ phone: "0500000006", consentAt: "01/10/2026" }), // 7 ambiguous format
      row({ phone: "0500000007", consentAt: "2027-01-01" }), // 8 future
      row({ phone: "0500000008", consentAt: new Date(NOW - DAY) }), // 9 ok, a Date works
      row({ phone: "0500000009", params: [] }), // 10 missing param
      row({ phone: "0500000010", params: ["a\nb"] }), // 11 newline
      row({ phone: "0500000011", params: ["a    b"] }), // 12 four spaces
      row({ phone: "0500000012", params: ["  "] }), // 13 blank value
      row({ phone: "+14155550123" }), // 14 foreign number with country code, accepted
      row({ phone: "0500000013", consentAt: "2020-01-01" }), // 15 old consent is fine, there is no age limit
      row({ phone: "0412345678" }), // 16 local number without a valid Saudi prefix
    ],
    c,
  );
  assert.deepEqual(accepted.map((a) => a.phone), ["966500000001", "966500000008", "14155550123", "966500000013"]);
  assert.deepEqual(
    blocked.map((b) => [b.row, b.reason]),
    [[2, "duplicate"], [3, "opted_out"], [4, "cooldown"], [5, "no_consent_source"], [6, "no_consent_date"], [7, "invalid_consent_date"], [8, "future_consent_date"], [10, "missing_param"], [11, "bad_param"], [12, "bad_param"], [13, "missing_param"], [16, "invalid_phone"]],
  );
});

test("cooldown ends after fourteen days", () => {
  const last = new Map([["966500000001", NOW - 14 * DAY - 1]]);
  assert.equal(screenRecipients([row()], ctx({ lastMarketingAt: last })).accepted.length, 1);
  const recent = new Map([["966500000001", NOW - 14 * DAY + 1000]]);
  assert.equal(screenRecipients([row()], ctx({ lastMarketingAt: recent })).blocked[0].reason, "cooldown");
});

test("capacity counts only new recipients and keeps a 20% margin", () => {
  const recent = new Set(["966500000001"]);
  const ok = checkCapacity("TIER_250", recent, ["966500000001", "966500000002"]); // limit 200, 1 already counted
  assert.equal(ok.check.ok, true);
  assert.equal(ok.newUnique, 1);
  assert.equal(ok.remaining, 199);
  const many = Array.from({ length: 200 }, (_, i) => `96650${String(i).padStart(7, "0")}`);
  assert.equal(checkCapacity("TIER_250", new Set(), many).check.ok, true);
  assert.equal(checkCapacity("TIER_250", new Set(), [...many, "966599999999"]).check.ok, false);
  assert.equal(checkCapacity("TIER_UNLIMITED", new Set(), many).check.ok, true);
  assert.equal(checkCapacity(undefined, new Set(), many).check.ok, false);
  assert.equal(checkCapacity("TIER_WHAT", new Set(), many).check.ok, false);
});

test("the combined report is ok only when everything passes and something can be sent", () => {
  const base = { phone: GOOD, template: TPL, language: "ar", now: NOW, optedOut: new Set<string>(), lastMarketingAt: new Map<string, number>(), recent24h: new Set<string>() };
  const good = preflight({ ...base, rows: [row(), row({ phone: "bad" })] });
  assert.equal(good.ok, true);
  assert.deepEqual(good.summary, { total: 2, accepted: 1, blocked: 1, byReason: { invalid_phone: 1 }, newUnique: 1, remainingCapacity: 800, deferred: 0 });

  assert.equal(preflight({ ...base, rows: [row({ phone: "bad" })] }).ok, false, "nothing sendable");
  assert.equal(preflight({ ...base, phone: { ...GOOD, quality_rating: "YELLOW" }, rows: [row()] }).ok, false);
  assert.equal(preflight({ ...base, phone: null, rows: [row()] }).ok, false);
  assert.equal(preflight({ ...base, template: null, rows: [row()] }).ok, false);
});

test("an UNKNOWN-quality number is capped at 50 new recipients per 24 hours", () => {
  const phones = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `9665${String(from + i).padStart(8, "0")}`);
  assert.equal(checkCapacity("TIER_250", new Set(), phones(50), 0.2, 50).check.ok, true);
  const over = checkCapacity("TIER_250", new Set(), phones(51), 0.2, 50);
  assert.equal(over.check.ok, false);
  assert.equal(over.limit, 50);
  assert.equal(checkCapacity("TIER_250", new Set(phones(45, 1000)), phones(6), 0.2, 50).check.ok, false, "earlier sends count");
  assert.equal(checkCapacity("TIER_50", new Set(), phones(40), 0.2, 50).limit, 40, "a lower tier limit still wins");

  const rows = Array.from({ length: 51 }, (_, i) => row({ phone: `05${String(i).padStart(8, "0")}` }));
  const base = { template: TPL, language: "ar", now: NOW, optedOut: new Set<string>(), lastMarketingAt: new Map<string, number>(), recent24h: new Set<string>() };
  const unknown = preflight({ ...base, phone: { ...GOOD, quality_rating: "UNKNOWN" }, rows });
  assert.equal(unknown.ok, true, "over the cap is queued, not a failure");
  assert.equal(unknown.summary.remainingCapacity, 50);
  assert.equal(unknown.summary.deferred, 1);
  assert.equal(preflight({ ...base, phone: { ...GOOD, quality_rating: "UNKNOWN" }, rows: rows.slice(0, 50) }).ok, true);
  assert.equal(preflight({ ...base, phone: GOOD, rows }).ok, true, "no cap once GREEN");
});

test("template history: same template is blocked for good, a different one waits 14 days, a retry lifts neither", () => {
  const p = "966500000001";
  const history = (t: string, at: number) => new Map([[p, { [t]: at }]]);
  const same = screenRecipients([row()], ctx({ template: "a", templatesSent: history("a", NOW - 400 * DAY), retry: new Set([p]) }));
  assert.equal(same.blocked[0]?.reason, "same_template");
  const other = screenRecipients([row()], ctx({ template: "a", templatesSent: history("b", NOW - 2 * DAY), retry: new Set([p]) }));
  assert.equal(other.blocked[0]?.reason, "cooldown");
  const old = screenRecipients([row()], ctx({ template: "a", templatesSent: history("b", NOW - 15 * DAY) }));
  assert.equal(old.accepted.length, 1);
});
