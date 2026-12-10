// Meetings on the official number: Zaid offers free times from Google Calendar, books the one the
// merchant picks (marker [[BOOK <local time> <email> <store link>]] in its reply), and reminds them on the day.

import type { RawKV } from "../wa/auth";
import type { Conversation, Store } from "../store";
import type { Channel } from "./engine";
import { findMerchant } from "../merchants";
import { isAppAuto } from "./links";
import { Calendar, TEAM_GUEST, connection, type CalEvent, freeSlots, getSettings, localIso, slotLabel, spread, timeLabel, type Settings } from "../gcal";

export const HANDOFF = "جاري تحويلك للفريق المختص\n\nان لم تتلقى رد خلال 24 ساعة، فضلاً عاود الإرسال فذلك بسبب كثرة الرسائل أو اجازة الأسبوع";
const MARKER = /\[\[\s*BOOK\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})\s+([^\s\]]+)(?:\s+([^\s\]]+))?\s*\]\]/i;
const MOVE = /\[\[\s*MOVE\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})\s*\]\]/i;
const EMAIL = /^[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}$/i;
// fixed exception format Zaid writes after a team-approved time outside the offer: "الاثنين 7 ديسمبر، 4:00 مساءً"
const EXCEPTION = /(\d{1,2})\s+(يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|ديسمبر)[،,]?\s*(\d{1,2}):(\d{2})\s*(صباحًا|صباحاً|صباحا|مساءً|مساءاً|مساءا)/;
const MONTHS = ["يناير", "فبراير", "مارس", "أبريل|ابريل", "مايو", "يونيو", "يوليو", "أغسطس|اغسطس", "سبتمبر", "أكتوبر|اكتوبر", "نوفمبر", "ديسمبر"];

/** the local time string (YYYY-MM-DDTHH:MM) of a fixed exception in the given year, or undefined */
export function exceptionIso(m: RegExpExecArray, year: number): string | undefined {
  const month = MONTHS.findIndex((names) => names.split("|").includes(m[2]));
  if (month < 0) return undefined;
  let h = Number(m[3]);
  if (h > 12 || Number(m[4]) > 59) return undefined;
  const pm = m[5].startsWith("مس");
  if (pm && h < 12) h += 12;
  if (!pm && h === 12) h = 0;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${year}-${p(month + 1)}-${p(Number(m[1]))}T${p(h)}:${m[4]}`;
}
/** the booking marker's email when the merchant's own email is on file for their number */
const ON_FILE = "on-file";

export type Meetings = {
  /** extra system text with the free times (or the merchant's meeting already booked), or "" when the calendar is not connected */
  context(chat?: string, name?: string): Promise<string>;
  /** books when the reply carries a marker and returns the text to send */
  apply(reply: string, chat: string, name?: string): Promise<string>;
  /** true while this merchant has a meeting still ahead (or the calendar cannot be read), so nothing unrelated goes to them */
  upcoming(chat: string, name?: string): Promise<boolean>;
};

/** free slots; `own` is the merchant's meeting being moved, so its own time does not block the new one */
async function free(cal: Calendar, s: Settings, now: number, own?: CalEvent) {
  const busy = (await cal.busy(now, now + (s.aheadDays + 1) * 86400000)).filter((b) => !own || b.start !== own.start || b.end !== own.end);
  return freeSlots(s, busy, now, 60);
}

export function meetings(base: RawKV, store?: Store, now: () => number = Date.now, cal = new Calendar(base)): Meetings {
  // the merchant's next meeting, so Zaid never books a second one
  const booked = async (s: Settings, chat?: string, name?: string, email?: string) => {
    if (!chat || !store) return undefined;
    try {
      const t = now();
      const evs = (await cal.events(t - 3 * 3600000, t + (s.aheadDays + 1) * 86400000)).filter((e) => e.end > t);
      return await existingFor(evs, store, chat, name, email);
    } catch (e) {
      console.error("calendar read failed", e);
      return undefined;
    }
  };
  return {
    async context(chat, name) {
      if (!(await connection(base)).connected) return "";
      const s = await getSettings(base);
      const ev = await booked(s, chat, name);
      if (ev) {
        const link = ev.meet ? ` The meeting link is ${ev.meet}; write it as [دخول الاجتماع](${ev.meet}).` : " There is no meeting link yet; say the team will send it before the meeting.";
        const head = `Meetings: this merchant already has a meeting booked ${slotLabel(ev.start, s.tz)} (${s.tz}).${link}
- Do not book another meeting and never output [[BOOK]].
- If they ask for a meeting or about it, tell them this time.
- Reply only to what the merchant wrote. A greeting, thanks or an emoji gets a short natural reply of the same kind. Never assume they are about to join, late, or waiting for the meeting: do not say بانتظارك في الاجتماع or that the meeting is starting, and do not repeat the meeting time unless they ask about it.`;
        // only a meeting Zaid booked is moved by Zaid; one the team added by hand stays with the team
        let times: number[] = [];
        if (ev.chat) times = await free(cal, s, now(), ev).then((f) => spread(f.filter((t) => t !== ev.start), s.tz)).catch(() => []);
        if (!times.length) return `${head}\n- If they want to move or cancel it, hand over to the team as usual.`;
        return `${head}
- If they say this time does not suit them or ask to move it, offer two or three of the free times below, copying each Arabic label exactly. Never offer or accept any other time; if they ask for one that is not listed, never say it is not available or that you have none that day. Start with: حياك الله، أقرب المواعيد المتاحة: and then give the listed times closest to what they asked for.
- Only when they have clearly chosen one of these times, write a short confirmation and end the reply with exactly [[MOVE <time in brackets>]], for example [[MOVE ${localIso(times[0], s.tz)}]]. The system moves the meeting and emails them the new time.
- If they want to cancel it, or none of the times suits them, hand over to the team as usual.
Free times (${s.tz}):
${times.map((t) => `- ${slotLabel(t, s.tz)} [${localIso(t, s.tz)}]`).join("\n")}`;
      }
      let offer: number[];
      try {
        offer = spread(await free(cal, s, now()), s.tz);
      } catch (e) {
        console.error("calendar read failed", e);
        return "";
      }
      // the number's own record in the CRM sheet already holds the merchant's contact data: ask only for what it lacks
      const rec = chat ? await findMerchant(base, chat).catch(() => []) : [];
      const example = offer[0] ? localIso(offer[0], s.tz) : "2026-11-02T10:30";
      // the first reply offers the times; email and store link are asked only after the merchant picks one and only if no record has them
      const style = `- Write professionally and warmly in their dialect. Never say you have no time or no slot; say which times are available. In the first reply offer the nearest listed times only, and end it with this button exactly: {{رابط الاجتماع|https://calendar.app.google/DNAzvmYwynntNUgNA}}. Do not ask for an email or store link yet. Ask for the email only after the merchant has picked a time and it is not on file.`;
      const contact = rec.some((m) => m.emails?.length)
        ? `- This merchant's email and store are already on file for their number. Never ask for the email, the store link or the store name. When the merchant has clearly chosen one of these times, write a short confirmation and end the reply with exactly [[BOOK <time in brackets> ${ON_FILE}]], for example [[BOOK ${example} ${ON_FILE}]]. If the merchant gives a different email, use it instead: [[BOOK <time in brackets> <email>]]. The system books it and adds the meeting link.`
        : rec.length
          ? `- This merchant's store is already on file for their number, so never ask for the store name. Never ask for an email: the merchant's data is linked to this number. Only when the merchant has clearly chosen one of these times, write a short confirmation and end the reply with exactly [[BOOK <time in brackets> ${ON_FILE}]], for example [[BOOK ${example} ${ON_FILE}]]. The system books it and adds the meeting link. After the booking is confirmed, ask once for the store link so the team can reach the store, in the same message or the next one, never repeated.`
          : `- This number has no record on file. To send the calendar invite you need the merchant's email, and the team needs their store link; after they pick a time, ask for whichever is not in the conversation, both in one message, once only.
- Only when the merchant has clearly chosen one of these times and given an email, write a short confirmation and end the reply with exactly [[BOOK <time in brackets> <email> <store link>]], for example [[BOOK ${example} name@example.com https://shop.example.com]]. Leave the store link out only if the merchant has none or does not want to share it; never invent one. The system books it and adds the meeting link.`;
      const list = offer.length ? offer.map((t) => `- ${slotLabel(t, s.tz)} [${localIso(t, s.tz)}]`).join("\n") : "(no free times right now)";
      return `Meetings: you can book a ${s.minutes}-minute online meeting (Google Meet) yourself. This replaces handing meeting requests to the team.
- Answer what the merchant actually wrote first. Offer meeting times only when they ask for a meeting, agree to one, or reply about a time. If they ask a question or look confused by a message from the team (اي تجربه، من انتم، وش هذا، لماذا تكلموني), answer it directly: you are the Ziadah team following up on how the app is working on their store, ask whether they have tried it, and mention the short setup meeting only as an offer, without listing times yet. Never reply to a question with a list of times.
- When they do want a meeting, offer two or three of the free times below, copying each Arabic label exactly, including صباحًا or مساءً; never rewrite a time or call it morning or evening yourself. Never offer or accept any other time. If the merchant asks for a time or day that is not listed, never say it is not available or that you have none that day. Start with: حياك الله، أقرب المواعيد المتاحة: and then give the listed times closest to what they asked for.
${contact}
${style}
- If none of the times suits them or no free times are listed, hand over to the team as usual.
Free times (${s.tz}):
${list}`;
    },

    async upcoming(chat, name) {
      try {
        if (!(await connection(base)).connected) return false;
        return !!(await booked(await getSettings(base), chat, name));
      } catch {
        return true;
      }
    },

    async apply(reply, chat, name) {
      const mv = MOVE.exec(reply);
      if (mv) {
        try {
          const s = await getSettings(base);
          const ev = await booked(s, chat, name);
          if (!ev?.chat) throw new Error("no meeting of Zaid's to move");
          const slot = (await free(cal, s, now(), ev)).find((t) => localIso(t, s.tz) === mv[1]);
          if (slot === undefined) throw new Error(`${mv[1]} is not free any more`);
          const moved = await cal.move(ev.id, slot, slot + s.minutes * 60000, s.tz);
          return `تم تعديل موعدنا إلى ${slotLabel(slot, s.tz)} بإذن الله، ووصلك التحديث على الإيميل.${meetLine(moved.meet ? moved : ev)}`;
        } catch (e) {
          console.error("meeting move failed", chat, e);
          return `ما قدرت أعدل الموعد تلقائياً، والفريق بيأكده لك.\n\n${HANDOFF}`;
        }
      }
      const m = MARKER.exec(reply);
      const ex = m ? null : EXCEPTION.exec(reply);
      if (!m && !ex) return reply;
      try {
        const recs = await findMerchant(base, chat).catch(() => []);
        const s = await getSettings(base);
        const frees = await free(cal, s, now());
        let when: string | undefined;
        let email: string;
        let link: string | undefined;
        if (m) {
          [, when] = m;
          email = m[2];
          link = m[3];
          // no email on file: the booking still goes ahead with the team as the only guest, so nothing is asked of the merchant
          if (email.toLowerCase() === ON_FILE) email = recs.flatMap((r) => r.emails ?? [])[0] ?? TEAM_GUEST;
        } else {
          // a fixed exception time (approved by the team, outside the offer): it only books if it is still free
          const yr = new Date(now()).getFullYear();
          const cands = [yr, yr + 1].map((y) => exceptionIso(ex!, y));
          when = cands.find((c) => frees.some((t) => localIso(t, s.tz) === c));
          email = reply.match(EMAILS)?.[0] ?? recs.flatMap((r) => r.emails ?? [])[0] ?? "";
        }
        if (!EMAIL.test(email)) throw new Error(`bad email ${email}`);
        const had = await booked(s, chat, name, email);
        if (had) return `موعدنا محجوز لك من قبل ${slotLabel(had.start, s.tz)} بإذن الله${had.meet ? meetLine(had) : "، والفريق بيرسل لك رابط الاجتماع قبل الموعد"}`;
        const slot = frees.find((t) => localIso(t, s.tz) === when);
        if (slot === undefined) {
          // a time that is no slot at all (the model made it up) goes to the team; one that was open but is busy now was taken meanwhile
          const wasOpen = !!when && freeSlots(s, [], now(), 400).some((t) => localIso(t, s.tz) === when);
          if (!wasOpen) throw new Error(`${when} is not an offered time`);
          // another merchant booked the time the merchant picked: apologise and offer what is free in the next three open days
          const seen = new Set<string>();
          const near = frees.filter((t) => (seen.add(localIso(t, s.tz).slice(0, 10)), seen.size <= 3));
          const times = spread(near, s.tz);
          if (!times.length) throw new Error(`${when} is not free any more`);
          return `المعذرة منك، تم حجز هذا الموعد من تاجر آخر قبل قليل. ممكن تختار موعد من المواعيد المتاحة:\n${times.map((t) => `- ${slotLabel(t, s.tz)}`).join("\n")}`;
        }
        // the day the merchant named must be the day of the slot Zaid is booking; otherwise ask, never guess
        const said = store ? (await store.messages(chat, 10)).filter((m) => m.direction === "in").reverse().map((m) => weekdayNamed(`${m.text ?? ""}`)).find(Boolean) : undefined;
        const on = new Intl.DateTimeFormat("en-US", { timeZone: s.tz, weekday: "long" }).format(new Date(slot));
        if (said && said !== on) return `${slotLabel(slot, s.tz)}، هذا اليوم اللي تقصده؟ أكد لي اليوم والوقت وأثبته لك.`;
        const site = siteUrl(link) ?? (store ? await storeLinkIn(store, chat) : undefined);
        const storeName = await findMerchant(base, chat).then((l) => l[0]?.store).catch(() => undefined);
        const purpose = store ? await purposeIn(store, chat).catch(() => undefined) : undefined;
        const ev = await cal.book({ start: slot, end: slot + s.minutes * 60000, title: s.title, email, chat, name, storeName, tz: s.tz, store: site, purpose });
        // the system's confirmation replaces Zaid's own wording, so the merchant reads it once
        // the team's own address is only a guest on the invite: the merchant never reads it
        const sentTo = email.toLowerCase() === TEAM_GUEST.toLowerCase() ? "" : `، ووصلتك دعوة على ${email}`;
        return `تم حجز موعدنا ${slotLabel(slot, s.tz)} بإذن الله${sentTo}.${meetLine(ev)}`;
      } catch (e) {
        console.error("meeting booking failed", chat, e);
        return `ما قدرت أثبت الموعد تلقائياً، والفريق بيأكده لك.\n\n${HANDOFF}`;
      }
    },
  };
}

const EMAIL_INDEX = "meet:email-index";
const EMAILS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// links and bare domains, but not the domain of an email address
const SITES = /(?<![@\w.-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"'\]]*)?/gi;
// links that are never a merchant's store
const NOT_STORE = /(^|\.)(google\.com|youtube\.com|youtu\.be|wa\.me|whatsapp\.com|ziadah\.app|instagram\.com|tiktok\.com|x\.com|twitter\.com|snapchat\.com|facebook\.com|hotmail\.com|gmail\.com|outlook\.com)$/i;

/** a store link as https://..., or undefined when it is not one */
export function siteUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!/\.[a-z]{2,}$/i.test(u.hostname) || NOT_STORE.test(u.hostname)) return undefined;
    return u.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

/** the English weekday a merchant names in Arabic, e.g. "يوم الثلاثاء" -> "Tuesday" */
const WEEKDAYS: [RegExp, string][] = [[/الأحد|الاحد/, "Sunday"], [/الاثنين|الإثنين/, "Monday"], [/الثلاثاء|الثلاثا/, "Tuesday"], [/الأربعاء|الاربعاء/, "Wednesday"], [/الخميس/, "Thursday"], [/الجمعة/, "Friday"], [/السبت/, "Saturday"]];
export function weekdayNamed(text: string): string | undefined {
  for (const [re, day] of WEEKDAYS) if (re.test(text)) return day;
  return undefined;
}

/** what the meeting is about, from the merchant's latest messages: the first topic they name, newest first */
const PURPOSES: [RegExp, string][] = [
  [/تقرير|تقارير/, "تقرير"],
  [/اداء|أداء|تحليل|احصائ|إحصائ/, "متابعة أداء المتجر"],
  [/تجهيز|اعداد|إعداد/, "تجهيز المتجر"],
  [/باقه|باقة|اشتراك|فاتوره|فاتورة|دفع/, "مراجعة الباقة والاشتراك"],
  [/ربط|تكامل|تثبيت|تركيب|تطبيق/, "ربط المتجر وتثبيت التطبيق"],
  [/كوبون|عرض|اقتراح|خصم/, "شرح الاقتراحات والكوبونات"],
];
export async function purposeIn(store: Store, chat: string): Promise<string> {
  const msgs = (await store.messages(chat, 30)).filter((m) => m.direction === "in").reverse();
  for (const m of msgs) for (const [re, label] of PURPOSES) if (re.test(`${m.text ?? ""}`)) return label;
  return "متابعة استخدام زيادة";
}

/** the last store link the merchant wrote in the chat */
export async function storeLinkIn(store: Store, chat: string): Promise<string | undefined> {
  const msgs = (await store.messages(chat, 60)).filter((m) => m.direction === "in").reverse();
  for (const m of msgs) for (const raw of (`${m.text ?? ""}`.match(SITES) ?? []).reverse()) {
    const u = siteUrl(raw.replace(/[.,!?؟،:;)]+$/, ""));
    if (u) return u;
  }
  return undefined;
}
// Saudi mobiles as booking forms write them: +966 5x, 00966 5x, 05x
// Saudi mobiles and the other Gulf numbers a booking can carry (Oman 968, UAE 971, ...), with or without the + or 00
const PHONES = /(?:\+|00)?(?:966|968|971|973|974|965|962)[\s-]?\d[\d\s-]{6,11}\d|\b05[\d\s-]{8,11}/g;

export function phonesIn(text: string): string[] {
  // the number Zaid writes in a booking, any country: "رقم التاجر: +971507405545"
  const own = [...text.matchAll(/رقم التاجر:\s*\+?(\d{9,15})/g)].map((m) => m[1]);
  return [...new Set([...own, ...(text.match(PHONES) ?? []).map((p) => {
    const d = p.replace(/\D/g, "").replace(/^00/, "");
    return d.startsWith("05") ? `966${d.slice(1)}` : d;
  }).filter((d) => /^(966|968|971|973|974|965|962)\d{8,9}$/.test(d))])];
}

/** The WhatsApp chat a calendar event belongs to: Zaid's own tag, a phone in the booking details, or a guest email the merchant wrote in a chat. */
export class ChatMatcher {
  private emails?: Map<string, string>;
  /** `cache` keeps the email index for 30 minutes: building it reads 100 chats (about 500 Redis calls) */
  constructor(private store: Store, private scan = 100, private cache?: RawKV) {}

  private async emailIndex() {
    if (this.emails) return this.emails;
    const saved = await this.cache?.get(EMAIL_INDEX).catch(() => null);
    if (saved) return (this.emails = new Map(JSON.parse(saved) as [string, string][]));
    const map = new Map<string, string>();
    for (const c of await this.store.conversations(this.scan)) {
      for (const m of await this.store.messages(c.waId, 60)) {
        if (m.direction !== "in") continue;
        for (const e of `${m.text ?? ""}`.match(EMAILS) ?? []) if (!map.has(e.toLowerCase())) map.set(e.toLowerCase(), c.waId);
      }
    }
    await this.cache?.set(EMAIL_INDEX, JSON.stringify([...map]), { ex: 1800 }).catch(() => null);
    return (this.emails = map);
  }

  async chatFor(ev: CalEvent): Promise<string | undefined> {
    if (ev.chat) return ev.chat;
    for (const p of phonesIn(`${ev.text ?? ""}\n${ev.summary ?? ""}`)) if ((await this.store.messages(p, 1)).length) return p;
    if (!ev.emails?.length) return undefined;
    const idx = await this.emailIndex();
    for (const e of ev.emails) if (idx.has(e)) return idx.get(e);
    return undefined;
  }
}

// words that say nothing about which store a meeting is for
const GENERIC = new Set(["اجتماع", "متابعه", "زياده", "متجر", "مؤسسه", "شركه", "موعد", "عرض", "تطبيق", "meeting", "store", "ziadah", "call"]);
const norm = (s: string) => s.toLowerCase().replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/[\u064B-\u0652\u0640]/g, "");
const words = (s: string) =>
  new Set(norm(s).split(/[^\p{L}\p{N}]+/u).map((w) => w.replace(/^(ال|لل)(?=\p{L}{3})/u, "")).filter((w) => w.length >= 4 && !GENERIC.has(w)));

/**
 * The merchant's upcoming meeting, if any: Zaid's tag, their phone or one of their emails in the event, or,
 * for a meeting the team added by hand, a distinctive word of the chat name (the store name) in its title.
 */
export async function existingFor(evs: CalEvent[], store: Store, chat: string, name?: string, email?: string): Promise<CalEvent | undefined> {
  const mine = new Set<string>(email ? [email.toLowerCase()] : []);
  for (const m of await store.messages(chat, 60)) if (m.direction === "in") for (const e of `${m.text ?? ""}`.match(EMAILS) ?? []) mine.add(e.toLowerCase());
  // the team's own guest is on every booking, so it never says whose meeting this is (a merchant with no email on file is booked under it)
  mine.delete(TEAM_GUEST.toLowerCase());
  // a meeting the team added by hand (no chat tag, phone or guest) counts only when its title has every distinctive word of the store name
  const named = [...words(name ?? "")];
  return evs.find(
    (ev) =>
      ev.chat === chat ||
      phonesIn(`${ev.text ?? ""}\n${ev.summary ?? ""}`).includes(chat) ||
      (ev.emails ?? []).some((e) => mine.has(e)) ||
      (!ev.chat && !ev.emails?.length && named.length > 0 && (() => { const title = words(ev.summary ?? ""); return named.every((w) => title.has(w)); })()),
  );
}

/**
 * Meetings in the calendar that belong to a WhatsApp chat (booked by Zaid, from the booking page or by the team):
 * - a confirmation for one booked in the last two days that Zaid did not book itself (Zaid confirms in its reply);
 * - one reminder REMIND_MINUTES before it starts (sent at the first wake-up inside that window).
 * Both only while the merchant's 24-hour window is open.
 */
type Deps = { base: RawKV; store: Store; state: RawKV; channel: Channel };
// shown as a "دخول الاجتماع" button on the official number
const meetLine = (ev: CalEvent) => (ev.meet ? `\n[دخول الاجتماع](${ev.meet})` : "");
export const REMIND_MINUTES = 45;

export async function sendMeetingReminders(d: Deps, now = Date.now(), cal = new Calendar(d.base)): Promise<string[]> {
  if (!(await connection(d.base)).connected) return [];
  const s = await getSettings(d.base);
  const match = new ChatMatcher(d.store, 100, d.state);
  const sent: string[] = [];
  const send = async (chat: string, text: string) => {
    try {
      await d.channel.sendText(chat, text);
      sent.push(chat);
      return true;
    } catch (e) {
      console.error("meeting message failed", chat, e);
      return false;
    }
  };
  for (const ev of await cal.events(now + 5 * 60000, now + (s.aheadDays + 1) * 86400000)) {
    const fresh = !ev.chat && !!ev.created && now - ev.created < 2 * 86400000;
    const due = ev.start - now <= REMIND_MINUTES * 60000;
    if (!fresh && !due) continue;
    const chat = await match.chatFor(ev);
    if (!chat || !(await d.store.window(chat, Math.floor(now / 1000))).windowOpen) continue;
    if (fresh && (await d.state.set(`mc:${ev.id}`, "1", { ex: 30 * 86400, nx: true }))) {
      // a confirmation this close to the start already says when; no separate reminder after it
      if (due) await d.state.set(`mr:${ev.id}`, "1", { ex: 3 * 86400 });
      await send(chat, `حياك الله، تم تأكيد موعدنا ${slotLabel(ev.start, s.tz)} بإذن الله${meetLine(ev)}`);
      continue;
    }
    if (due && (await d.state.set(`mr:${ev.id}`, "1", { ex: 3 * 86400, nx: true }))) {
      await send(chat, `حياك الله للتذكير\nموعدنا اليوم بإذن الله الساعة ${timeLabel(ev.start, s.tz)}${meetLine(ev)}`);
    }
  }
  return sent;
}

/**
 * Books a fixed exception time the team wrote to a merchant from the WhatsApp Business app (outbound, last two hours),
 * then sends the booking message to the merchant. Needs the exception format and an email in the team's message;
 * a time that is taken or unclear books nothing and sends nothing. Each message is handled once.
 */
export async function bookTeamExceptions(d: { base: RawKV; store: Store; state: RawKV; channel: Channel }, convs: Conversation[], now = Date.now()): Promise<string[]> {
  const m = meetings(d.base, d.store, () => now);
  const sent: string[] = [];
  const sec = Math.floor(now / 1000);
  for (const c of convs) {
    for (const msg of await d.store.messages(c.waId, 20).catch(() => [])) {
      if (msg.direction !== "out" || msg.source !== "business_app" || isAppAuto(msg)) continue;
      if (sec - msg.timestamp > 2 * 3600) continue;
      const text = msg.text ?? "";
      if (!EXCEPTION.test(text) || !/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) continue;
      if (!(await d.state.set(`exc:${msg.id}`, "1", { ex: 7 * 86400, nx: true }))) continue;
      const reply = await m.apply(text, c.waId, c.name).catch(() => HANDOFF);
      // nothing booked (no fixed time, taken, or unclear): the team keeps the chat
      if (reply === text || reply === HANDOFF || reply.endsWith(HANDOFF)) continue;
      try {
        await d.channel.sendText(c.waId, reply);
        sent.push(c.waId);
      } catch (e) {
        console.error("exception booking message failed", c.waId, e);
      }
    }
  }
  return sent;
}
