import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryKV, Store, type StoredMessage } from "./store";
import { MemoryRawKV } from "./wa/auth";
import { runFlows, testFlow, type Channel, type EngineDeps } from "./flows/engine";
import { FlowInput, type Flow } from "./flows/types";
import { exportFlows, parseImport } from "./flows/portable";
import { builtinSurveyFlows, INTRO, surveyFlows, TAG, TEXT, withSurveyFlows } from "./survey-flows";

const NOW = 1_790_000_000_000;
const CHAT = "966500000001@s.whatsapp.net";

const channel: Channel = {
  account: "official", kind: "official", me: "966500000099",
  sendText: async () => "out1",
  react: async () => {},
  markRead: async () => {},
  resolveTarget: (to) => (to.includes("@") ? to : `${to.replace(/\D/g, "")}@s.whatsapp.net`),
};

const flows: Flow[] = surveyFlows().map((f) => ({ ...FlowInput.parse(f), id: f.name, createdAt: NOW, updatedAt: NOW, activeFrom: 0 }) as Flow);
const byName = (part: string) => flows.find((f) => f.name.includes(part))!;

function fixture() {
  const state = new MemoryRawKV();
  const deps: EngineDeps = { flows: [], state, store: new Store(new MemoryKV(), "p:"), channel };
  return { deps, state };
}

async function step(part: string, sample: { text?: string; type?: string }, tags: string[]) {
  const { deps } = fixture();
  return testFlow(byName(part), { text: sample.text ?? "", type: sample.type ?? "text", chat: CHAT, sender: "966500000001", tags }, deps, NOW);
}

test("the survey starts only on a word of its own, once", async () => {
  assert.equal((await step("بدء", { text: "تم ✅" }, [])).matched, true);
  assert.equal((await step("بدء", { text: "تم." }, [])).matched, true);
  assert.equal((await step("بدء", { text: "تماماً" }, [])).matched, false, "تماماً is not تم");
  assert.equal((await step("بدء", { text: "تم" }, [TAG.wait])).matched, false, "already in the survey");
});

test("each choice gets its own answer and category", async () => {
  assert.equal((await step("الخيار 1", { text: "1" }, [TAG.wait])).matched, true);
  assert.equal((await step("الخيار 2", { text: "2" }, [TAG.wait])).matched, true);
  assert.equal((await step("الخيار 3", { text: "3 نعم" }, [TAG.wait])).matched, true);
  assert.equal((await step("الخيار 2", { text: "2" }, [TAG.wait])).matched, true);
  assert.equal((await step("الخيار 1", { text: "2" }, [TAG.wait])).matched, false);
  assert.equal((await step("الخيار 1", { text: "1" }, [TAG.wait, TAG.answered])).matched, false, "answered once");
  assert.equal((await step("الخيار 1", { text: "1" }, [])).matched, true, "a typed 1 counts even when the intro set no tag");
  assert.equal((await step("الخيار 1", { text: "١" }, [])).matched, true, "Arabic digits count");
  assert.equal((await step("الخيار 1", { text: "10" }, [])).matched, false);
});

test("a side question during the choice gets the AI answer, a choice never does", async () => {
  assert.equal((await step("أسئلة", { text: "كم سعر الباقة؟" }, [TAG.wait])).matched, true);
  assert.equal((await step("أسئلة", { text: "2" }, [TAG.wait])).matched, false);
  assert.equal((await step("أسئلة", { text: "تم" }, [TAG.wait])).matched, false);
});

test("medium and high sales are sent to activate the offer, with no link (the campaign message carries it) and no file", async () => {
  assert.equal(TEXT.growth, TEXT.expansion);
  assert.ok(!/https?:|\{\{/.test(TEXT.growth), "no link or button markup");
  assert.ok(!/ملف|Excel|CSV/.test(TEXT.growth));
  const names = surveyFlows().map((f) => f.name);
  assert.ok(!names.some((n) => n.includes("استلام") || n.includes("تذكير")), "the file steps are gone");
  for (const n of ["الخيار 2", "الخيار 3"]) {
    const acts = byName(n).actions.filter((a) => a.type === "tag").map((a) => (a as { tag: string }).tag);
    assert.ok(!acts.includes(TAG.file), "no one is left waiting for a file");
  }
});

test("the flows survive the export and import round trip, and the import warns that they start as drafts", () => {
  const back = parseImport(JSON.stringify(exportFlows(flows)));
  assert.equal(back.flows.length, flows.length);
  assert.equal((back.flows[0]?.actions ?? [])[0]?.type, "reply");
  assert.ok(back.warnings.some((w) => w.includes("مسودة")));
});

function live(over: Partial<EngineDeps> = {}) {
  const sent: string[] = [];
  const ch: Channel = { ...channel, sendText: async (_chat, text) => (sent.push(text), "out" + sent.length) };
  const state = new MemoryRawKV();
  const deps: EngineDeps = { flows: surveyFlows().map((f) => ({ ...FlowInput.parse(f), id: f.name, createdAt: NOW, updatedAt: NOW, activeFrom: 0 }) as Flow), state, store: new Store(new MemoryKV(), "p:"), channel: ch, ...over };
  return { deps, sent, state };
}

function incoming(id: string, text: string, later = 0): StoredMessage {
  return { id, waId: CHAT, direction: "in", type: "text", text, timestamp: Math.floor(NOW / 1000) + later, sender: "966500000001", senderName: "Sara" };
}

test("a failing AI answer sends nothing to the merchant; the survey stays on the choice", async () => {
  let aiCalls = 0;
  const { deps, sent } = live({ ai: async () => { aiCalls++; throw new Error("model down"); } });
  const start = incoming("s1", "تم");
  await deps.store.saveMessage(start);
  await runFlows(deps, [start], NOW);
  assert.equal(sent.length, 1, "the intro is sent");

  const question = incoming("q1", "كم سعر الباقة؟", 60);
  await deps.store.saveMessage(question);
  const logs = await runFlows(deps, [question], NOW);
  assert.equal(aiCalls, 1, "the model was actually asked");
  assert.equal(sent.length, 1, "nothing is sent when the AI call throws");
  assert.ok(logs.length > 0, "the run is logged");
});

test("two 'تم' arriving together each get exactly one reply", async () => {
  const { deps, sent } = live();
  const a = incoming("t1", "تم");
  const b = incoming("t2", "تم ✅", 1);
  await deps.store.saveMessage(a);
  await deps.store.saveMessage(b);
  await Promise.all([runFlows(deps, [a], NOW), runFlows(deps, [b], NOW)]);
  assert.equal(sent.length, 2, "each تم gets a reply");
  assert.ok(sent.every((t) => t === INTRO), "the first is the intro; the second is the same approved reply");
});

test("a تم from a chat already in the survey gets the same intro, and the tags stay as they are", async () => {
  for (const t of [TAG.wait, TAG.answered, TAG.file, TAG.received]) {
    const { deps } = fixture();
    const flow = flows.find((f) => f.name.includes(`(${t})`))!;
    const r = await testFlow(flow, { text: "تم", type: "text", chat: CHAT, sender: "966500000001", tags: [t] }, deps, NOW);
    assert.equal(r.matched, true, `تم with ${t}`);
    assert.equal(r.actions[0]?.type, "reply");
  }
  assert.equal((await step("تم مكررة", { text: "تماماً" }, [TAG.wait])).matched, false);
});

const stored = (name: string, text: string): Flow => ({ ...FlowInput.parse({ name, account: "official", mode: "auto", stopOnMatch: true, conditions: [], actions: [{ type: "reply", text, quote: false }] }), id: name, createdAt: NOW, updatedAt: NOW, activeFrom: 0 }) as Flow;

test("the survey runs from the code: first in order, an older import of it is left out, and the off switch works", () => {
  const all = withSurveyFlows([stored("رد عام", "generic"), stored("استبيان: بدء عند تم", "old copy")], {});
  assert.equal(all.length, builtinSurveyFlows().length + 1);
  assert.ok(all.slice(0, builtinSurveyFlows().length).every((f) => f.name.startsWith("استبيان:") && f.enabled && f.account === "official" && f.mode === "auto"));
  assert.equal(all.at(-1)?.name, "رد عام");
  assert.ok(!all.some((f) => f.actions.some((a) => a.type === "reply" && a.text === "old copy")));
  assert.equal(withSurveyFlows([stored("رد عام", "generic")], { SURVEY_FLOWS: "off" }).length, 1);
});

test("a تم reaches the survey before a broader flow can claim it", async () => {
  const { deps, sent } = live({ flows: withSurveyFlows([stored("رد عام", "generic")], {}) });
  const m = incoming("p1", "تم");
  await deps.store.saveMessage(m);
  await runFlows(deps, [m], NOW);
  assert.deepEqual(sent, [INTRO]);
});

test("a burst of تم from many merchants all get a reply, past the old 30 an hour", async () => {
  const { deps, sent } = live({ flows: withSurveyFlows([], {}) });
  const msgs = Array.from({ length: 45 }, (_, i): StoredMessage => ({ ...incoming(`b${i}`, "تم"), waId: `96651000${String(i).padStart(4, "0")}@s.whatsapp.net`, sender: `96651000${String(i).padStart(4, "0")}` }));
  for (const m of msgs) await deps.store.saveMessage(m);
  await runFlows(deps, msgs, NOW);
  assert.equal(sent.length, 45);
});

test("the intro goes out as three reply buttons, and as the same text where buttons cannot", async () => {
  const { replyButtons, replyButtonsPayload, plainLinks } = await import("./flows/links");
  const b = replyButtons(INTRO)!;
  assert.deepEqual(b.titles, ["1 - متجر جديد", "2 - مبيعات متوسطة", "3 - مبيعات عالية"]);
  assert.equal(b.body, TEXT.intro);
  const p = replyButtonsPayload(b) as { interactive: { type: string; action: { buttons: { reply: { id: string; title: string } }[] } } };
  assert.equal(p.interactive.type, "button");
  assert.deepEqual(p.interactive.action.buttons.map((x) => x.reply.id), ["choice_1", "choice_2", "choice_3"]);
  assert.equal(plainLinks(INTRO), TEXT.intro, "the fallback is the approved text, unchanged");
  // every button title is answered by its flow: the tap arrives as the title
  for (const [i, t] of b.titles.entries()) assert.ok(new RegExp(`^\\s*${i + 1}(?!\\d)`).test(t));
});

test("reply buttons reject more than three, repeats and long titles", async () => {
  const { replyButtons } = await import("./flows/links");
  assert.equal(replyButtons("x {{choices|a|b|c|d}}"), null);
  assert.equal(replyButtons("x {{choices|a|a}}"), null);
  assert.equal(replyButtons("x {{choices|" + "ط".repeat(21) + "}}"), null);
  assert.equal(replyButtons("no buttons"), null);
});

test("the Cloud API channel sends buttons, saves them, and falls back to text when they are rejected", async () => {
  const { officialChannel } = await import("./flows/sync");
  const calls: Record<string, unknown>[] = [];
  const saved: string[] = [];
  const mk = (rejectInteractive: boolean) =>
    officialChannel({
      base: {} as never,
      state: {} as never,
      normalize: (p: string) => p,
      store: { window: async () => ({ windowOpen: true }), saveMessage: async (m: { type: string }) => void saved.push(m.type) } as never,
      graph: {
        markRead: async () => ({}),
        sendMessage: async (_to: string, payload: Record<string, unknown>) => {
          calls.push(payload);
          if (rejectInteractive && payload.type === "interactive") throw new Error("rejected");
          return { messageId: `w${calls.length}` };
        },
      },
    });
  await mk(false).sendText!("966500000001", INTRO);
  assert.equal(calls.at(-1)!.type, "interactive");
  assert.equal(saved.at(-1), "interactive");
  calls.length = 0;
  await mk(true).sendText!("966500000001", INTRO);
  assert.deepEqual(calls.map((c) => c.type), ["interactive", "text"]);
  assert.equal((calls[1].text as { body: string }).body, TEXT.intro);
  assert.equal(saved.at(-1), "text");
});

test("a button tap after the choice gets that choice's approved answer, never anything else", async () => {
  const { BUTTONS } = await import("./survey-flows");
  const past = [TAG.wait, TAG.answered, TAG.growth];
  assert.equal((await step("ضغط زر 1", { text: BUTTONS[0] }, past)).matched, true);
  assert.equal((await step("ضغط زر 2", { text: BUTTONS[1] }, past)).matched, true);
  assert.equal((await step("ضغط زر 1", { text: "1" }, past)).matched, false, "a typed number is not a button");
  assert.equal((await step("ضغط زر 1", { text: BUTTONS[0] }, [])).matched, true, "even with no survey tag at all");
});

test("through the engine: after choosing 2, tapping the new-store button gets the new-store text and no file reminder", async () => {
  const { deps, sent } = live();
  const run = async (m: StoredMessage) => { await deps.store.saveMessage(m); await runFlows(deps, [m], NOW); };
  await run(incoming("a1", "تم"));
  await run(incoming("a2", "2", 60));
  await run(incoming("a3", "1 - متجر جديد", 120));
  assert.deepEqual(sent, [INTRO, TEXT.growth, TEXT.newStore]);
  await run(incoming("a4", "شكرا", 180));
  assert.equal(sent.length, 3, "a new-store merchant is not asked for a file");
});
