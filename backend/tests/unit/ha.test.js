const ha = require('../../src/utils/ha');

describe('ha helpers', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  test('getTrustProxy defaults to 1 and parses hop counts and strings', () => {
    delete process.env.TRUST_PROXY;
    expect(ha.getTrustProxy()).toBe(1);
    process.env.TRUST_PROXY = '3';
    expect(ha.getTrustProxy()).toBe(3);
    process.env.TRUST_PROXY = 'loopback';
    expect(ha.getTrustProxy()).toBe('loopback');
    process.env.TRUST_PROXY = 'true';
    expect(ha.getTrustProxy()).toBe(true);
  });

  test('isApiOnly is off by default', () => {
    delete process.env.BACKEND_API_ONLY;
    expect(ha.isApiOnly()).toBe(false);
    process.env.BACKEND_API_ONLY = 'true';
    expect(ha.isApiOnly()).toBe(true);
  });

  test('findWeakSecrets flags placeholders, short and missing secrets', () => {
    process.env.JWT_SECRET = 'change_me_jwt_secret_min_64_chars';
    process.env.JWT_REFRESH_SECRET = 'short';
    delete process.env.ENCRYPTION_KEY;
    const weak = ha.findWeakSecrets();
    expect(weak.join(' ')).toMatch(/JWT_SECRET looks like a placeholder/);
    expect(weak.join(' ')).toMatch(/JWT_REFRESH_SECRET is shorter/);
    expect(weak.join(' ')).toMatch(/ENCRYPTION_KEY is not set/);
  });

  test('findWeakSecrets passes strong values', () => {
    process.env.JWT_SECRET = 'a'.repeat(64);
    process.env.JWT_REFRESH_SECRET = 'b'.repeat(64);
    process.env.ENCRYPTION_KEY = 'f3a91c0d7e2b48a6915dc0e37b82a41f';
    expect(ha.findWeakSecrets()).toEqual([]);
  });

  test('shutdown flag flips once', () => {
    expect(ha.isShuttingDown()).toBe(false);
    ha.markShuttingDown();
    expect(ha.isShuttingDown()).toBe(true);
  });
});
