import {createRemoteJWKSet, jwtVerify, SignJWT} from 'jose';
import {digest, encoder, normalizeNickname, randomToken, RequestError} from './protocol.js';

const issuers = ['accounts.google.com', 'https://accounts.google.com'];
const googleJwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const issuer = 'castle-multiplayer';
const sessionInvalid = () => new RequestError(401, 'SESSION_INVALID', '登录已失效，请重新登录');
const googleInvalid = () => new RequestError(401, 'GOOGLE_INVALID', 'Google 登录验证失败，请重试');

export function createAuth({secret, googleClientId, ledger, googleKeys = googleJwks}) {
  const key = typeof secret === 'string' && encoder.encode(secret).length >= 32 ? encoder.encode(secret) : null;

  function requireKey() {
    if (!key) throw new RequestError(503, 'SERVICE_UNCONFIGURED', '联机服务尚未配置');
    return key;
  }

  async function sign(payload, audience, expiry) {
    return new SignJWT(payload)
      .setProtectedHeader({alg: 'HS256'})
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(expiry)
      .sign(requireKey());
  }

  async function verify(token, audience) {
    return (await jwtVerify(token, requireKey(), {
      issuer, audience, algorithms: ['HS256'], requiredClaims: ['iat', 'exp']
    })).payload;
  }

  async function session(profile) {
    return {token: await sign({profile}, 'castle-session', '30d'), profile};
  }

  async function authenticated(request) {
    requireKey();
    const header = request.headers.get('Authorization');
    if (!header) throw new RequestError(401, 'AUTH_REQUIRED', '请先登录');
    const match = /^Bearer ([\w.-]{1,2048})$/.exec(header);
    if (!match) throw sessionInvalid();
    let profile;
    try {
      ({profile} = await verify(match[1], 'castle-session'));
      if (!profile || !/^(?:u_[a-f0-9]{32}|g_[a-f0-9]{64})$/.test(profile.id)
        || !['guest', 'google'].includes(profile.provider)) throw new Error('invalid profile');
      normalizeNickname(profile.nickname);
    } catch {
      throw sessionInvalid();
    }
    if (profile.provider === 'google') {
      const current = await ledger('profile', profile.id, 'get');
      if (current) profile.nickname = current;
    }
    return profile;
  }

  function requireGoogle() {
    if (!googleClientId) throw new RequestError(404, 'GOOGLE_DISABLED', '暂未开放 Google 登录');
    requireKey();
  }

  return {
    authenticated,
    guest(nickname) {
      return session({id: `u_${crypto.randomUUID().replaceAll('-', '')}`, nickname: normalizeNickname(nickname), provider: 'guest'});
    },
    async challenge(origin) {
      requireGoogle();
      const nonce = randomToken();
      return {nonce, challenge: await sign({nonce, origin}, 'castle-google', '5m')};
    },
    async google({credential, challenge, nickname}, origin) {
      requireGoogle();
      if (typeof credential !== 'string' || credential.length > 6500 || typeof challenge !== 'string' || challenge.length > 1200) {
        throw googleInvalid();
      }
      const customName = nickname == null || nickname === '' ? null : normalizeNickname(nickname);
      let identity;
      let expected;
      try {
        expected = await verify(challenge, 'castle-google');
        if (expected.origin !== origin || typeof expected.nonce !== 'string') throw googleInvalid();
        ({payload: identity} = await jwtVerify(credential, googleKeys, {
          issuer: issuers,
          audience: googleClientId,
          algorithms: ['RS256'],
          requiredClaims: ['iat', 'exp', 'nonce', 'sub']
        }));
        if (identity.nonce !== expected.nonce || typeof identity.sub !== 'string' || !identity.sub.length
          || identity.sub.length > 255 || (identity.azp && identity.azp !== googleClientId)) throw googleInvalid();
      } catch {
        throw googleInvalid();
      }
      if (!await ledger('challenge', await digest(expected.nonce), 'claim', expected.exp * 1000)) throw googleInvalid();
      const id = `g_${await digest(`google:${identity.sub}`)}`;
      const displayName = await ledger('profile', id, 'initialize', customName || `玩家-${id.slice(2, 10)}`);
      return session({id, nickname: displayName, provider: 'google'});
    },
    async update(profile, nickname) {
      const next = normalizeNickname(nickname);
      if (profile.provider === 'google') await ledger('profile', profile.id, 'put', next);
      return session({...profile, nickname: next});
    }
  };
}
