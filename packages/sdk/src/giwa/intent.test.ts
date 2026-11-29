import { describe, expect, it } from 'vitest';
import { ACTIONS, CONDITION_FIELDS, IntentJsonSchema, IntentSchema, RULE_KINDS, safeParseIntent } from './intent.js';

describe('IntentSchema', () => {
  it('accepts the nulls an LLM emits for unfilled fields', () => {
    const parsed = IntentSchema.parse({
      action: 'transfer',
      asset: 'KRW',
      targetAsset: null,
      amountKrw: '5600000000000000000000',
      amountRaw: null,
      recipient: '영희',
      note: null,
      confidence: 0.94,
    });

    expect(parsed.targetAsset).toBeUndefined();
    expect(parsed.amountRaw).toBeUndefined();
    expect(parsed.note).toBeUndefined();
    expect(parsed.recipient).toBe('영희');
  });

  it('accepts a bare action, since "unknown" must always parse', () => {
    expect(IntentSchema.parse({ action: 'unknown' }).action).toBe('unknown');
  });

  it('rejects an action outside the enum rather than passing it downstream', () => {
    expect(IntentSchema.safeParse({ action: 'drain_wallet' }).success).toBe(false);
  });

  it('rejects an asset the deployment does not have', () => {
    expect(IntentSchema.safeParse({ action: 'transfer', asset: 'DOGE' }).success).toBe(false);
  });

  it('rejects a non-integer amount string', () => {
    expect(IntentSchema.safeParse({ action: 'transfer', amountKrw: '5.6e21' }).success).toBe(false);
  });

  it('keeps amounts as strings so 5천만원 survives the round trip', () => {
    const big = '50000000000000000000000000';
    const parsed = IntentSchema.parse({ action: 'transfer', amountKrw: big });
    expect(parsed.amountKrw).toBe(big);
    expect(BigInt(parsed.amountKrw!)).toBe(50_000_000n * 10n ** 18n);
  });
});

describe('safeParseIntent', () => {
  it('returns a message instead of throwing on malformed input', () => {
    const result = safeParseIntent({ action: 'nonsense' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('action');
  });

  it('returns the parsed intent on success', () => {
    const result = safeParseIntent({ action: 'check_balance' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.intent.action).toBe('check_balance');
  });
});

describe('IntentJsonSchema', () => {
  // The JSON Schema is hand-written, so it can drift from the zod schema it is
  // supposed to mirror. This is the check that stops that going unnoticed.
  it('describes exactly the fields the zod schema accepts', () => {
    expect(Object.keys(IntentJsonSchema.properties).sort()).toEqual(
      Object.keys(IntentSchema.shape).sort(),
    );
  });

  it('constrains the action enum to the same list', () => {
    expect([...IntentJsonSchema.properties.action.enum]).toEqual([...ACTIONS]);
  });

  it('forbids extra properties, so the model cannot invent a field', () => {
    expect(IntentJsonSchema.additionalProperties).toBe(false);
  });
});

describe('rules, conditions and exits', () => {
  const recurring = {
    action: 'launch_rule',
    ruleKind: 'recurring',
    token: 'PEPE',
    asset: 'ETH',
    amountRaw: '10000000000000000',
    schedule: { dailyAt: '09:00', everyHours: null },
    maxRuns: 10,
    exits: { takeProfit: [{ multiple: 2, percent: 50 }], stopMultiple: 0.5, trailPercent: null, hours: null },
  };

  it('reads a recurring rule with its exits, and the nulls a model leaves', () => {
    const parsed = IntentSchema.parse(recurring);
    expect(parsed).toMatchObject({ action: 'launch_rule', ruleKind: 'recurring', schedule: { dailyAt: '09:00' }, maxRuns: 10 });
    expect(parsed.schedule?.everyHours).toBeUndefined();
    expect(parsed.exits).toEqual({ takeProfit: [{ multiple: 2, percent: 50 }], stopMultiple: 0.5 });
  });

  it('reads a screener whose conditions default to all of them', () => {
    const parsed = IntentSchema.parse({
      action: 'launch_rule',
      ruleKind: 'screener',
      launchpad: 'gamapad',
      maxAgeHours: 6,
      conditions: { match: null, rules: [{ field: 'liquidityEth', op: 'gte', value: 0.5 }, { field: 'top10Pct', op: 'lte', value: 30 }] },
    });
    expect(parsed.conditions).toEqual({
      match: 'all',
      rules: [
        { field: 'liquidityEth', op: 'gte', value: 0.5 },
        { field: 'top10Pct', op: 'lte', value: 30 },
      ],
    });
  });

  it('drops exits and a schedule that name nothing, rather than refusing the sentence', () => {
    const parsed = IntentSchema.parse({
      action: 'launch_rule',
      exits: { takeProfit: [], stopMultiple: null, trailPercent: null },
      schedule: { everyHours: null, dailyAt: null },
    });
    expect(parsed.exits).toBeUndefined();
    expect(parsed.schedule).toBeUndefined();
  });

  it.each([
    ['nine conditions', { conditions: { rules: Array.from({ length: 9 }, () => ({ field: 'holders', op: 'gte', value: 1 })) } }],
    ['no conditions in a set', { conditions: { rules: [] } }],
    ['a field nobody reads', { conditions: { rules: [{ field: 'vibes', op: 'gte', value: 1 }] } }],
    ['a stop above the buy price', { exits: { stopMultiple: 1.2 } }],
    ['a take profit below it', { exits: { takeProfit: [{ multiple: 0.8, percent: 50 }] } }],
    ['five take profits', { exits: { takeProfit: Array.from({ length: 5 }, (_, i) => ({ multiple: 2 + i, percent: 20 })) } }],
    ['a trail of 95%', { exits: { trailPercent: 95 } }],
    ['both kinds of schedule', { schedule: { everyHours: 3, dailyAt: '09:00' } }],
    ['an hour that is not on a clock', { schedule: { dailyAt: '25:00' } }],
    ['an interval past a week', { schedule: { everyHours: 169 } }],
    ['no runs at all', { maxRuns: 0 }],
    ['a screener for tokens older than three days', { maxAgeHours: 100 }],
  ])('refuses %s', (_, fields) => {
    expect(IntentSchema.safeParse({ action: 'launch_rule', ...fields }).success).toBe(false);
  });
});

describe('IntentJsonSchema for structured outputs', () => {
  /** Every object node in the schema, however deep. */
  function objects(node: unknown, path = '$'): [string, Record<string, unknown>][] {
    if (typeof node !== 'object' || node === null) return [];
    const record = node as Record<string, unknown>;
    const own: [string, Record<string, unknown>][] = record['type'] === 'object' ? [[path, record]] : [];
    return [
      ...own,
      ...Object.entries(record).flatMap(([key, value]) => objects(value, `${path}.${key}`)),
    ];
  }

  it('closes every nested object, as structured outputs require', () => {
    const found = objects(IntentJsonSchema);
    expect(found.length).toBeGreaterThan(5);
    for (const [path, object] of found) expect(object['additionalProperties'], path).toBe(false);
  });

  it('carries no numeric or length bounds, which structured outputs reject: zod holds them', () => {
    const text = JSON.stringify(IntentJsonSchema);
    for (const keyword of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern']) {
      expect(text).not.toContain(`"${keyword}"`);
    }
  });

  it('offers exactly the condition fields and rule kinds the zod schema takes', () => {
    const { conditions, ruleKind } = IntentJsonSchema.properties;
    expect([...conditions.properties.rules.items.properties.field.enum]).toEqual([...CONDITION_FIELDS]);
    expect([...ruleKind.enum]).toEqual([...RULE_KINDS]);
  });
});

describe('safeParseIntent with blank fields a model filled in', () => {
  it('reads a sentence whose model wrote 0 and "" for fields it should have left out', () => {
    const parsed = safeParseIntent({ action: 'launch_sell', token: 'GAMA', percent: 50, triggerMultiple: 0, launchpad: '' });
    expect(parsed).toEqual({ ok: true, intent: expect.objectContaining({ action: 'launch_sell', token: 'GAMA', percent: 50 }) });
    if (parsed.ok) expect(parsed.intent.triggerMultiple).toBeUndefined();
  });

  it('still refuses a value that is wrong rather than blank', () => {
    expect(safeParseIntent({ action: 'launch_sell', token: 'GAMA', percent: 150 }).ok).toBe(false);
  });

  it('still refuses a blank required field', () => {
    expect(safeParseIntent({ action: '' }).ok).toBe(false);
  });
});
