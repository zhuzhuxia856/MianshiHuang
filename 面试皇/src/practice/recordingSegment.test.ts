import { describe, expect, it, vi } from 'vitest';
import { drainRecordingSegment, RecordingClock } from './recordingSegment';

describe('recording segments', () => {
  it('counts shared active time, not startup, pause or ASR drain time', () => {
    const clock = new RecordingClock();
    expect(clock.elapsed(5_000)).toBe(0);
    clock.start(5_000);
    clock.start(5_700); // second audio input
    clock.freeze(8_000);
    expect(clock.elapsed(120_000)).toBe(3_000);
    clock.start(121_000);
    expect(clock.elapsed(123_000)).toBe(5_000);
    clock.freeze(123_050);
    clock.freeze(125_000); // ending a paused session
    expect(clock.elapsed(130_000)).toBe(5_050);
  });

  it('does not resume before the last recording write and late transcripts have settled', async () => {
    const events: string[] = [];
    const pending = new Set<Promise<void>>();
    let flush!: () => void;
    const write = new Promise<void>(resolve => { flush = resolve; });
    const source = { stop: async (onStopped: () => Promise<void>) => {
      events.push('stop');
      await onStopped();
      await write;
      events.push('flush');
    } };
    const drain = drainRecordingSegment(source,
      async () => { events.push('settle'); return true; },
      async () => {
        events.push('subtitle');
        pending.add(Promise.resolve().then(() => { events.push('persist'); }));
      },
      vi.fn(), pending).then(result => { events.push('ready'); return result; });
    await Promise.resolve();
    expect(events).toEqual(['stop', 'settle']);
    flush();
    const result = await drain;
    expect(result.confirmed).toBe(true);
    expect(events).toEqual(['stop', 'settle', 'flush', 'subtitle', 'persist', 'ready']);
  });

  it('releases the lease after a failed device start even when the recorder never ran', async () => {
    const settle = vi.fn(async () => true);
    const source = { stop: async () => {} };
    expect((await drainRecordingSegment(source, settle, vi.fn(), vi.fn(), new Set())).confirmed).toBe(true);
    expect(settle).toHaveBeenCalledOnce();
  });

  it('keeps an unconfirmed settlement distinct from a successful pause', async () => {
    const settle = vi.fn(async () => { throw new Error('offline'); });
    const fallback = vi.fn();
    const source = { stop: async (onStopped: () => Promise<void>) => {
      await onStopped();
      throw new Error('microphone write');
    } };
    const result = await drainRecordingSegment(source, settle,
      async () => { throw new Error('disconnected'); }, fallback, new Set());
    expect(result.confirmed).toBe(false);
    expect(result.settlementError).toEqual(new Error('offline'));
    expect(result.recordingError).toEqual(new Error('microphone write'));
    expect(fallback).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledOnce();
  });
});
