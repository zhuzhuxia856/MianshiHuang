import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock, appMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  appMock: {
    isPackaged: false,
    getAppPath: vi.fn(() => process.cwd()),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

vi.mock('node:child_process', () => ({ spawn: spawnMock }));
vi.mock('node:fs', () => ({ existsSync: () => true }));
vi.mock('electron', () => ({ app: appMock }));

import { startAnswerHotkeys } from './answerHotkeys';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  kill = vi.fn(() => { this.killed = true; return true; });
}

beforeEach(() => {
  spawnMock.mockReset();
  appMock.on.mockClear();
  appMock.removeListener.mockClear();
});

describe('answer hotkey helper protocol', () => {
  it('dispatches only declared modes and accepts batched complete lines', () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const shortcut = vi.fn();
    const error = vi.fn();
    const stop = startAnswerHotkeys(shortcut, error);

    child.stdout.write('ready\r\n' + 'standard\n'.repeat(30) + 'resume\n');
    expect(shortcut).toHaveBeenCalledTimes(31);
    expect(shortcut).toHaveBeenLastCalledWith('resume');
    expect(error).not.toHaveBeenCalled();
    stop();
    child.stdout.write('standard\n');
    expect(shortcut).toHaveBeenCalledTimes(31);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(appMock.removeListener).toHaveBeenCalledWith('will-quit', stop);
  });

  it('stops on an unknown line instead of dispatching it', () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const shortcut = vi.fn();
    const error = vi.fn();
    startAnswerHotkeys(shortcut, error);

    child.stdout.write('ready\nunknown\nstandard\n');
    expect(shortcut).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('reports spawn failure without throwing from session startup', () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const error = vi.fn();
    startAnswerHotkeys(vi.fn(), error);

    child.emit('error', new Error('EPERM'));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('EPERM'));
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});
