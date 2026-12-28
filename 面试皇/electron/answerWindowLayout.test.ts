import { describe, expect, it } from 'vitest';
import { selectAnswerWindowPlacement, type AnswerDisplay } from './answerWindowLayout';

const displays: AnswerDisplay[] = [
  { id: 1, workArea: { x: 0, y: 0, width: 1366, height: 728 } },
  { id: 2, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } },
];

describe('answer window display placement', () => {
  it('uses the secondary monitor for auto and secondary modes', () => {
    for (const mode of ['auto', 'secondary'] as const) {
      const placement = selectAnswerWindowPlacement(displays, 1, mode);
      expect(placement.displayId).toBe(2);
      expect(placement.bounds.x).toBeGreaterThanOrEqual(-1920);
      expect(placement.bounds.x + placement.bounds.width).toBeLessThanOrEqual(0);
    }
  });

  it('uses the primary monitor when selected or when a secondary is disconnected', () => {
    expect(selectAnswerWindowPlacement(displays, 1, 'primary').displayId).toBe(1);
    const fallback = selectAnswerWindowPlacement(displays.slice(0, 1), 1, 'secondary');
    expect(fallback.displayId).toBe(1);
    expect(fallback.bounds.x + fallback.bounds.width).toBeLessThanOrEqual(1366);
    expect(fallback.bounds.y + fallback.bounds.height).toBeLessThanOrEqual(728);
  });

  it('keeps the window inside a small work area', () => {
    const placement = selectAnswerWindowPlacement([{ id: 1, workArea: { x: 20, y: 30, width: 640, height: 480 } }], 1, 'auto');
    expect(placement.bounds.width).toBeLessThanOrEqual(640);
    expect(placement.bounds.height).toBeLessThanOrEqual(480);
    expect(placement.bounds.x).toBeGreaterThanOrEqual(20);
    expect(placement.bounds.y).toBeGreaterThanOrEqual(30);
    expect(placement.bounds.x + placement.bounds.width).toBeLessThanOrEqual(660);
    expect(placement.bounds.y + placement.bounds.height).toBeLessThanOrEqual(510);
  });
});
