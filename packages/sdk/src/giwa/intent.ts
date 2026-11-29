import { z } from 'zod';
import { LAUNCHPAD_IDS } from '../launchpad/networks.js';

/**
 * What the user asked for, once the LLM has classified it.
 *
 * The parser's only job is classification and slot filling. It never produces an
 * address, a function name or calldata — those come from the resolver and the
 * planner, which can only pick from things that actually exist. That split is
 * what turns "the model hallucinated an address" from a live risk into an
 * impossible state.
 */
export const ACTIONS = [
  'transfer',
  'swap',
  /** Send to the user's own exchange deposit address (업비트 입금). */
  'exchange_deposit',
  /** Add an exchange deposit address to the account's book. Always needs 2FA. */
  'register_deposit_address',
  /** KRW into the savings vault (예치). */
  'savings_deposit',
  /** KRW out of the savings vault. No amount means everything. */
  'savings_withdraw',
  /** Buy a launchpad token with ETH. */
  'launch_buy',
  /** Sell a launchpad token for ETH. */
  'launch_sell',
  /** Assess one launchpad token ("이 토큰 어때?"). */
  'launch_analyze',
  /** What is moving across the launchpads ("요즘 뭐가 핫해?"). */
  'launch_discover',
  /** A trade that waits for a price ("TONS 2배 되면 절반 팔아줘"). */
  'launch_order',
  /** A rule that keeps buying: on a schedule, or any new token that meets conditions ("매일 9시에 PEPE 0.01씩 사줘"). */
  'launch_rule',
  /** Stop everything automated ("자동매매 다 꺼줘"). */
  'automation_stop',
  /** Points, tier and rank ("내 포인트 얼마야?"). */
  'check_points',
  /** Let the wallet trade on its own, within limits. */
  'session_grant',
  /** End the session key on-chain. */
  'session_revoke',
  /** Pay for the premium plan. */
  'premium_subscribe',
  /** Enrol an authenticator app for step-up (2단계 인증 설정). */
  'setup_2fa',
  'check_balance',
  'check_limit',
  'verify_identity',
  'export_ledger',
  'unknown',
] as const;

export type Action = (typeof ACTIONS)[number];

/** Trades that wait for a price, or for a time. */
export const ORDER_KINDS = [
  'limit_buy',
  'limit_sell',
  'take_profit',
  'stop_loss',
  'trailing_stop',
  'scheduled_buy',
  'scheduled_sell',
] as const;

/** The furthest out a scheduled order can run: thirty days. */
export const MAX_DELAY_MINUTES = 30 * 24 * 60;
export type OrderKindName = (typeof ORDER_KINDS)[number];

/** Rules a sentence can set up: a recurring buy of one token, or a screener over new tokens. */
export const RULE_KINDS = ['screener', 'recurring'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

/**
 * What a condition can read about a token. Each is a number in its own unit:
 * ETH, a count, a percent (30 is 30%) or hours.
 */
export const CONDITION_FIELDS = [
  'liquidityEth',
  'marketCapEth',
  'holders',
  'top10Pct',
  'creatorHoldsPct',
  'creatorSoldEth24h',
  'trades24h',
  'traders24h',
  'buyRatioPct',
  'volumeEth24h',
  'progressPct',
  'ageHours',
  'change1hPct',
  'change24hPct',
] as const;
export type ConditionFieldName = (typeof CONDITION_FIELDS)[number];

export const MAX_CONDITION_RULES = 8;
export const MAX_TAKE_PROFIT_RUNGS = 4;
/** How many buys a recurring rule may be limited to. */
export const MAX_RECURRING_RUNS = 365;
/** The longest a recurring rule's interval can be: a week. */
export const MAX_EVERY_HOURS = 168;
/** How young a token a screener can ask for, at most. */
export const MAX_SCREENER_AGE_HOURS = 72;
/** How long exit orders can live: thirty days, as any order. */
export const MAX_EXIT_HOURS = 30 * 24;

/** Assets the demo understands. Anything else is a parse failure, not a guess. */
export const ASSETS = ['KRW', 'ETH', 'WETH', 'BTC'] as const;
export type AssetSymbol = (typeof ASSETS)[number];

/** Exchanges a deposit can go to. Only Upbit is wired. */
export const VENUES = ['upbit'] as const;
export type Venue = (typeof VENUES)[number];

/**
 * LLMs emit `null` for schema fields they chose not to fill, and a plain
 * `.optional()` rejects that. Normalising null to undefined here keeps the
 * parse from failing on a response that is otherwise perfectly good.
 */
const nullish = <T extends z.ZodTypeAny>(schema: T) =>
  schema
    .nullish()
    .transform((v: z.infer<T> | null | undefined) => (v ?? undefined) as z.infer<T> | undefined);

const ConditionSchema = z.object({
  field: z.enum(CONDITION_FIELDS),
  op: z.enum(['gte', 'lte']),
  value: z.number().finite(),
});

/** What must hold of a token before a buy: every rule (`all`, the default) or any one. */
export const ConditionSetSchema = z.object({
  match: nullish(z.enum(['all', 'any'])).transform((match) => match ?? 'all'),
  rules: z.array(ConditionSchema).min(1).max(MAX_CONDITION_RULES),
});

const RungSchema = z.object({ multiple: z.number().gt(1).max(1_000), percent: z.number().gt(0).max(100) });

/**
 * What follows a rule's buy out, as multiples of what the buy paid: rungs of
 * profit, a stop, and a fall from the peak in percent. An empty list of rungs
 * is no rungs, so a model that writes `[]` is not refused for it.
 */
export const ExitsSchema = z.object({
  takeProfit: nullish(z.array(RungSchema).max(MAX_TAKE_PROFIT_RUNGS)).transform((rungs) => (rungs?.length ? rungs : undefined)),
  stopMultiple: nullish(z.number().gt(0).lt(1)),
  trailPercent: nullish(z.number().min(1).max(90)),
  hours: nullish(z.number().int().min(1).max(MAX_EXIT_HOURS)),
});
export type IntentExits = z.infer<typeof ExitsSchema>;

/** Every so many hours, or each day at a Korean clock time: one of the two. */
export const ScheduleSchema = z
  .object({
    everyHours: nullish(z.number().int().min(1).max(MAX_EVERY_HOURS)),
    dailyAt: nullish(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'dailyAt is HH:MM, 24-hour, Korean time')),
  })
  .refine((schedule) => schedule.everyHours === undefined || schedule.dailyAt === undefined, {
    message: 'a schedule is every so many hours or a daily time, not both',
  });
export type IntentSchedule = z.infer<typeof ScheduleSchema>;

const hasExit = (exits: IntentExits) =>
  exits.takeProfit !== undefined || exits.stopMultiple !== undefined || exits.trailPercent !== undefined;

export const IntentSchema = z.object({
  action: z.enum(ACTIONS),

  /** Asset being spent. For a swap this is the input side. */
  asset: nullish(z.enum(ASSETS)),
  /** Output side of a swap. */
  targetAsset: nullish(z.enum(ASSETS)),

  /**
   * Amount as the user expressed it, in KRW base units (18dp).
   *
   * Korean speech is denominated in won ("오천육백원", "500만원"), never in
   * token units, so KRW is the parser's native unit and the planner converts.
   * A string, because 5,000만원 is 5e25 — well past `Number.MAX_SAFE_INTEGER`.
   */
  amountKrw: nullish(z.string().regex(/^\d+$/, 'amountKrw must be an integer string')),

  /** Escape hatch for "send 0.01 ETH" — raw base units of `asset`. */
  amountRaw: nullish(z.string().regex(/^\d+$/, 'amountRaw must be an integer string')),

  /**
   * Either a literal `0x…` address or a persona/contact label. Labels are
   * resolved by a {@link RecipientResolver}; the planner will not invent one.
   */
  recipient: nullish(z.string().min(1)),

  /** Exchange for `exchange_deposit` / `register_deposit_address`. */
  venue: nullish(z.enum(VENUES)),

  /**
   * The launchpad token named: a literal `0x…` address or the ticker or name as
   * written. Resolved against the launch index, which refuses an ambiguous name.
   */
  token: nullish(z.string().min(1)),

  /** Launchpad the user named, which narrows a ticker that several tokens share. */
  launchpad: nullish(z.enum(LAUNCHPAD_IDS)),

  /** For `launch_order`: what the order does when its price arrives. */
  orderKind: nullish(z.enum(ORDER_KINDS)),

  /** For `launch_order`: the trigger as a multiple of the price now. 2 is double, 0.7 is down 30%. */
  triggerMultiple: nullish(z.number().positive()),

  /** For a trailing stop: the fall from the peak that fires it, in percent. */
  trailPercent: nullish(z.number().positive().max(90)),

  /** For a scheduled order: whole minutes from now until it runs. */
  delayMinutes: nullish(z.number().int().positive().max(MAX_DELAY_MINUTES)),

  /** Share of a holding to sell, for "절반" or "전부". */
  percent: nullish(z.number().gt(0).max(100)),

  /** For `launch_rule`: which rule. */
  ruleKind: nullish(z.enum(RULE_KINDS)),

  /** What must hold of the token before a buy: a rule's, or a limit or scheduled buy's. */
  conditions: nullish(ConditionSetSchema),

  /** The sales that follow a rule's buys. Left out when it names none. */
  exits: nullish(ExitsSchema).transform((exits) => (exits && hasExit(exits) ? exits : undefined)),

  /** For a recurring rule: when it buys. Left out when it names neither. */
  schedule: nullish(ScheduleSchema).transform((schedule) =>
    schedule && (schedule.everyHours !== undefined || schedule.dailyAt !== undefined) ? schedule : undefined,
  ),

  /** For a recurring rule: how many buys before it stops. */
  maxRuns: nullish(z.number().int().min(1).max(MAX_RECURRING_RUNS)),

  /** For a screener: how young, in hours, a token must be to be bought. */
  maxAgeHours: nullish(z.number().min(1).max(MAX_SCREENER_AGE_HOURS)),

  /** Free-text memo, carried into the ledger row. */
  note: nullish(z.string()),

  /** Parser's self-reported confidence, 0–1. Used to decide when to re-ask. */
  confidence: nullish(z.number().min(0).max(1)),
});

export type Intent = z.infer<typeof IntentSchema>;

/** Convenience for the many places that hold a list of parsed intents. */
export const IntentListSchema = z.array(IntentSchema);

/**
 * The same shape as {@link IntentSchema}, expressed as JSON Schema for an LLM's
 * structured-output mode.
 *
 * Kept as a hand-written literal rather than derived from the zod schema: the
 * enums here are the actual constraint that stops the model inventing an action
 * or an asset, and a generic converter tends to widen exactly those. If you add
 * a field to `IntentSchema`, add it here too — the tests check they agree.
 */
export const IntentJsonSchema = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...ACTIONS],
      description: 'What the user wants to do. Use "unknown" rather than guessing.',
    },
    asset: {
      type: 'string',
      enum: [...ASSETS],
      description: 'Asset being spent; input side of a swap.',
    },
    targetAsset: {
      type: 'string',
      enum: [...ASSETS],
      description: 'Output side of a swap.',
    },
    amountKrw: {
      type: 'string',
      description:
        'Amount in KRW base units with 18 decimals, as a decimal string. 10,000원 is "10000000000000000000000".',
    },
    amountRaw: {
      type: 'string',
      description: 'Amount in the asset\'s own base units, when the user spoke in tokens not won.',
    },
    recipient: {
      type: 'string',
      description:
        'A 0x address, or the name the user used ("영희", "부동산"). Never invent an address.',
    },
    venue: {
      type: 'string',
      enum: [...VENUES],
      description: 'Exchange named in an exchange deposit or deposit-address registration ("업비트" -> "upbit").',
    },
    orderKind: {
      type: 'string',
      enum: [...ORDER_KINDS],
      description:
        'For launch_order: limit_buy waits for a lower price, take_profit a higher one, stop_loss a lower one. scheduled_buy and scheduled_sell wait for a time instead, set in delayMinutes.',
    },
    triggerMultiple: {
      type: 'number',
      description: 'For launch_order: the trigger as a multiple of the price now. "2배" is 2, "30% 떨어지면" is 0.7.',
    },
    trailPercent: {
      type: 'number',
      description: 'For a trailing_stop: the fall from the peak that fires it, in percent.',
    },
    delayMinutes: {
      type: 'integer',
      description:
        'For a scheduled_buy or scheduled_sell: whole minutes from now until it runs. "1시간 뒤" is 60, "내일 이 시간" is 1440. For a clock time ("밤 9시에"), count from the time now given in the instructions.',
    },
    token: {
      type: 'string',
      description:
        'For launch_* actions: the token as the user wrote it, a 0x address or a ticker. Never invent or complete an address.',
    },
    launchpad: {
      type: 'string',
      enum: [...LAUNCHPAD_IDS],
      description: 'Launchpad the user named, if any ("가마패드" -> "gamapad").',
    },
    percent: {
      type: 'number',
      description: 'For launch_sell: share of the holding to sell, 1 to 100. "절반" or "반" or "half" is 50, "전부" or "다" or "all" is 100, "a third" is 33.',
    },
    ruleKind: {
      type: 'string',
      enum: [...RULE_KINDS],
      description:
        'For launch_rule: "recurring" buys one named token on a schedule ("매일 9시에 PEPE 0.01씩 사줘"); "screener" buys any new token that meets the conditions ("새로 나온 토큰 중 거래자 15명 이상이면 0.01 사줘").',
    },
    conditions: {
      type: 'object',
      description:
        'What must hold of a token before a buy, for launch_rule or a limit_buy or scheduled_buy. One to eight rules.',
      properties: {
        match: { type: 'string', enum: ['all', 'any'], description: '"all" (the default) needs every rule; "any" needs one ("하나라도").' },
        rules: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              field: {
                type: 'string',
                enum: [...CONDITION_FIELDS],
                description:
                  'liquidityEth 유동성 (ETH), marketCapEth 시총 (ETH), holders 홀더 수, top10Pct 상위 10명 지분 (%), creatorHoldsPct 개발자 지분 (%), creatorSoldEth24h 개발자가 24시간 판 ETH, trades24h 24시간 거래 수, traders24h 24시간 거래자 수, buyRatioPct 매수 비율 (%), volumeEth24h 24시간 거래량 (ETH), progressPct 본딩 커브 진행률 (%), ageHours 나온 지 몇 시간, change1hPct 1시간 등락 (%), change24hPct 24시간 등락 (%).',
              },
              op: { type: 'string', enum: ['gte', 'lte'], description: 'gte is "at least / 이상", lte is "at most / 이하".' },
              value: { type: 'number', description: "In the field's unit: ETH, a count, a percent (30 for 30%), or hours." },
            },
            required: ['field', 'op', 'value'],
            additionalProperties: false,
          },
        },
      },
      required: ['rules'],
      additionalProperties: false,
    },
    exits: {
      type: 'object',
      description:
        'For launch_rule (and only rules): the sales that follow each buy, priced from what the buy paid. "2배에 절반 팔고" is takeProfit [{multiple 2, percent 50}], "반토막이면 손절" is stopMultiple 0.5, "30% 떨어지면 손절" is stopMultiple 0.7, "고점에서 20% 빠지면 팔아" is trailPercent 20.',
      properties: {
        takeProfit: {
          type: 'array',
          description: 'Up to four rungs, rising.',
          items: {
            type: 'object',
            properties: {
              multiple: { type: 'number', description: 'Multiple of the buy price, above 1. "3배" is 3, "50% 오르면" is 1.5.' },
              percent: { type: 'number', description: 'Share of the holding to sell there. "절반" is 50, "다" or "나머지" is 100.' },
            },
            required: ['multiple', 'percent'],
            additionalProperties: false,
          },
        },
        stopMultiple: { type: 'number', description: 'Sell everything below this multiple of the buy price, between 0 and 1.' },
        trailPercent: { type: 'number', description: 'Sell everything after a fall of this many percent from the peak, 1 to 90.' },
        hours: { type: 'integer', description: 'How long the exit orders live, if the user said. Up to 720.' },
      },
      additionalProperties: false,
    },
    schedule: {
      type: 'object',
      description: 'For a recurring rule: set exactly one of the two.',
      properties: {
        everyHours: { type: 'integer', description: '"3시간마다" is 3, "매시간" is 1. Up to 168.' },
        dailyAt: { type: 'string', description: '"매일 오전 9시" is "09:00", "매일 밤 9시 반" is "21:30". HH:MM, 24-hour, Korean time.' },
      },
      additionalProperties: false,
    },
    maxRuns: { type: 'integer', description: 'For a recurring rule: how many buys before it stops. "10번만" is 10.' },
    maxAgeHours: {
      type: 'number',
      description: 'For a screener: how young a token must be, in hours. "나온 지 6시간 안 된" is 6. Up to 72.',
    },
    note: { type: 'string', description: 'Memo, if the user gave a reason.' },
    confidence: { type: 'number', description: 'Confidence in this parse, 0 to 1.' },
  },
  required: ['action'],
  additionalProperties: false,
} as const;

/**
 * Parses an LLM response, never throwing.
 *
 * A malformed parse is an ordinary outcome — the model is one of several
 * failure sources and the caller wants to fall back to asking again, not to
 * handle an exception.
 */
export function safeParseIntent(input: unknown): { ok: true; intent: Intent } | { ok: false; error: string } {
  let value = input;
  let result = IntentSchema.safeParse(value);
  // A model fills a field it should leave out with 0 or "", which no optional
  // field takes. Dropping exactly those fields, and only when they fail, reads
  // the sentence instead of discarding it. A required field dropped this way
  // still fails.
  for (let round = 0; !result.success && round < 3; round++) {
    const blanks = result.error.issues.filter((issue) => isBlank(valueAt(value, issue.path)));
    if (blanks.length === 0) break;
    value = structuredClone(value);
    for (const issue of blanks) dropAt(value, issue.path);
    result = IntentSchema.safeParse(value);
  }
  if (result.success) return { ok: true, intent: result.data };
  return { ok: false, error: result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
}

const isBlank = (value: unknown) => value === '' || value === 0 || (Array.isArray(value) && value.length === 0);

function valueAt(root: unknown, path: readonly (string | number)[]): unknown {
  let node = root;
  for (const key of path) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string | number, unknown>)[key];
  }
  return node;
}

function dropAt(root: unknown, path: readonly (string | number)[]): void {
  if (path.length === 0) return;
  const parent = valueAt(root, path.slice(0, -1));
  if (parent !== null && typeof parent === 'object' && !Array.isArray(parent)) {
    delete (parent as Record<string | number, unknown>)[path[path.length - 1]!];
  }
}
