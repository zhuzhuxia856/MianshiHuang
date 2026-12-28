import { describe, expect, it } from 'vitest';
import { reasoningOptions } from './reasoning';

describe('reasoningOptions', () => {
  it('omits the optional field for default effort', () => {
    expect(reasoningOptions({ reasoningEffort: 'default' }, true)).toEqual({});
    expect(reasoningOptions({}, true)).toEqual({});
  });

  it('does not add reasoning effort to ordinary requests', () => {
    expect(reasoningOptions({ reasoningEffort: 'high' }, false)).toEqual({});
  });

  it.each(['low', 'medium', 'high'] as const)('adds explicitly selected %s only for deep requests', (effort) => {
    expect(reasoningOptions({ reasoningEffort: effort }, true)).toEqual({ reasoning_effort: effort });
  });
});
