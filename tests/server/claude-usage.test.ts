import { describe, expect, it } from 'vitest';
import { parseClaudeStatus } from '../../src/server/claude-usage.js';

const nothing = { provider: 'claude', modelId: null, modelName: null, costUsd: null, tokensIn: null, tokensOut: null, limits: { five_hour: null, seven_day: null } };

describe('parseClaudeStatus', () => {
  it('reads what Claude Code sends', () => {
    const p = parseClaudeStatus({
      session_id: 'x',
      model: { id: 'claude-haiku-5-5', display_name: 'Haiku 5.5' },
      cost: { total_cost_usd: 0.00612855 },
      context_window: { total_input_tokens: 61787, total_output_tokens: 4 },
      rate_limits: { five_hour: { used_percentage: 58, resets_at: 1794921600 }, seven_day: { used_percentage: 31, resets_at: 1795075200 } },
    });
    expect(p).toEqual({
      provider: 'claude',
      modelId: 'claude-haiku-5-5',
      modelName: 'Haiku 5.5',
      costUsd: 0.00612855,
      tokensIn: 61787,
      tokensOut: 4,
      limits: {
        five_hour: { usedPercentage: 58, resetsAt: 1794921600 * 1000 },
        seven_day: { usedPercentage: 31, resetsAt: 1795075200 * 1000 },
      },
    });
  });

  it('returns nulls for what is missing, instead of failing', () => {
    expect(parseClaudeStatus({})).toEqual(nothing);
    expect(parseClaudeStatus({ rate_limits: { five_hour: { used_percentage: 10, resets_at: 5 } } })!.limits.seven_day).toBeNull();
  });

  it('keeps names to a sane length and percentages on the scale', () => {
    const p = parseClaudeStatus({
      model: { id: 'm'.repeat(5000), display_name: 'n'.repeat(5000) },
      rate_limits: { five_hour: { used_percentage: 1e9, resets_at: 1794921600 } },
    })!;
    expect(p.modelId).toHaveLength(100);
    expect(p.modelName).toHaveLength(100);
    expect(p.limits.five_hour!.usedPercentage).toBe(100);
  });

  it('ignores values of the wrong type or out of range', () => {
    const p = parseClaudeStatus({
      model: { id: 7, display_name: null },
      cost: { total_cost_usd: 'a lot' },
      context_window: { total_input_tokens: -5, total_output_tokens: Number.NaN },
      rate_limits: { five_hour: { used_percentage: 'x', resets_at: 1 }, seven_day: 'soon' },
    })!;
    expect(p).toEqual(nothing);
  });

  it('accepts a reset time already in milliseconds', () => {
    expect(parseClaudeStatus({ rate_limits: { five_hour: { used_percentage: 1, resets_at: 1794921600000 } } })!.limits.five_hour!.resetsAt).toBe(1794921600000);
  });

  it('rejects what is not an object', () => {
    expect(parseClaudeStatus('x')).toBeNull();
    expect(parseClaudeStatus(null)).toBeNull();
    expect(parseClaudeStatus([1])).toBeNull();
  });
});
