import assert from 'node:assert/strict';
import {test} from 'node:test';
import {generateKeyPair, SignJWT} from 'jose';
import {createAuth} from './auth.js';

const origin = 'https://castle.example';
const clientId = 'example.apps.googleusercontent.com';
const localSecret = 'secret-for-tests-only-at-least-thirty-two-bytes';

function testLedger() {
  const data = new Map();
  return async (kind, key, operation, value) => {
    const entry = `${kind}/${key}`;
    if (operation === 'claim') {
      if (data.has(entry)) return false;
      data.set(entry, true);
      return true;
    }
    if (operation === 'get') return data.get(entry) ?? null;
    if (operation === 'initialize' && data.has(entry)) return data.get(entry);
    data.set(entry, value);
    return value;
  };
}

test('guest sessions authenticate, rename, reject tampering, and accept a single Chinese character', async () => {
  const auth = createAuth({secret: localSecret, ledger: testLedger()});
  await assert.rejects(async () => auth.guest('<svg>'), {code: 'INVALID_NICKNAME'});
  const guest = await auth.guest('  王 ');
  assert.match(guest.profile.id, /^u_[a-f0-9]{32}$/);
  const request = token => new Request(origin, {headers: {Authorization: `Bearer ${token}`}});
  assert.deepEqual(await auth.authenticated(request(guest.token)), guest.profile);
  assert.equal(guest.profile.nickname, '王');
  assert.deepEqual((await auth.update(guest.profile, '城   堡')).profile, {...guest.profile, nickname: '城 堡'});
  const parts = guest.token.split('.');
  parts[2] = (parts[2][0] === 'a' ? 'b' : 'a') + parts[2].slice(1);
  await assert.rejects(() => auth.authenticated(request(parts.join('.'))), {code: 'SESSION_INVALID'});
});

test('Google sign-in requires a valid issuer, audience, expiry, signature, nonce, and unused challenge', async () => {
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const {privateKey: wrongKey} = await generateKeyPair('RS256');
  const auth = createAuth({secret: localSecret, googleClientId: clientId, ledger: testLedger(), googleKeys: publicKey});
  const credential = (nonce, options = {}) => new SignJWT({nonce})
    .setProtectedHeader({alg: 'RS256'})
    .setIssuer(options.issuer || 'https://accounts.google.com')
    .setAudience(options.audience || clientId)
    .setSubject('google-account-test-007')
    .setIssuedAt()
    .setExpirationTime(options.expiration || '1h')
    .sign(options.key || privateKey);
  const {nonce, challenge} = await auth.challenge(origin);
  const options = [
    {issuer: 'https://example.org'}, {audience: 'someone-else'}, {expiration: '1h ago'}, {key: wrongKey}
  ];
  for (const bad of options) {
    await assert.rejects(async () => auth.google({credential: await credential(nonce, bad), challenge}, origin), {code: 'GOOGLE_INVALID'});
  }
  await assert.rejects(async () => auth.google({credential: await credential('wrong'), challenge}, origin), {code: 'GOOGLE_INVALID'});
  const signed = await credential(nonce);
  await assert.rejects(() => auth.google({credential: signed, challenge}, 'https://other.example'), {code: 'GOOGLE_INVALID'});
  const signedIn = await auth.google({credential: signed, challenge, nickname: '骑士'}, origin);
  assert.match(signedIn.profile.id, /^g_[a-f0-9]{64}$/);
  assert.equal(signedIn.profile.nickname, '骑士');
  await assert.rejects(() => auth.google({credential: signed, challenge}, origin), {code: 'GOOGLE_INVALID'});

  await auth.update(signedIn.profile, '新骑士');
  const returning = await auth.challenge(origin);
  const refreshed = await auth.google({credential: await credential(returning.nonce), challenge: returning.challenge}, origin);
  assert.deepEqual(refreshed.profile, {...signedIn.profile, nickname: '新骑士'});
});
