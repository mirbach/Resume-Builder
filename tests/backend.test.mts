// Security tests for the self-hosted Express backend helpers. Run with: npm run test:security
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateHost, assertSafeUrl } from '../packages/backend/src/lib/ssrf';
import { sniffImageType } from '../packages/backend/src/lib/image';

test('backend SSRF: private, loopback, link-local and metadata hosts are blocked', () => {
  for (const host of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.0.1', '169.254.169.254', '100.64.0.1', '[::1]', '[fd00::1]', '[::ffff:127.0.0.1]']) {
    assert.equal(isPrivateHost(host), true, host);
  }
  for (const host of ['example.com', '8.8.8.8', '172.32.0.1']) assert.equal(isPrivateHost(host), false, host);
});

test('backend SSRF: only https URLs without credentials are accepted', () => {
  assert.doesNotThrow(() => assertSafeUrl('https://idp.example.com'));
  assert.throws(() => assertSafeUrl('http://idp.example.com'));
  assert.throws(() => assertSafeUrl('https://a:b@idp.example.com'));
  assert.throws(() => assertSafeUrl('https://[::1]/'));
});

test('backend uploads: the file type and extension come from the bytes', () => {
  const pad = (b: number[]) => new Uint8Array([...b, ...new Array(16).fill(0)]);
  assert.deepEqual(sniffImageType(pad([0xff, 0xd8, 0xff])), { mime: 'image/jpeg', ext: '.jpg' });
  assert.deepEqual(sniffImageType(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), { mime: 'image/png', ext: '.png' });
  assert.equal(sniffImageType(new TextEncoder().encode('<svg onload="alert(1)"/>')), null);
  assert.equal(sniffImageType(new TextEncoder().encode('<html>')), null);
});
