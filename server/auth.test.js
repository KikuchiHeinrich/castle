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
    if (operation === 'merge') {
      const current = typeof data.get(entry) === 'string'
        ? {nickname: data.get(entry), avatarUrl: null}
        : (data.get(entry) && typeof data.get(entry) === 'object' ? data.get(entry) : {});
      const merged = {...current, ...value};
      data.set(entry, merged);
      return merged;
    }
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
  assert.equal(guest.profile.avatarId, 'knight');
  assert.equal(guest.profile.avatarUrl, null);
  const archer = await auth.guest('弓手', 'archer');
  assert.equal(archer.profile.avatarId, 'archer');
  await assert.rejects(async () => auth.guest('非法头像', 'https://example.com/avatar.png'), {code: 'INVALID_AVATAR'});
  assert.deepEqual((await auth.update(guest.profile, '城   堡')).profile, {...guest.profile, nickname: '城 堡'});
  const parts = guest.token.split('.');
  parts[2] = (parts[2][0] === 'a' ? 'b' : 'a') + parts[2].slice(1);
  await assert.rejects(() => auth.authenticated(request(parts.join('.'))), {code: 'SESSION_INVALID'});
});

test('legacy guest sessions fall back to knight and discard untrusted portrait claims', async () => {
  const auth = createAuth({secret: localSecret, ledger: testLedger()});
  const key = new TextEncoder().encode(localSecret);
  const issueLegacySession = profile => new SignJWT({profile})
    .setProtectedHeader({alg: 'HS256'})
    .setIssuer('castle-multiplayer')
    .setAudience('castle-session')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(key);
  const request = token => new Request(origin, {headers: {Authorization: `Bearer ${token}`}});
  const legacy = await auth.authenticated(await issueLegacySession({
    id: `u_${'a'.repeat(32)}`, provider: 'guest', nickname: '旧版游客'
  }).then(request));
  assert.equal(legacy.avatarId, 'knight');
  assert.equal(legacy.avatarUrl, null);

  const malformed = await auth.authenticated(await issueLegacySession({
    id: `u_${'b'.repeat(32)}`, provider: 'guest', nickname: '旧头像', avatarId: 'dragon', avatarUrl: 'https://evil.example/p.png'
  }).then(request));
  assert.equal(malformed.avatarId, 'knight');
  assert.equal(malformed.avatarUrl, null);
});

test('Google sign-in requires a valid issuer, audience, expiry, signature, nonce, and unused challenge', async () => {
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const {privateKey: wrongKey} = await generateKeyPair('RS256');
  const auth = createAuth({secret: localSecret, googleClientId: clientId, ledger: testLedger(), googleKeys: publicKey});
  const credential = (nonce, options = {}) => new SignJWT({nonce, ...(options.picture ? {picture: options.picture} : {})})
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
  const signed = await credential(nonce, {picture: 'https://lh3.googleusercontent.com/avatar/photo'});
  await assert.rejects(() => auth.google({credential: signed, challenge}, 'https://other.example'), {code: 'GOOGLE_INVALID'});
  const signedIn = await auth.google({credential: signed, challenge, nickname: '骑士'}, origin);
  assert.match(signedIn.profile.id, /^g_[a-f0-9]{64}$/);
  assert.equal(signedIn.profile.nickname, '骑士');
  assert.equal(signedIn.profile.avatarId, null);
  assert.equal(signedIn.profile.avatarUrl, 'https://lh3.googleusercontent.com/avatar/photo');
  assert.equal((await auth.authenticated(new Request(origin, {
    headers: {Authorization: `Bearer ${signedIn.token}`}
  }))).avatarUrl, 'https://lh3.googleusercontent.com/avatar/photo');
  await assert.rejects(() => auth.google({credential: signed, challenge}, origin), {code: 'GOOGLE_INVALID'});

  await auth.update(signedIn.profile, '新骑士');
  const returning = await auth.challenge(origin);
  const refreshed = await auth.google({credential: await credential(returning.nonce), challenge: returning.challenge}, origin);
  assert.deepEqual(refreshed.profile, {...signedIn.profile, nickname: '新骑士'});

  const unsafeChallenge = await auth.challenge(origin);
  const unsafePicture = await auth.google({
    credential: await credential(unsafeChallenge.nonce, {picture: 'https://evil.example/image.png'}),
    challenge: unsafeChallenge.challenge,
  }, origin);
  assert.equal(unsafePicture.profile.avatarUrl, signedIn.profile.avatarUrl);
});
