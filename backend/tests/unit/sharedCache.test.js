// Redis stub: a Map-backed fake that two "nodes" (two cache instances) share.
const mockStore = new Map();
let mockConnected = true;
jest.mock('../../src/config/redis', () => ({
  isConnected: () => mockConnected,
  get: async (k) => (mockStore.has(k) ? mockStore.get(k) : null),
  set: async (k, v) => {
    mockStore.set(k, v);
    return 'OK';
  },
  client: {
    incr: async (k) => {
      const n = Number(mockStore.get(k) || 0) + 1;
      mockStore.set(k, String(n));
      return n;
    },
  },
}));

const { createSharedCache } = require('../../src/utils/sharedCache');

describe('sharedCache', () => {
  beforeEach(() => {
    mockStore.clear();
    mockConnected = true;
  });

  test('two nodes share entries through Redis', async () => {
    const nodeA = createSharedCache('t', { ttlMs: 1000 });
    const nodeB = createSharedCache('t', { ttlMs: 1000 });
    await nodeA.set('u1', { n: 1 });
    expect(await nodeB.get('u1')).toEqual({ n: 1 });
  });

  test('invalidate on one node clears the entry on the other', async () => {
    const nodeA = createSharedCache('t', { ttlMs: 1000 });
    const nodeB = createSharedCache('t', { ttlMs: 1000 });
    await nodeA.set('u1', { n: 1 });
    await nodeB.invalidate();
    expect(await nodeA.get('u1')).toBeNull();
  });

  test('falls back to a per-process cache when Redis is down', async () => {
    mockConnected = false;
    const c = createSharedCache('t', { ttlMs: 1000 });
    await c.set('k', { ok: true });
    expect(await c.get('k')).toEqual({ ok: true });
    await c.invalidate();
    expect(await c.get('k')).toBeNull();
  });

  test('local entries expire after the TTL', async () => {
    mockConnected = false;
    const c = createSharedCache('t', { ttlMs: 5 });
    await c.set('k', 1);
    await new Promise((r) => setTimeout(r, 15));
    expect(await c.get('k')).toBeNull();
  });
});
