import { hashIp, ipTracker, normalizeClientIp } from './client-ip.js';

describe('normalizeClientIp', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['  203.0.113.7 ', '203.0.113.7'],
    // IPv4-mapped IPv6 is the IPv4 (dotted and hexadecimal forms)
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::FFFF:203.0.113.7', '203.0.113.7'],
    ['::ffff:cb00:7107', '203.0.113.7'],
    ['0:0:0:0:0:ffff:cb00:7107', '203.0.113.7'],
    // every other IPv6 is its /64
    ['2001:db8:abcd:12::1', '2001:db8:abcd:12::/64'],
    ['2001:db8:abcd:12:ffff:ffff:ffff:ffff', '2001:db8:abcd:12::/64'],
    ['2001:0DB8:ABCD:0012:0000:0000:0000:0001', '2001:db8:abcd:12::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['64:ff9b::192.0.2.33', '64:ff9b:0:0::/64'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeClientIp(input)).toBe(expected);
  });

  it('puts two addresses of the same /64 under one key and different /64s apart', () => {
    expect(normalizeClientIp('2001:db8:1:2:aaaa::1')).toBe(
      normalizeClientIp('2001:db8:1:2:bbbb:cccc:dddd:eeee'),
    );
    expect(normalizeClientIp('2001:db8:1:2::1')).not.toBe(
      normalizeClientIp('2001:db8:1:3::1'),
    );
  });

  it.each([
    undefined,
    null,
    '',
    '   ',
    'not-an-ip',
    '999.1.1.1',
    '1.2.3',
    '::g',
  ])('maps %j to the single "unknown" key', (input) => {
    expect(normalizeClientIp(input as string | undefined)).toBe('unknown');
  });
});

describe('ipTracker and hashIp', () => {
  it('tracks by normalised IP, falling back to the socket and to unknown', () => {
    expect(ipTracker({ ip: '::ffff:10.0.0.9' })).toBe('ip:10.0.0.9');
    expect(ipTracker({ ip: '2001:db8:1:2::9' })).toBe('ip:2001:db8:1:2::/64');
    expect(ipTracker({ socket: { remoteAddress: '10.0.0.1' } })).toBe(
      'ip:10.0.0.1',
    );
    expect(ipTracker({})).toBe('ip:unknown');
  });

  it('hashes with an HMAC: 32 hex characters, stable, secret dependent, never the IP', () => {
    const hash = hashIp('secret-a', '203.0.113.7');
    expect(hash).toMatch(/^[0-9a-f]{32}$/);
    expect(hashIp('secret-a', '203.0.113.7')).toBe(hash);
    expect(hashIp('secret-b', '203.0.113.7')).not.toBe(hash);
    expect(hash).not.toContain('203');
  });
});
