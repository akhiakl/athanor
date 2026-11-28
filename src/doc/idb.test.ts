import { describe, expect, it } from 'vitest';
import { lazyIdbStorage } from './idb';

/** Just enough of IndexedDB to open a connection and run a read. */
function fakeFactory() {
  const dbs: { onversionchange?: () => void; closed: boolean }[] = [];
  let failNext = false;
  const request = <T>(result: T, fail = false) => {
    const req: { result: T; error: Error | null; onsuccess?: () => void; onerror?: () => void } = { result, error: fail ? new Error('open failed') : null };
    queueMicrotask(() => (fail ? req.onerror?.() : req.onsuccess?.()));
    return req;
  };
  const factory = {
    open() {
      const db = {
        closed: false,
        close() { db.closed = true; },
        onversionchange: undefined as undefined | (() => void),
        transaction() {
          if (db.closed) throw new Error('InvalidStateError');
          return { objectStore: () => ({ get: () => request(undefined) }) };
        },
      };
      dbs.push(db);
      const fail = failNext;
      failNext = false;
      return request(db, fail);
    },
  } as unknown as IDBFactory;
  return { factory, dbs, failOnce: () => { failNext = true; } };
}

describe('lazy IndexedDB storage', () => {
  it('opens once and reopens after another tab closes the connection with a version change', async () => {
    const f = fakeFactory();
    const s = lazyIdbStorage(f.factory);
    await s.getBlob('a');
    await s.getBlob('b');
    expect(f.dbs).toHaveLength(1);
    f.dbs[0].onversionchange!();
    expect(f.dbs[0].closed).toBe(true);
    await expect(s.getBlob('c')).resolves.toBeUndefined();
    expect(f.dbs).toHaveLength(2);
  });
  it('tries again after a failed open', async () => {
    const f = fakeFactory();
    const s = lazyIdbStorage(f.factory);
    f.failOnce();
    await expect(s.getBlob('a')).rejects.toThrow('open failed');
    await expect(s.getBlob('a')).resolves.toBeUndefined();
  });
});
