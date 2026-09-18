import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sharedCatalogPaths } from '../src/synchronizer';

describe('versioned catalog synchronization', () => {
  it('isolates every catalog schema in its own shared-state paths', () => {
    const root = String.raw`C:\global-storage`;
    const legacy = sharedCatalogPaths(root, 1);
    const current = sharedCatalogPaths(root, 2);

    expect(current).toEqual({
      snapshot: path.join(root, 'catalog-v2.json'),
      machineStatus: path.join(root, 'machine-status-v2.json'),
      refreshRequests: path.join(root, 'refresh-requests-v2')
    });
    expect(current.snapshot).not.toBe(legacy.snapshot);
    expect(current.machineStatus).not.toBe(legacy.machineStatus);
    expect(current.refreshRequests).not.toBe(legacy.refreshRequests);
  });
});
