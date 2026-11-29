// The merchant survey for the marketing number, as flows for the existing automation engine.
// A merchant who writes "تم" gets the survey; the choice (1, 2 or 3) decides the answer. Progress is kept
// in tags, so every step runs once. Medium and high sales are sent to activate the live offer; no file is asked for.
// Imported flows stay switched off until someone enables them, as with every imported flow.

import type { PortableFlow } from "./flows/portable";
import { FlowInput, type Flow } from "./flows/types";

const ACCOUNT = "official";

export const TAG = {
  wait: "استبيان: بانتظار الاختيار",
  answered: "استبيان: أجاب",
  file: "استبيان: بانتظار ملف الطلبات",
  received: "استبيان: وصل الملف",
  newStore: "تصنيف: متجر جديد",
  growth: "تصنيف: فرصة نمو",
  expansion: "تصنيف: فرصة توسع",
  review: "ملف طلبات: للمراجعة",
};

// "تم" as a word of its own: "تم.", "تم ✅", "تم، أبشر" count; "تماماً" does not.
const START = "^\\s*تم(?![\\u0621-\\u064A])";
const CHOICE = (n: number) => `^\\s*${n}(?!\\d)`;

// Medium and high sales get the same answer: activate the live offer from the app page (Zid link; the button label is up to 20 characters).
const OFFER = [
  "ممتاز! 💜",
  "",
  "نقدر نساعدك تكتشف فرص حقيقية لزيادة مبيعات متجرك من نفس الزوار والعملاء الحاليين، بمجرد تفعيل العرض اليوم راح يبدأ الذكاء الاصطناعي يحلل ويبيع بسهولة.",
  "",
  "{{فعّل العرض|https://apps.zid.sa/ar-sa/apps/1826}}",
].join("\n");

export const TEXT = {
  intro: [
    "أبشر، يسعدنا نساعدك في تنمية مبيعات متجرك من خلال زيادة 💜",
    "",
    "زيادة تساعدك على رفع حجم الطلب وزيادة متوسط قيمة السلة، من خلال استهداف رحلة عملائك الحالية وتشجيعهم على شراء منتجات أكثر في الطلب الواحد، دون الحاجة إلى إضافة منتجات جديدة أو تغيير طبيعة نشاطك.",
    "",
    "فكرتنا تشبه التجربة اللي نشوفها في نون وأمازون وكيتا؛ لما تظهر للعميل منتجات وعروض مرتبطة باهتمامه وقرارات شرائه، فيتحول كل طلب إلى فرصة لتحقيق مبيعات أعلى.",
    "",
    "حتى نقدر نحدد فرص النمو المناسبة لمتجرك، اختر الحالة الأقرب لك:",
    "",
    "1. متجر جديد ولم يبدأ باستقبال الطلبات.",
    "2. متجري لديه مبيعات ضعيفة إلى متوسطة، وأرغب في زيادة المبيعات ومتوسط قيمة السلة.",
    "3. متجري يحقق مبيعات عالية، وأرغب في زيادة الإيرادات والتوسع.",
    "",
    "رد برقم الخيار (1 أو 2 أو 3).",
  ].join("\n"),
  newStore: [
    "نشكرك على اهتمامك بزيادة وثقتك فينا 💜",
    "",
    "زيادة مصممة لمساعدة المتاجر اللي عندها طلبات ومبيعات فعلية على تحقيق إيرادات أعلى من زوارها وعملائها الحاليين.",
    "",
    "لذلك نفضّل أن تبدأ معنا بعد انطلاق مبيعات متجرك، حتى نتمكن من تحليل بيانات الطلبات وتحديد فرص حقيقية لزيادة حجم السلة وتحقيق نتائج ملموسة وقابلة للقياس.",
    "",
    "نتمنى لك بداية موفقة، ونسعد بانضمامك إلينا مستقبلاً! 🚀",
  ].join("\n"),
  growth: OFFER,
  expansion: OFFER,
};

/** The intro with the three options as reply buttons; where buttons cannot go out, the numbered list in the text does the same. */
export const BUTTONS = ["1 - متجر جديد", "2 - مبيعات متوسطة", "3 - مبيعات عالية"];
export const INTRO = `${TEXT.intro}\n\n{{choices|${BUTTONS.join("|")}}}`;

const AI_PROMPT = [
  "أنت زيد، مساعد نمو المبيعات في منصة زيادة، وتتواصل مع التجار عبر واتساب.",
  "أسلوبك سعودي احترافي، ودود، مختصر، ومحفّز، بدون مبالغة.",
  "زيادة تساعد المتاجر على رفع حجم الطلب ومتوسط قيمة السلة، باقتراح منتجات مرتبطة وعروض تشجع العميل على إضافة منتجات أكثر، دون إضافة منتجات جديدة أو تغيير نشاط المتجر.",
  "التاجر الآن في الاستبيان ولم يختر بعد بين: 1) متجر جديد بدون طلبات، 2) مبيعات ضعيفة إلى متوسطة، 3) مبيعات عالية.",
  "إذا سأل عن شيء آخر، أجب بإيجاز، ثم وجّهه للاختيار بالرقم 1 أو 2 أو 3.",
  "قواعد صارمة: لا تعد بنسبة نمو أو إيرادات مضمونة، ولا تخترع أرقاماً أو نتائج، ولا تطلب كلمة مرور أو بيانات دخول، ولا تطلب معلومات غير ضرورية.",
  "إذا لم تكن رسالة التاجر واضحة، اسأله سؤالاً توضيحياً واحداً.",
  "إذا طلب التحدث مع أحد من الفريق، قل إنك ستحوّله للمسؤول.",
].join("\n");

// maxPerHour is the most the schema allows: a campaign's "تم" buttons arrive in a burst, and each flow's default of 30 an hour would leave the rest without a reply.
const base = { account: ACCOUNT, mode: "auto" as const, stopOnMatch: true, match: "all" as const, maxPerHour: 1000 };
const text = (op: "regex" | "not_regex" | "contains" | "not_contains" | "equals" | "not_equals", value: string) => ({ field: "text" as const, op, value });
const tag = (op: "contains" | "not_contains", value: string) => ({ field: "tag" as const, op, value });

export function surveyFlows(): PortableFlow[] {
  return [
    {
      ...base,
      name: "استبيان: بدء عند تم",
      conditions: [text("regex", START), tag("not_contains", [TAG.wait, TAG.answered, TAG.file, TAG.received].join("،"))],
      actions: [
        { type: "reply", text: INTRO, quote: false },
        { type: "tag", tag: TAG.wait },
      ],
    },
    // A "تم" from a chat that is already in the survey gets the same approved intro again, and nothing else changes.
    ...[TAG.wait, TAG.answered, TAG.file, TAG.received].map((t) => ({
      ...base,
      name: `استبيان: تم مكررة، رد المقدمة (${t})`,
      conditions: [text("regex", START), tag("contains", t)],
      actions: [{ type: "reply", text: INTRO, quote: false }],
    })),
    {
      ...base,
      name: "استبيان: الخيار 1 (متجر جديد)",
      conditions: [tag("contains", TAG.wait), tag("not_contains", TAG.answered), text("regex", CHOICE(1))],
      actions: [
        { type: "reply", text: TEXT.newStore, quote: false },
        { type: "tag", tag: TAG.answered },
        { type: "tag", tag: TAG.newStore },
      ],
    },
    {
      ...base,
      name: "استبيان: الخيار 2 (مبيعات متوسطة)",
      conditions: [tag("contains", TAG.wait), tag("not_contains", TAG.answered), text("regex", CHOICE(2))],
      actions: [
        { type: "reply", text: TEXT.growth, quote: false },
        { type: "tag", tag: TAG.answered },
        { type: "tag", tag: TAG.growth },
      ],
    },
    {
      ...base,
      name: "استبيان: الخيار 3 (مبيعات عالية)",
      conditions: [tag("contains", TAG.wait), tag("not_contains", TAG.answered), text("regex", CHOICE(3))],
      actions: [
        { type: "reply", text: TEXT.expansion, quote: false },
        { type: "tag", tag: TAG.answered },
        { type: "tag", tag: TAG.expansion },
      ],
    },
    // A merchant already past the choice (answered, or sent the intro again) who taps a button gets that choice's approved answer
    // again, never the file reminder. Only the exact button title counts; a typed number after the choice means something else.
    ...([[TEXT.newStore, [TAG.newStore]], [TEXT.growth, [TAG.growth]], [TEXT.expansion, [TAG.expansion]]] as [string, string[]][]).map(([reply, tags], i) => ({
      ...base,
      name: `استبيان: ضغط زر ${i + 1} بعد الاختيار`,
      conditions: [tag("contains", TAG.answered), tag("not_contains", TAG.received), text("regex", `^\\s*${BUTTONS[i]}\\s*$`)],
      actions: [{ type: "reply", text: reply, quote: false }, ...tags.map((t) => ({ type: "tag", tag: t }))],
    })),
    {
      name: "استبيان: أسئلة أثناء الاختيار",
      account: ACCOUNT,
      mode: "auto",
      match: "all",
      stopOnMatch: true,
      maxPerHour: 1000,
      conditions: [tag("contains", TAG.wait), tag("not_contains", TAG.answered), { field: "type", op: "equals", value: "text" }, text("not_regex", "^\\s*(تم(?![\\u0621-\\u064A])|[123](?!\\d))")],
      actions: [{ type: "ai_reply", prompt: AI_PROMPT, quote: false, scope: "chat", context: 12, maxTokens: 500, knowledge: false }],
    },
  ] as PortableFlow[];
}

const SURVEY_PREFIX = "استبيان:";

/** The survey as live flows built from this code: always enabled, on the official number, answering automatically. */
export function builtinSurveyFlows(): Flow[] {
  return surveyFlows().map((f) => ({ ...FlowInput.parse(f), id: `builtin:${f.name}`, createdAt: 0, updatedAt: 0, activeFrom: 0 }) as Flow);
}

/**
 * The flows the official number runs: the survey from this code first, so a "تم" reaches it before any broader
 * flow can claim the message, then the stored flows. Stored flows named like a survey flow (an older import of
 * the same survey) are left out so nothing answers twice; they are not deleted. SURVEY_FLOWS=off turns this off.
 */
export function withSurveyFlows(stored: Flow[], env: Record<string, string | undefined> = process.env): Flow[] {
  if (env.SURVEY_FLOWS === "off") return stored;
  return [...builtinSurveyFlows(), ...stored.filter((f) => !f.name.startsWith(SURVEY_PREFIX))];
}
