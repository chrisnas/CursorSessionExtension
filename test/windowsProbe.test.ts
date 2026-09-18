import { describe, expect, it } from 'vitest';
import { probeCursorWindows } from '../src/windowsProbe';

describe('native Cursor window probe', () => {
  it('reports an exact window count from the native list', async () => {
    const status = await probeCursorWindows(async () => [
      { handle: '1', title: 'chrisnas.github.io - Cursor' },
      { handle: '2', title: 'ref_chain - Cursor' }
    ]);

    expect(status).toMatchObject({
      probe: 'native-window-list',
      reportedWindowCount: 2,
      cursorRunning: true
    });
  });

  it('treats zero windows as an exact "Cursor not running" result', async () => {
    const status = await probeCursorWindows(async () => []);

    expect(status).toMatchObject({
      probe: 'native-window-list',
      reportedWindowCount: 0,
      cursorRunning: false
    });
  });

  it('reports an inconclusive probe when the helper is unavailable', async () => {
    const status = await probeCursorWindows(async () => undefined);

    expect(status.probe).toBe('unavailable');
    expect(status.reportedWindowCount).toBeUndefined();
  });

  it('captures the failure reason when the lister throws', async () => {
    const status = await probeCursorWindows(async () => {
      throw new Error('native helper crashed');
    });

    expect(status.probe).toBe('unavailable');
    expect(status.reportedWindowCount).toBeUndefined();
    expect(status.warning).toContain('native helper crashed');
  });
});
