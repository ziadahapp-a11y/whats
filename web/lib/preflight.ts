// Pre-send checks for marketing campaigns on the official Cloud API.
//
// Everything here is a pure function: callers fetch the data (phone info from
// Meta, consent and send history from the store) and pass it in, so each rule
// is testable without network or Redis. Every check fails closed: missing or
// unrecognised data blocks the send instead of letting it through.

export type PreflightCheck = {
  id: string;
  ok: boolean;
  message: string;
};

// ---------------------------------------------------------------------------
// Account and number
// ---------------------------------------------------------------------------

/** The subset of GET /{phone-number-id} the account checks read. */
export type PhoneInfo = {
  status?: string;
  code_verification_status?: string;
  quality_rating?: string;
  messaging_limit_tier?: string;
};

/** Unique recipients per rolling 24 hours for each Meta messaging tier. */
export const TIER_LIMITS: Record<string, number> = {
  TIER_50: 50,
  TIER_250: 250,
  TIER_1K: 1_000,
  TIER_2K: 2_000,
  TIER_10K: 10_000,
  TIER_100K: 100_000,
  TIER_UNLIMITED: Number.POSITIVE_INFINITY,
};

/** Most unique recipients per rolling 24 hours while Meta has not rated the number yet (quality UNKNOWN). */
export const UNKNOWN_QUALITY_DAILY_CAP = 50;

export function checkAccount(info: PhoneInfo | null): PreflightCheck[] {
  if (!info) {
    return [{ id: "account.info", ok: false, message: "Could not read the number's status from Meta, so nothing is sent." }];
  }
  const checks: PreflightCheck[] = [];
  checks.push({
    id: "account.connected",
    ok: info.status === "CONNECTED",
    message: info.status === "CONNECTED" ? "Number is connected." : `Number status is "${info.status ?? "unknown"}"; it must be CONNECTED.`,
  });
  const q = info.quality_rating;
  checks.push({
    id: "account.quality",
    ok: q === "GREEN" || q === "UNKNOWN",
    message:
      q === "GREEN"
        ? "Quality rating is GREEN."
        : q === "UNKNOWN"
          ? `Quality rating is UNKNOWN (not rated yet); sends are capped at ${UNKNOWN_QUALITY_DAILY_CAP} recipients per 24 hours until it turns GREEN.`
          : `Quality rating is "${q ?? "unknown"}"; campaigns only run on GREEN, or UNKNOWN with a ${UNKNOWN_QUALITY_DAILY_CAP}-a-day cap.`,
  });
  const tier = info.messaging_limit_tier;
  checks.push({
    id: "account.tier",
    ok: !!tier && tier in TIER_LIMITS,
    message: tier && tier in TIER_LIMITS ? `Messaging limit tier is ${tier}.` : `Messaging limit tier "${tier ?? "unknown"}" is not recognised, so capacity cannot be verified.`,
  });
  return checks;
}

// ---------------------------------------------------------------------------
// Template
// ---------------------------------------------------------------------------

/** The subset of a message template the campaign checks read. */
export type TemplateInfo = {
  name: string;
  language: string;
  status?: string;
  category?: string;
  /** Meta's quality_score.score: GREEN, YELLOW, RED or UNKNOWN. */
  quality?: string;
  /** Number of {{n}} variables in the body. */
  paramCount: number;
};

export function checkTemplate(template: TemplateInfo | null, language: string): PreflightCheck[] {
  if (!template) return [{ id: "template.found", ok: false, message: "Template not found." }];
  return [
    {
      id: "template.approved",
      ok: template.status === "APPROVED",
      message: template.status === "APPROVED" ? "Template is approved." : `Template status is "${template.status ?? "unknown"}"; it must be APPROVED.`,
    },
    {
      id: "template.category",
      ok: template.category === "MARKETING",
      message: template.category === "MARKETING" ? "Template category is MARKETING." : `Template category is "${template.category ?? "unknown"}"; campaigns use MARKETING templates.`,
    },
    {
      id: "template.language",
      ok: template.language === language,
      message: template.language === language ? `Template language is ${language}.` : `Template language is "${template.language}" but the campaign uses "${language}".`,
    },
    {
      id: "template.quality",
      ok: template.quality !== "RED",
      message: template.quality === "RED" ? "Template quality is RED; Meta may pause it." : "Template quality is acceptable.",
    },
  ];
}

// ---------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------

const ARABIC_INDIC = "٠١٢٣٤٥٦٧٨٩";
const EXTENDED_ARABIC_INDIC = "۰۱۲۳۴۵۶۷۸۹";

function toAsciiDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d))).replace(/[۰-۹]/g, (d) => String(EXTENDED_ARABIC_INDIC.indexOf(d)));
}

/**
 * Turns a Saudi mobile number in any common spelling (05xxxxxxxx, 5xxxxxxxx,
 * +9665xxxxxxxx, 009665xxxxxxxx, Arabic digits, an Excel float like 9665xxxxxxxx.0) into
 * "9665xxxxxxxx", or null when it is not a Saudi mobile.
 */
export function normalizeSaudiMobile(input: unknown): string | null {
  if (typeof input !== "string" && typeof input !== "number") return null;
  let s = toAsciiDigits(String(input)).trim().replace(/\.0+$/, "");
  s = s.replace(/[\s\-().]/g, "");
  if (s.startsWith("+")) s = s.slice(1);
  if (!/^\d+$/.test(s)) return null;
  if (s.startsWith("00")) s = s.slice(2);
  // Saudi numbers: 966 5xxxxxxxx, 05xxxxxxxx, or 5xxxxxxxx.
  if (s.startsWith("966")) {
    const rest = s.slice(3).replace(/^0/, "");
    return /^5\d{8}$/.test(rest) ? `966${rest}` : null;
  }
  if (s.startsWith("0")) {
    const rest = s.slice(1);
    return /^5\d{8}$/.test(rest) ? `966${rest}` : null;
  }
  if (/^5\d{8}$/.test(s)) return `966${s}`;
  // Any other number must start with its country code (no leading 0), 8 to 15 digits in total.
  return /^[1-9]\d{7,14}$/.test(s) ? s : null;
}

export type RecipientRow = {
  phone: unknown;
  /** Where the person agreed to receive messages, e.g. "dashboard". */
  consentSource?: string;
  /** When they agreed: a Date, or an ISO string (YYYY-MM-DD…). Other formats are ambiguous and rejected. */
  consentAt?: Date | string;
  /** Values for the template's {{1}}, {{2}}… in order. */
  params?: string[];
};

export type BlockReason =
  | "invalid_phone"
  | "duplicate"
  | "no_consent_source"
  | "no_consent_date"
  | "invalid_consent_date"
  | "future_consent_date"
  | "opted_out"
  | "cooldown"
  | "same_template"
  | "missing_param"
  | "bad_param";

export type BlockedRow = {
  /** 1-based position in the input. */
  row: number;
  phone: string | null;
  reason: BlockReason;
  detail: string;
};

export type RecipientContext = {
  now: number;
  /** Normalised numbers that opted out or blocked the business. */
  optedOut: ReadonlySet<string>;
  /** Normalised numbers under a temporary hold after a failed send. Not lifted by a retry. */
  held?: ReadonlySet<string>;
  /** Normalised number to the time (ms) of the last marketing message sent to it. */
  lastMarketingAt: ReadonlyMap<string, number>;
  /** Minimum gap between two marketing messages to the same number. Default 14 days. */
  cooldownMs?: number;
  /** Numbers whose earlier send was not delivered: the cooldown from lastMarketingAt does not apply to them. It never lifts the template rules below. */
  retry?: ReadonlySet<string>;
  /** The template this list is for. With templatesSent: a number that got this template before is blocked for good. */
  template?: string;
  /** Normalised number to its template history (template name to the time Meta accepted it). A different template waits the cooldown, retry or not. */
  templatesSent?: ReadonlyMap<string, Readonly<Record<string, number>>>;
  /** How many variables the template body has; every row must supply exactly this many. */
  paramCount: number;
};

export const DEFAULT_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;

// Meta rejects a template parameter that has a newline, a tab or a run of spaces.
const BAD_PARAM = /[\r\n\t]| {4,}/;

function parseConsentDate(value: Date | string | undefined): { at: Date } | { reason: "no_consent_date" | "invalid_consent_date"; detail: string } {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return { reason: "no_consent_date", detail: "Missing consent date." };
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? { reason: "invalid_consent_date", detail: "Consent date is not a valid date." } : { at: value };
  }
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) {
    return { reason: "invalid_consent_date", detail: `Consent date "${text}" must be ISO (YYYY-MM-DD); other formats are ambiguous.` };
  }
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? { reason: "invalid_consent_date", detail: `Consent date "${text}" is not a valid date.` } : { at };
}

export type ScreenResult<T extends RecipientRow> = {
  accepted: (T & { phone: string })[];
  blocked: BlockedRow[];
};

/** Splits rows into sendable and blocked, with one reason per blocked row (first rule that fails). */
export function screenRecipients<T extends RecipientRow>(rows: readonly T[], ctx: RecipientContext): ScreenResult<T> {
  const cooldown = ctx.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const seen = new Set<string>();
  const accepted: (T & { phone: string })[] = [];
  const blocked: BlockedRow[] = [];

  rows.forEach((r, i) => {
    const row = i + 1;
    const block = (phone: string | null, reason: BlockReason, detail: string) => blocked.push({ row, phone, reason, detail });

    const phone = normalizeSaudiMobile(r.phone);
    if (!phone) return block(null, "invalid_phone", `"${String(r.phone ?? "")}" is not a Saudi mobile number (expected 05xxxxxxxx or 9665xxxxxxxx).`);
    if (seen.has(phone)) return block(phone, "duplicate", "Number already appears earlier in the file.");
    seen.add(phone);

    if (!r.consentSource || r.consentSource.trim() === "") return block(phone, "no_consent_source", "Missing consent source.");
    const consent = parseConsentDate(r.consentAt);
    if ("reason" in consent) return block(phone, consent.reason, consent.detail);
    if (consent.at.getTime() > ctx.now) return block(phone, "future_consent_date", "Consent date is in the future.");

    if (ctx.optedOut.has(phone)) return block(phone, "opted_out", "Number opted out or blocked the business.");
    if (ctx.held?.has(phone)) return block(phone, "cooldown", "A recent send to this number failed; it is held for a while.");
    const history = ctx.templatesSent?.get(phone);
    if (history && ctx.template && typeof history[ctx.template] === "number") return block(phone, "same_template", `Already received the template "${ctx.template}".`);
    const lastOther = history ? Math.max(...Object.entries(history).filter(([t]) => t !== ctx.template).map(([, at]) => at), -Infinity) : -Infinity;
    if (ctx.now - lastOther < cooldown) {
      const days = Math.ceil((cooldown - (ctx.now - lastOther)) / 86_400_000);
      return block(phone, "cooldown", `Received a different marketing template recently; eligible again in ${days} day(s).`);
    }
    const last = ctx.lastMarketingAt.get(phone);
    if (last !== undefined && !ctx.retry?.has(phone) && ctx.now - last < cooldown) {
      const days = Math.ceil((cooldown - (ctx.now - last)) / 86_400_000);
      return block(phone, "cooldown", `Received a marketing message recently; eligible again in ${days} day(s).`);
    }

    const params = r.params ?? [];
    if (params.length !== ctx.paramCount || params.some((p) => typeof p !== "string" || p.trim() === "")) {
      return block(phone, "missing_param", `Template needs ${ctx.paramCount} non-empty value(s), got ${params.length}.`);
    }
    if (params.some((p) => BAD_PARAM.test(p))) {
      return block(phone, "bad_param", "A value contains a newline, tab or 4+ consecutive spaces, which Meta rejects.");
    }

    accepted.push({ ...r, phone });
  });

  return { accepted, blocked };
}

// ---------------------------------------------------------------------------
// Capacity
// ---------------------------------------------------------------------------

export type Capacity = { check: PreflightCheck; limit: number; remaining: number; newUnique: number };

/**
 * Meta caps unique recipients per rolling 24 hours but exposes no "remaining"
 * figure, so we count what this system sent. Messages sent from elsewhere
 * (WhatsApp Manager, other tools) are invisible to us, hence the safety margin.
 */
export function checkCapacity(tier: string | undefined, recent24h: ReadonlySet<string>, phones: readonly string[], margin = 0.2, cap?: number): Capacity {
  const tierLimit = tier ? TIER_LIMITS[tier] : undefined;
  const newUnique = phones.filter((p) => !recent24h.has(p)).length;
  if (tierLimit === undefined) {
    return { check: { id: "capacity", ok: false, message: "Messaging limit unknown, so capacity cannot be verified." }, limit: 0, remaining: 0, newUnique };
  }
  const tierCap = Math.floor(tierLimit * (1 - margin));
  const capped = cap !== undefined && cap < tierCap;
  const limit = capped ? cap : tierCap;
  const remaining = Math.max(0, limit - recent24h.size);
  const ok = newUnique <= remaining;
  const basis = capped ? `cap of ${cap} while the number's quality is UNKNOWN` : `tier ${tier}, ${Math.round(margin * 100)}% margin kept`;
  return {
    check: {
      id: "capacity",
      ok,
      message: ok
        ? `${newUnique} new recipient(s) fit in the remaining ${remaining} of ${limit} (${basis}).`
        : `${newUnique} new recipient(s) exceed the remaining ${remaining} of ${limit} for the next 24 hours (${basis}).`,
    },
    limit,
    remaining,
    newUnique,
  };
}

// ---------------------------------------------------------------------------
// Combined report
// ---------------------------------------------------------------------------

export type PreflightInput<T extends RecipientRow> = {
  phone: PhoneInfo | null;
  template: TemplateInfo | null;
  language: string;
  rows: readonly T[];
  now: number;
  optedOut: ReadonlySet<string>;
  held?: ReadonlySet<string>;
  lastMarketingAt: ReadonlyMap<string, number>;
  /** Normalised numbers this system already messaged in the last 24 hours. */
  recent24h: ReadonlySet<string>;
  cooldownMs?: number;
  retry?: ReadonlySet<string>;
  /** Template history per number; the template name comes from input.template. */
  templatesSent?: ReadonlyMap<string, Readonly<Record<string, number>>>;
  capacityMargin?: number;
};

export type PreflightReport<T extends RecipientRow> = {
  /** True only when every account, template and capacity check passed and at least one row can be sent. */
  ok: boolean;
  checks: PreflightCheck[];
  accepted: (T & { phone: string })[];
  blocked: BlockedRow[];
  summary: { total: number; accepted: number; blocked: number; byReason: Partial<Record<BlockReason, number>>; newUnique: number; remainingCapacity: number; deferred: number };
};

/** Unique recipients this number may message per rolling 24 hours right now (0 when the tier is unknown). */
export function dailyLimit(info: PhoneInfo | null, margin = 0.2): number {
  const quality = info?.quality_rating;
  return checkCapacity(info?.messaging_limit_tier, new Set(), [], margin, quality === "UNKNOWN" ? UNKNOWN_QUALITY_DAILY_CAP : undefined).limit;
}

export function preflight<T extends RecipientRow>(input: PreflightInput<T>): PreflightReport<T> {
  const account = checkAccount(input.phone);
  const template = checkTemplate(input.template, input.language);
  const { accepted, blocked } = screenRecipients(input.rows, {
    now: input.now,
    optedOut: input.optedOut,
    held: input.held,
    lastMarketingAt: input.lastMarketingAt,
    cooldownMs: input.cooldownMs,
    retry: input.retry,
    template: input.template?.name,
    templatesSent: input.templatesSent,
    paramCount: input.template?.paramCount ?? 0,
  });
  const capacity = checkCapacity(
    input.phone?.messaging_limit_tier,
    input.recent24h,
    accepted.map((a) => a.phone),
    input.capacityMargin,
    input.phone?.quality_rating === "UNKNOWN" ? UNKNOWN_QUALITY_DAILY_CAP : undefined,
  );

  // Going over the 24-hour cap no longer fails the run: the rest is sent in later windows.
  // Only an unknown tier (capacity cannot be verified at all) still fails the check.
  const deferred = Math.max(0, capacity.newUnique - capacity.remaining);
  const capacityCheck: PreflightCheck =
    capacity.limit === 0 || capacity.check.ok
      ? capacity.check
      : { id: "capacity", ok: true, message: `${capacity.remaining} recipient(s) go out in this 24-hour window; ${deferred} are queued for the following window(s).` };

  const checks = [...account, ...template, capacityCheck];
  const byReason: Partial<Record<BlockReason, number>> = {};
  for (const b of blocked) byReason[b.reason] = (byReason[b.reason] ?? 0) + 1;

  return {
    ok: checks.every((c) => c.ok) && accepted.length > 0,
    checks,
    accepted,
    blocked,
    summary: {
      total: input.rows.length,
      accepted: accepted.length,
      blocked: blocked.length,
      byReason,
      newUnique: capacity.newUnique,
      remainingCapacity: capacity.remaining,
      deferred,
    },
  };
}
