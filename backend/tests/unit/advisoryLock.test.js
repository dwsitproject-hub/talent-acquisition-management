const mockTx = { $queryRaw: jest.fn() };
jest.mock('../../src/config/prismaBase', () => ({
  $transaction: jest.fn(async (fn) => fn(mockTx)),
}));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { runWithAdvisoryLock, lockKey } = require('../../src/utils/advisoryLock');

describe('advisoryLock', () => {
  beforeEach(() => mockTx.$queryRaw.mockReset());

  test('lockKey is stable, distinct per name and fits a signed bigint', () => {
    expect(lockKey('a')).toBe(lockKey('a'));
    expect(lockKey('a')).not.toBe(lockKey('b'));
    expect(lockKey('a') >= -(2n ** 63n) && lockKey('a') < 2n ** 63n).toBe(true);
  });

  test('runs the job when the lock is acquired', async () => {
    mockTx.$queryRaw.mockResolvedValue([{ locked: true }]);
    const fn = jest.fn().mockResolvedValue('done');
    await expect(runWithAdvisoryLock('job', fn)).resolves.toEqual({ ran: true, result: 'done' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test('skips the job when another node holds the lock', async () => {
    mockTx.$queryRaw.mockResolvedValue([{ locked: false }]);
    const fn = jest.fn();
    await expect(runWithAdvisoryLock('job', fn)).resolves.toEqual({ ran: false });
    expect(fn).not.toHaveBeenCalled();
  });
});
