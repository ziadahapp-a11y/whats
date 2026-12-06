import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceCampaign, backfillTemplateHistory, campaignReport, createDryRun, resumeCampaign, retryUndelivered, startCampaign, stopCampaign, undeliveredRecipients, undeliveredXlsx, sendLog, sendLogXlsx, unsupportedReason, type CampaignDeps, type DryRunRow } from "./campaign";
import { GraphError } from "./graph";
import { MemoryKV, Store } from "./store";

const NOW = Date.parse("2026-10-28T12:00:00Z");
const TEMPLATE = { name: "summer_offer", language: "ar" };

type Sent = { to: string; payload: any };

function setup(opts: { tier?: string; quality?: string; components?: unknown[] } = {}) {
  const store = new Store(new MemoryKV());
  const g = {
    quality: opts.quality ?? "GREEN",
    sends: [] as Sent[],
    /** phone -> Meta error code the send should fail with */
    failFor: new Map<string, number>(),
    n: 0,
  };
  const graph = {
    phoneInfo: async () => ({ status: "CONNECTED", code_verification_status: "VERIFIED", quality_rating: g.quality, messaging_limit_tier: opts.tier ?? "TIER_1K" }),
    getTemplateInfo: async (name: string, language: string) => ({ name, language, status: "APPROVED", category: "MARKETING", quality: "GREEN", paramCount: 1 }),
    getTemplate: async () => ({ components: opts.components ?? [{ type: "BODY", text: "هلا {{1}}، عرض الصيف لك فقط" }] }),
    sendMessage: async (to: string, payload: any) => {
      const code = g.failFor.get(to);
      if (code) throw new GraphError(`failed ${code}`, 400, code);
      g.sends.push({ to, payload });
      return { messageId: `wamid.${++g.n}`, waId: to };
    },
  };
  const clock = { t: NOW };
  const deps: CampaignDeps = { graph: graph as any, store, now: () => clock.t, sleep: async () => {} };
  return { deps, store, g, clock };
}

const phone = (i: number) => `966${5}${String(i).padStart(8, "0")}`;
const rows = (n: number, from = 1): DryRunRow[] =>
  Array.from({ length: n }, (_, k) => ({ phone: `0${5}${String(from + k).padStart(8, "0")}`, consentSource: "dashboard", consentAt: "2026-09-01", params: [`عميل${from + k}`], sourceRow: from + k + 1 }));

/** Dry run, start, and return the id; asserts the dry run passed. */
async function started(t: ReturnType<typeof setup>, n: number) {
  const dry = await createDryRun(t.deps, { template: TEMPLATE, rows: rows(n) });
  assert.equal(dry.ok, true, JSON.stringify(dry.checks.filter((c) => !c.ok)));
  const s = await startCampaign(t.deps, dry.campaignId!, dry.confirmToken!);
  assert.equal(s.ok, true);
  return dry.campaignId!;
}

const fast = { pilotWaitMs: 0, budgetMs: 10_000 };

test("dry run saves a campaign with a token and sends nothing", async () => {
  const t = setup();
  const dry = await createDryRun(t.deps, { template: TEMPLATE, rows: [...rows(10), { phone: "123", consentSource: "dashboard", consentAt: "2026-09-01", params: ["x"], sourceRow: 99 }] });
  assert.equal(dry.ok, true);
  assert.ok(dry.campaignId && dry.confirmToken);
  assert.equal(dry.summary.accepted, 10);
  assert.deepEqual(dry.blocked.map((b) => [b.reason, b.sourceRow]), [["invalid_phone", 99]]);
  assert.equal(dry.pilotSize, 5);
  assert.equal(t.g.sends.length, 0);
  const report = await campaignReport(t.deps, dry.campaignId!);
  assert.equal(report?.status, "dry_run");
});

test("a failing check returns no campaign and no token", async () => {
  const yellow = await createDryRun(setup({ quality: "YELLOW" }).deps, { template: TEMPLATE, rows: rows(3) });
  assert.equal(yellow.ok, false);
  assert.equal(yellow.campaignId, undefined);
  assert.ok(yellow.checks.some((c) => c.id === "account.quality" && !c.ok));

  const media = await createDryRun(setup({ components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "x {{1}} y" }] }).deps, { template: TEMPLATE, rows: rows(3) });
  assert.ok(media.checks.some((c) => c.id === "send.media" && !c.ok));

  const location = await createDryRun(setup({ components: [{ type: "HEADER", format: "LOCATION" }, { type: "BODY", text: "x {{1}} y" }] }).deps, { template: TEMPLATE, rows: rows(3) });
  assert.ok(location.checks.some((c) => c.id === "template.components" && !c.ok));

  // 250 less the 20% margin is 200: the overflow is queued for later windows, not a failure.
  const over = await createDryRun(setup({ tier: "TIER_250" }).deps, { template: TEMPLATE, rows: rows(300) });
  assert.equal(over.ok, true);
  assert.ok(over.checks.some((c) => c.id === "capacity" && c.ok && /queued/.test(c.message)));
  assert.equal(over.summary.deferred, 100);
});

const RICH = [
  { type: "HEADER", format: "IMAGE" },
  { type: "BODY", text: "هلا {{1}}، عرض الصيف لك" },
  { type: "BUTTONS", buttons: [{ type: "URL", text: "ثبّت", url: "https://apps.salla.sa/{{1}}" }, { type: "QUICK_REPLY", text: "إيقاف" }] },
];

test("a media header, header value and link value are checked in the dry run", async () => {
  const noMedia = await createDryRun(setup({ components: RICH }).deps, { template: TEMPLATE, rows: rows(3) });
  assert.equal(noMedia.ok, false);
  assert.deepEqual(noMedia.checks.filter((c) => !c.ok).map((c) => c.id).sort(), ["send.button_var", "send.media"]);

  const wrongKind = await createDryRun(setup({ components: RICH }).deps, { template: TEMPLATE, rows: rows(3), send: { media: { kind: "video", link: "https://x.test/a.mp4" }, buttonParam: "ar/app/1" } });
  assert.ok(wrongKind.checks.some((c) => c.id === "send.media" && !c.ok));

  const http = await createDryRun(setup({ components: RICH }).deps, { template: TEMPLATE, rows: rows(3), send: { media: { kind: "image", link: "http://x.test/a.jpg" }, buttonParam: "ar/app/1" } });
  assert.ok(http.checks.some((c) => c.id === "send.media" && !c.ok));

  const spaced = await createDryRun(setup({ components: RICH }).deps, { template: TEMPLATE, rows: rows(3), send: { media: { kind: "image", link: "https://x.test/a.jpg" }, buttonParam: "a b" } });
  assert.ok(spaced.checks.some((c) => c.id === "send.button_var" && !c.ok));

  const extra = await createDryRun(setup().deps, { template: TEMPLATE, rows: rows(3), send: { media: { kind: "image", link: "https://x.test/a.jpg" } } });
  assert.ok(extra.checks.some((c) => c.id === "send.media" && !c.ok));

  const textHeader = [{ type: "HEADER", format: "TEXT", text: "عرض {{1}}" }, { type: "BODY", text: "هلا {{1}} اليوم" }];
  const partial = await createDryRun(setup({ components: textHeader }).deps, { template: TEMPLATE, rows: rows(3).map((r, i) => (i === 1 ? r : { ...r, headerParam: "خاص" })) });
  assert.ok(partial.checks.some((c) => c.id === "send.header_var" && !c.ok && c.message.includes("rows 3")));
  const long = await createDryRun(setup({ components: textHeader }).deps, { template: TEMPLATE, rows: rows(3), send: { headerText: "x".repeat(61) } });
  assert.ok(long.checks.some((c) => c.id === "send.header_var" && !c.ok));
});

test("the send carries the media header, per-row header and link values, with form fallbacks", async () => {
  const t = setup({ components: [{ type: "HEADER", format: "TEXT", text: "عرض {{1}}" }, ...RICH.slice(1)] });
  const list = rows(6).map((r, i) => (i === 0 ? { ...r, headerParam: " خاص ", buttonParam: "ar/app/9" } : r));
  const dry = await createDryRun(t.deps, { template: TEMPLATE, rows: list, send: { headerText: "الصيف", buttonParam: "ar/app/1099604538", media: { kind: "image", link: " " } } });
  assert.equal(dry.ok, true, JSON.stringify(dry.checks.filter((c) => !c.ok)));
  assert.equal((await startCampaign(t.deps, dry.campaignId!, dry.confirmToken!)).ok, true);
  await advanceCampaign(t.deps, dry.campaignId!, fast);
  assert.ok(t.g.sends.length >= 2); // the pilot goes first
  const first = t.g.sends[0].payload.template.components;
  assert.deepEqual(first[0], { type: "header", parameters: [{ type: "text", text: "خاص" }] });
  assert.deepEqual(first[1], { type: "body", parameters: [{ type: "text", text: "عميل1" }] });
  assert.deepEqual(first[2], { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: "ar/app/9" }] });
  const second = t.g.sends[1].payload.template.components;
  assert.equal(second[0].parameters[0].text, "الصيف");
  assert.equal(second[2].parameters[0].text, "ar/app/1099604538");

  const d = setup({ components: [{ type: "HEADER", format: "DOCUMENT" }, { type: "BODY", text: "هلا {{1}} اليوم" }] });
  const dd = await createDryRun(d.deps, { template: TEMPLATE, rows: rows(5), send: { media: { kind: "document", id: "media-1", filename: "عرض.pdf" } } });
  assert.equal(dd.ok, true, JSON.stringify(dd.checks.filter((c) => !c.ok)));
  await startCampaign(d.deps, dd.campaignId!, dd.confirmToken!);
  await advanceCampaign(d.deps, dd.campaignId!, fast);
  assert.deepEqual(d.g.sends[0].payload.template.components[0], { type: "header", parameters: [{ type: "document", document: { id: "media-1", filename: "عرض.pdf" } }] });
});

test("a copy-code button sends the row's code, the form's code, or the template's sample", async () => {
  const comps = [
    { type: "BODY", text: "هلا {{1}}، عرضك جاهز" },
    { type: "BUTTONS", buttons: [{ type: "COPY_CODE", text: "انسخ رمز العرض", example: ["CPZ40"] }, { type: "QUICK_REPLY", text: "إيقاف" }] },
  ];
  const t = setup({ components: comps });
  const list = rows(6).map((r, i) => (i === 0 ? { ...r, couponParam: "VIP10" } : r));
  const dry = await createDryRun(t.deps, { template: TEMPLATE, rows: list });
  assert.equal(dry.ok, true, JSON.stringify(dry.checks.filter((c) => !c.ok)));
  await startCampaign(t.deps, dry.campaignId!, dry.confirmToken!);
  await advanceCampaign(t.deps, dry.campaignId!, fast);
  const btn = (n: number) => t.g.sends[n].payload.template.components.find((c: any) => c.type === "button");
  assert.deepEqual(btn(0), { type: "button", sub_type: "copy_code", index: "0", parameters: [{ type: "coupon_code", coupon_code: "VIP10" }] });
  assert.equal(btn(1).parameters[0].coupon_code, "CPZ40");

  const f = setup({ components: comps });
  const fd = await createDryRun(f.deps, { template: TEMPLATE, rows: rows(5), send: { couponCode: " NOV25 " } });
  await startCampaign(f.deps, fd.campaignId!, fd.confirmToken!);
  await advanceCampaign(f.deps, fd.campaignId!, fast);
  assert.equal(f.g.sends[0].payload.template.components.find((c: any) => c.type === "button").parameters[0].coupon_code, "NOV25");

  const bad = await createDryRun(setup({ components: comps }).deps, { template: TEMPLATE, rows: rows(3), send: { couponCode: "خصم 40" } });
  assert.ok(bad.checks.some((c) => c.id === "send.coupon_code" && !c.ok));
  const noSample = [comps[0], { type: "BUTTONS", buttons: [{ type: "COPY_CODE", text: "انسخ" }] }];
  const none = await createDryRun(setup({ components: noSample }).deps, { template: TEMPLATE, rows: rows(3) });
  assert.ok(none.checks.some((c) => c.id === "send.coupon_code" && !c.ok));
  const extra = await createDryRun(setup().deps, { template: TEMPLATE, rows: rows(3), send: { couponCode: "X1" } });
  assert.ok(extra.checks.some((c) => c.id === "send.coupon_code" && !c.ok));
});

test("start needs the right token, once", async () => {
  const t = setup();
  const dry = await createDryRun(t.deps, { template: TEMPLATE, rows: rows(10) });
  const bad = await startCampaign(t.deps, dry.campaignId!, "nope");
  assert.equal(bad.ok, false);
  assert.equal((await startCampaign(t.deps, dry.campaignId!, dry.confirmToken!)).ok, true);
  const again = await startCampaign(t.deps, dry.campaignId!, dry.confirmToken!);
  assert.equal(again.ok, false);
  t.clock.t += 25 * 60 * 60 * 1000;
  const t2 = setup();
  const old = await createDryRun(t2.deps, { template: TEMPLATE, rows: rows(10) });
  t2.clock.t += 25 * 60 * 60 * 1000;
  const expired = await startCampaign(t2.deps, old.campaignId!, old.confirmToken!);
  assert.equal(expired.ok, false);
  assert.match((expired as any).error, /24 hours/);
});

test("start re-checks: an opt-out after the dry run is dropped", async () => {
  const t = setup();
  const dry = await createDryRun(t.deps, { template: TEMPLATE, rows: rows(10) });
  await t.store.recordOptOut(phone(3), "stop", NOW - 1000);
  const s = await startCampaign(t.deps, dry.campaignId!, dry.confirmToken!);
  assert.equal(s.ok, true);
  assert.equal((s as any).campaign.total, 9);
});

test("runs a pilot, waits, then finishes and frees the account", async () => {
  const t = setup();
  const id = await started(t, 40);

  const first = await advanceCampaign(t.deps, id, { ...fast, pilotWaitMs: 60_000 });
  assert.equal(first.status, "waiting");
  assert.equal(t.g.sends.length, 5, "only the pilot batch goes out");

  const early = await advanceCampaign(t.deps, id, { ...fast, pilotWaitMs: 60_000 });
  assert.equal(early.status, "waiting");
  assert.equal(t.g.sends.length, 5, "nothing is sent before the wait is over");

  t.clock.t += 61_000;
  const done = await advanceCampaign(t.deps, id, fast);
  assert.equal(done.status, "completed");
  assert.equal(t.g.sends.length, 40);
  assert.deepEqual(t.g.sends[0].payload.template, { name: "summer_offer", language: { code: "ar" }, components: [{ type: "body", parameters: [{ type: "text", text: "عميل1" }] }] });

  assert.equal((await t.store.lastMarketing([phone(1), phone(40)])).size, 2, "sends are recorded for cooldown and capacity");
  assert.equal((await t.store.recentMarketing(24 * 3600_000, t.clock.t)).size, 40);
  assert.equal((await t.store.messages(phone(1)))[0].type, "template");

  const next = await createDryRun(t.deps, { template: TEMPLATE, rows: rows(3, 100) });
  assert.equal(next.ok, true, "the account is free for another campaign");
});

test("only one campaign can hold the account", async () => {
  const t = setup();
  await started(t, 10);
  const second = await createDryRun(t.deps, { template: TEMPLATE, rows: rows(3, 100) });
  assert.equal(second.ok, false);
  assert.ok(second.checks.some((c) => c.id === "campaign.active"));
});

test("the breaker halts on a high failure rate and keeps the rest unsent", async () => {
  const t = setup();
  for (let i = 6; i <= 12; i++) t.g.failFor.set(phone(i), 131026); // 7 undeliverable numbers right after the pilot
  const id = await started(t, 60);
  await advanceCampaign(t.deps, id, fast); // pilot
  const v = await advanceCampaign(t.deps, id, fast);
  assert.equal(v.status, "halted");
  assert.match(v.haltReason!, /failed/);
  assert.equal(v.cursor, 20, "stopped as soon as 20 attempts made the rate count");
  assert.equal(v.sent + v.failed, 20);
  const again = await advanceCampaign(t.deps, id, fast);
  assert.equal(again.status, "halted");
  assert.equal(t.g.sends.length, 13, "nothing more goes out while halted");
});

test("a Meta spam or pace error halts at once, and resume needs GREEN", async () => {
  const t = setup();
  t.g.failFor.set(phone(3), 131048);
  const id = await started(t, 20);
  const v = await advanceCampaign(t.deps, id, fast);
  assert.equal(v.status, "halted");
  assert.equal(v.haltCode, 131048);
  assert.equal(v.cursor, 3);

  t.g.quality = "YELLOW";
  const refused = await resumeCampaign(t.deps, id);
  assert.equal(refused.ok, false);

  t.g.quality = "GREEN";
  assert.equal((await resumeCampaign(t.deps, id)).ok, true);
  let s = await advanceCampaign(t.deps, id, fast);
  while (s.status === "waiting" || s.status === "running") s = await advanceCampaign(t.deps, id, fast);
  assert.equal(s.status, "completed", "the old error does not halt it again");
  assert.equal(s.cursor, 20);
});

test("a quality drop between batches halts without sending", async () => {
  const t = setup();
  const id = await started(t, 40);
  await advanceCampaign(t.deps, id, fast); // pilot
  t.g.quality = "YELLOW";
  const v = await advanceCampaign(t.deps, id, fast);
  assert.equal(v.status, "halted");
  assert.match(v.haltReason!, /quality/i);
  assert.equal(t.g.sends.length, 5);
});

test("a failed delivery status from the webhook halts the campaign", async () => {
  const t = setup();
  const id = await started(t, 40);
  await advanceCampaign(t.deps, id, fast); // pilot: wamid.1..5
  await t.store.updateStatus("wamid.2", "failed", "131049: healthy ecosystem engagement");
  const v = await advanceCampaign(t.deps, id, fast);
  assert.equal(v.status, "halted");
  assert.equal(v.haltCode, 131049);
  assert.equal(t.g.sends.length, 5);
});

test("an opt-out during the campaign is skipped, and a send already on record is not repeated", async () => {
  const t = setup();
  const id = await started(t, 20);
  await t.store.recordOptOut(phone(7), "stop", t.clock.t);
  await t.store.recordMarketingSend(phone(9), t.clock.t + 5); // sent just before a crash
  let s = await advanceCampaign(t.deps, id, fast);
  while (s.status === "waiting" || s.status === "running") s = await advanceCampaign(t.deps, id, fast);
  assert.equal(s.status, "completed");
  assert.deepEqual(s.skippedBy, { opted_out: 1, already_sent: 1 });
  assert.equal(t.g.sends.length, 18);
  assert.ok(!t.g.sends.some((x) => x.to === phone(7) || x.to === phone(9)));
});

test("pause, resume and cancel", async () => {
  const t = setup();
  const id = await started(t, 40);
  await advanceCampaign(t.deps, id, { ...fast, pilotWaitMs: 60_000 });
  const paused = await stopCampaign(t.deps, id, "pause");
  assert.equal(paused.status, "halted");
  assert.equal(paused.haltReason, "Paused by a person.");
  const sent = t.g.sends.length;
  assert.equal((await advanceCampaign(t.deps, id, fast)).status, "halted");
  assert.equal(t.g.sends.length, sent);

  assert.equal((await resumeCampaign(t.deps, id)).ok, true);
  const cancelled = await stopCampaign(t.deps, id, "cancel");
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await advanceCampaign(t.deps, id, fast)).status, "cancelled");
  assert.equal((await createDryRun(t.deps, { template: TEMPLATE, rows: rows(3, 100) })).ok, true, "cancelling frees the account");
});

test("a stop request reaches a slice that is already running", async () => {
  const t = setup();
  const id = await started(t, 60);
  let first = true;
  const orig = t.deps.sleep!;
  t.deps.sleep = async (ms) => {
    if (first && t.g.sends.length === 3) {
      first = false;
      assert.equal((await stopCampaign(t.deps, id, "pause")).busy, true, "the running slice owns the lock");
    }
    return orig(ms);
  };
  const v = await advanceCampaign(t.deps, id, { ...fast, batch: 2 });
  assert.equal(v.status, "halted");
  assert.ok(t.g.sends.length < 10, "it stops at its next batch");
});

test("a second slice for the same campaign does nothing while one runs", async () => {
  const t = setup();
  const id = await started(t, 10);
  await t.store.mkLock(`tick:${id}`, 60);
  const v = await advanceCampaign(t.deps, id, fast);
  assert.equal(v.busy, true);
  assert.equal(t.g.sends.length, 0);
});

test("report counts delivery and masks numbers", async () => {
  const t = setup();
  t.g.failFor.set(phone(8), 131026);
  const id = await started(t, 12);
  let s = await advanceCampaign(t.deps, id, fast);
  while (s.status === "waiting" || s.status === "running") s = await advanceCampaign(t.deps, id, fast);
  await t.store.updateStatus("wamid.1", "delivered");
  await t.store.updateStatus("wamid.2", "read");
  const r = (await campaignReport(t.deps, id))!;
  assert.equal(r.status, "completed");
  assert.equal(r.sent, 11);
  assert.equal(r.failed, 1);
  assert.equal(r.delivered, 2);
  assert.equal(r.read, 1);
  assert.equal(r.pending, 9);
  assert.deepEqual(r.errors, [{ code: 131026, count: 1, meaning: undefined }]);
  assert.match(r.failureSample[0].phone, /^96650\*{4}\d{3}$/);
});

test("static buttons, including a WhatsApp voice call, need no send-time parameter", () => {
  const btns = (buttons: object[]) => [{ type: "BODY", text: "هلا {{1}}" }, { type: "BUTTONS", buttons }];
  assert.equal(unsupportedReason(btns([{ type: "VOICE_CALL", text: "اتصل" }, { type: "QUICK_REPLY", text: "إيقاف" }])), null);
  assert.equal(unsupportedReason(btns([{ type: "PHONE_NUMBER", text: "اتصل" }])), null);
  assert.equal(unsupportedReason(btns([{ type: "URL", text: "x", url: "https://a.b/{{1}}" }])), null); // filled from the form or button_var
  assert.match(unsupportedReason(btns([{ type: "FLOW", text: "x" }]))!, /FLOW/);
});

test("the inbox keeps the rendered message, not just the template name", async () => {
  const t = setup();
  const id = await started(t, 1);
  await advanceCampaign(t.deps, id, fast);
  const [m] = await t.store.messages(phone(1));
  assert.equal(m?.text, "هلا عميل1، عرض الصيف لك فقط");
});

test("over the 24-hour cap the campaign waits, then sends the rest once the window clears", async () => {
  const t = setup({ tier: "TIER_250" }); // 200 per 24 hours after the 20% margin
  const id = await started(t, 260);
  for (let i = 0; i < 40; i++) {
    const v = await advanceCampaign(t.deps, id, fast);
    if (v.status === "waiting" && t.g.sends.length >= 200) break;
  }
  assert.equal(t.g.sends.length, 200, "the first window sends exactly the cap");
  const held = await advanceCampaign(t.deps, id, fast);
  assert.equal(held.status, "waiting");
  assert.equal(t.g.sends.length, 200, "nothing more goes out while the window is full");

  t.clock.t += 25 * 60 * 60 * 1000; // the first window expires
  for (let i = 0; i < 40; i++) {
    const v = await advanceCampaign(t.deps, id, fast);
    if (v.status === "completed") break;
  }
  assert.equal(t.g.sends.length, 260);
  assert.equal((await campaignReport(t.deps, id))?.status, "completed");
});

test("undelivered = failed, accepted but not delivered; delivered ones drop out; retry never repeats the same template", async () => {
  const t = setup({ tier: "TIER_1K" });
  const id = await started(t, 3);
  t.g.failFor.set(phone(2), 131026);
  for (let i = 0; i < 20; i++) {
    const v = await advanceCampaign(t.deps, id, fast);
    if (v.status === "completed") break;
  }
  // The first message reached the phone: it must not be sent again.
  await t.store.updateStatus("wamid.1", "delivered");

  const u = await undeliveredRecipients(t.deps, id);
  assert.ok(u);
  assert.deepEqual(u.list.map((r) => [r.phone, r.state]), [
    [phone(2), "failed"],
    [phone(3), "not_delivered"],
  ]);

  // Meta accepted phone 3 with this template: a retry must not send the same template again. Phone 2 is held after 131026.
  const retry = await retryUndelivered(t.deps, id);
  assert.ok(retry);
  assert.equal(retry.summary.accepted, 0);
  assert.equal(retry.summary.byReason.same_template, 1, "phone 3 already got this template");
  assert.equal(retry.summary.byReason.cooldown, 1, "phone 2 is held after its failed send");
});

test("a failed send is opted out for every later campaign, and the Excel export keeps phone numbers as text", async () => {
  const t = setup({ tier: "TIER_1K" });
  const id = await started(t, 3);
  // 131050 is the only code that is a permanent opt-out under the approved policy (2026-12-01).
  t.g.failFor.set(phone(2), 131050);
  for (let i = 0; i < 20; i++) {
    const v = await advanceCampaign(t.deps, id, fast);
    if (v.status === "completed") break;
  }
  const u = await undeliveredRecipients(t.deps, id);
  assert.ok(u);
  const buf = await undeliveredXlsx(u.list);
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  const ws = wb.getWorksheet("undelivered")!;
  // Row 1 is the header, row 2 is phone 1 (sent, not delivered), row 3 is the failed phone 2.
  assert.equal(typeof ws.getCell("A3").value, "string", "phone cell is text, not a number");
  assert.equal(ws.getCell("A3").value, phone(2));

  // A new dry run must not offer the failed number again, even without the retry option.
  const dry = await createDryRun(t.deps, { template: TEMPLATE, rows: rows(3) });
  assert.equal(dry.summary.byReason.opted_out, 1, "the failed number");
  assert.equal(dry.summary.byReason.same_template, 2, "the two messaged numbers already got this template");
  assert.equal(dry.summary.accepted, 0);
});

// 131026 opt-outs are covered by the tests above: the breaker halts this run on 131049, so no later number is reached here.
test("131049 holds the number for 24 hours; 132001 records nothing", async () => {
  const t = setup({ tier: "TIER_1K" });
  const id = await started(t, 4);
  t.g.failFor.set(phone(2), 131049);
  t.g.failFor.set(phone(3), 132001);
  for (let i = 0; i < 20; i++) {
    const v = await advanceCampaign(t.deps, id, fast);
    if (v.status === "completed") break;
  }
  const [held, template] = [phone(2), phone(3)];
  // Holds and opt-outs are written when the next campaign or dry run is created.
  const dry = await createDryRun(t.deps, { template: TEMPLATE, rows: rows(4) });
  assert.equal((await t.store.optedOut([held])).has(held), false, "131049 is not an opt-out");
  assert.equal((await t.store.optedOut([template])).has(template), false, "132001 is not an opt-out");
  assert.equal((await t.store.heldPhones([held], t.clock.t)).has(held), true, "131049 is held");
  assert.equal((await t.store.heldPhones([template], t.clock.t)).has(template), false, "132001 is not held");
  t.clock.t += 25 * 3600_000;
  assert.equal((await t.store.heldPhones([held], t.clock.t)).has(held), false, "the hold ends after 24 hours");

  // The hold blocks the dry run; the 132001 number is not blocked by the failure.
  assert.ok(dry.blocked.some((b) => b.phone === held && b.reason === "cooldown"), "held number is blocked");
  assert.ok(!dry.blocked.some((b) => b.phone === template && b.reason !== "cooldown"), "template-fault number is not blocked");
});

test("the send log has one row per recipient with its result, across every campaign", async () => {
  const t = setup({ tier: "TIER_1K" });
  const id = await started(t, 3);
  t.g.failFor.set(phone(2), 131026);
  for (let i = 0; i < 20; i++) {
    const v = await advanceCampaign(t.deps, id, fast);
    if (v.status === "completed") break;
  }
  const rows = (await sendLog(t.deps)).filter((r) => r.campaign === id);
  assert.deepEqual(rows.map((r) => [r.phone, r.status]).sort(), [[phone(1), "sent"], [phone(2), "failed"], [phone(3), "sent"]].sort());
  assert.equal(rows.find((r) => r.phone === phone(2))?.errorCode, 131026);
  const xlsx = await sendLogXlsx(rows);
  assert.ok(xlsx.length > 0);
  const onlyThis = await sendLog(t.deps, [id]);
  assert.equal(onlyThis.length, rows.length);
});

const DAY = 24 * 60 * 60 * 1000;

/** Runs TEMPLATE to n numbers until the campaign completes. */
async function sentAll(t: ReturnType<typeof setup>, n: number) {
  const id = await started(t, n);
  for (let i = 0; i < 20; i++) {
    const v = await advanceCampaign(t.deps, id, fast);
    if (v.status === "completed") break;
  }
  assert.equal((await campaignReport(t.deps, id))?.status, "completed");
  return id;
}

test("the same template never goes to a number twice; a different one waits 14 days", async () => {
  const t = setup();
  await sentAll(t, 3);
  assert.deepEqual(Object.keys((await t.store.templatesSent([phone(1)])).get(phone(1)) ?? {}), [TEMPLATE.name], "the send is in the history");

  t.clock.t = NOW + 60 * DAY;
  const same = await createDryRun(t.deps, { template: TEMPLATE, rows: rows(3) });
  assert.equal(same.summary.accepted, 0);
  assert.equal(same.summary.byReason.same_template, 3, "even two months later");

  const OTHER = { name: "winter_offer", language: "ar" };
  t.clock.t = NOW + 13 * DAY;
  const early = await createDryRun(t.deps, { template: OTHER, rows: rows(3) });
  assert.equal(early.summary.accepted, 0);
  assert.equal(early.summary.byReason.cooldown, 3, "a different template inside 14 days");

  t.clock.t = NOW + 15 * DAY;
  const later = await createDryRun(t.deps, { template: OTHER, rows: rows(3) });
  assert.equal(later.summary.accepted, 3, "a different template after 14 days");
});

test("a number that got the template after the dry run is skipped at send time", async () => {
  const t = setup();
  const id = await started(t, 3);
  // Sent by hand (the send_template tool) between the check and the send.
  await t.store.recordTemplateSend(phone(2), TEMPLATE.name, NOW);
  for (let i = 0; i < 20; i++) {
    const v = await advanceCampaign(t.deps, id, fast);
    if (v.status === "completed") break;
  }
  assert.deepEqual(t.g.sends.map((x) => x.to), [phone(1), phone(3)]);
  assert.equal((await campaignReport(t.deps, id))?.skippedBy.same_template, 1);
});

test("template history backfill counts by default and writes only on apply", async () => {
  const t = setup();
  await sentAll(t, 2);
  // An older marketing template sent outside the campaigns page, only in the message cache.
  await t.store.saveMessage({ id: "wamid.old", waId: phone(9), direction: "out", type: "template", text: "*عنوان*\n\nهلا سارة، عرض الصيف لك فقط", timestamp: Math.floor((NOW - 20 * DAY) / 1000), status: "delivered", source: "api" });
  await t.store.saveMessage({ id: "wamid.util", waId: phone(8), direction: "out", type: "template", text: "رسالة خدمة", timestamp: Math.floor(NOW / 1000), status: "delivered", source: "api" });
  const graph = { listTemplates: async () => ({ data: [{ name: TEMPLATE.name, category: "MARKETING", components: [{ type: "BODY", text: "هلا {{1}}، عرض الصيف لك فقط" }] }] }) };

  const dry = await backfillTemplateHistory({ store: t.store, graph: graph as any });
  assert.equal(dry.applied, false);
  assert.equal(dry.found.campaigns, 2);
  assert.equal(dry.pairs, 3);
  assert.equal(dry.alreadyKnown, 2, "the campaign sends are already recorded");
  assert.equal(dry.toWrite, 1);
  assert.equal(dry.unmatchedMessages, 1, "the utility message matches no marketing template");
  assert.equal((await t.store.templatesSent([phone(9)])).size, 0, "a dry run writes nothing");

  const done = await backfillTemplateHistory({ store: t.store, graph: graph as any }, { apply: true });
  assert.equal(done.applied, true);
  assert.equal((await t.store.templatesSent([phone(9)])).get(phone(9))?.[TEMPLATE.name], NOW - 20 * DAY);
});
