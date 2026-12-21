import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync, sign} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const {PlusManager, verifyLicenseKey, loadPublicKeyPem} = require(
  '../dist/main/plus.js',
);

const desktopDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const makeKeyPair = () => {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicPem: publicKey.export({type: 'spki', format: 'pem'}).toString(),
  };
};

const encodePayload = payload =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');

const signPayload = (privateKey, payload) => {
  const encoded = encodePayload(payload);
  const signature = sign(
    null,
    Buffer.from(encoded, 'utf8'),
    privateKey,
  ).toString('base64url');
  return `${encoded}.${signature}`;
};

const tempDir = t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'uchqun-plus-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
};

test('verifyLicenseKey accepts a signed payload', () => {
  const {privateKey, publicPem} = makeKeyPair();
  const key = signPayload(privateKey, {
    v: 1,
    email: 'buyer@example.com',
    plan: 'plus',
    exp: '2099-01-01T00:00:00.000Z',
  });
  const check = verifyLicenseKey(key, publicPem);
  assert.equal(check.valid, true);
  assert.equal(check.payload.email, 'buyer@example.com');
  assert.equal(check.payload.plan, 'plus');
});

test('verifyLicenseKey rejects missing key, bad format, tampering and wrong key', () => {
  const {privateKey, publicPem} = makeKeyPair();
  const other = makeKeyPair();
  assert.match(
    verifyLicenseKey('whatever', null).error,
    /not configured/,
  );
  assert.match(verifyLicenseKey('', publicPem).error, /format/);
  assert.match(verifyLicenseKey('onlyonepart', publicPem).error, /format/);
  assert.match(verifyLicenseKey('a.b', publicPem).error, /format/);

  const payload = {v: 1, email: 'buyer@example.com', plan: 'plus'};
  const valid = signPayload(privateKey, payload);
  const [encoded, signature] = valid.split('.');
  const tampered = `${encodePayload({...payload, email: 'attacker@example.com'})}.${signature}`;
  assert.equal(verifyLicenseKey(tampered, publicPem).valid, false);
  assert.match(verifyLicenseKey(tampered, publicPem).error, /not valid/);
  assert.equal(verifyLicenseKey(valid, other.publicPem).valid, false);
  assert.match(verifyLicenseKey(valid, 'not a pem').error, /verification key/);
  assert.equal(verifyLicenseKey(valid, publicPem).valid, true);
  assert.ok(encoded.length > 0);
});

test('verifyLicenseKey rejects expired, malformed and wrong-plan payloads', () => {
  const {privateKey, publicPem} = makeKeyPair();
  const expired = signPayload(privateKey, {
    v: 1,
    email: 'buyer@example.com',
    plan: 'plus',
    exp: '2000-01-01T00:00:00.000Z',
  });
  assert.match(verifyLicenseKey(expired, publicPem).error, /expired/);

  const badPlan = signPayload(privateKey, {
    v: 1,
    email: 'buyer@example.com',
    plan: 'free',
  });
  assert.match(verifyLicenseKey(badPlan, publicPem).error, /payload/);

  const noEmail = signPayload(privateKey, {v: 1, email: '', plan: 'plus'});
  assert.match(verifyLicenseKey(noEmail, publicPem).error, /payload/);

  const garbage = `${Buffer.from('hello', 'utf8').toString('base64url')}.${Buffer.alloc(64).toString('base64url')}`;
  const garbageCheck = verifyLicenseKey(garbage, publicPem);
  assert.equal(garbageCheck.valid, false);
});

test('PlusManager activates, persists and deactivates a license', t => {
  const dir = tempDir(t);
  const settingsPath = path.join(dir, 'settings.json');
  const {privateKey, publicPem} = makeKeyPair();
  const key = signPayload(privateKey, {
    v: 1,
    email: 'buyer@example.com',
    plan: 'plus',
    exp: '2099-01-01T00:00:00.000Z',
  });

  const manager = new PlusManager({settingsPath, publicKeyPem: publicPem});
  assert.deepEqual(manager.status(), {
    unlocked: false,
    source: 'none',
    licenseConfigured: true,
  });
  const result = manager.activate(key);
  assert.equal(result.ok, true);
  assert.equal(result.plus.unlocked, true);
  assert.equal(result.plus.source, 'license');
  assert.equal(result.plus.email, 'buyer@example.com');
  assert.equal(result.plus.expires, '2099-01-01T00:00:00.000Z');
  assert.equal(manager.isUnlocked(), true);

  const stored = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(stored.licenseKey, key);

  const reloaded = new PlusManager({settingsPath, publicKeyPem: publicPem});
  assert.equal(reloaded.status().unlocked, true);
  assert.equal(reloaded.status().source, 'license');

  const afterDeactivate = reloaded.deactivate();
  assert.equal(afterDeactivate.unlocked, false);
  assert.equal(reloaded.isUnlocked(), false);
  const cleared = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(cleared.licenseKey, '');
});

test('PlusManager rejects activation without a configured key or with a bad key', t => {
  const dir = tempDir(t);
  const settingsPath = path.join(dir, 'settings.json');
  const {privateKey, publicPem} = makeKeyPair();
  const validKey = signPayload(privateKey, {
    v: 1,
    email: 'buyer@example.com',
    plan: 'plus',
  });

  const noConfig = new PlusManager({settingsPath, publicKeyPem: null});
  const failed = noConfig.activate(validKey);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /not configured/);
  assert.equal(failed.plus.licenseConfigured, false);
  assert.equal(failed.plus.unlocked, false);

  const configured = new PlusManager({settingsPath, publicKeyPem: publicPem});
  const bad = configured.activate('not-a-license');
  assert.equal(bad.ok, false);
  assert.equal(configured.isUnlocked(), false);
});

test('PlusManager dev unlock only reports developer status', t => {
  const dir = tempDir(t);
  const settingsPath = path.join(dir, 'settings.json');
  const manager = new PlusManager({
    settingsPath,
    publicKeyPem: null,
    devUnlock: true,
  });
  assert.deepEqual(manager.status(), {
    unlocked: true,
    source: 'dev',
    licenseConfigured: false,
  });
  assert.equal(manager.activate('bad').ok, false);
  assert.equal(manager.deactivate().source, 'dev');
});

test('loadPublicKeyPem prefers env, then resources, then app path', t => {
  const dir = tempDir(t);
  const {publicPem} = makeKeyPair();
  const resources = path.join(dir, 'Resources');
  const appPath = path.join(dir, 'app');
  mkdirSync(path.join(resources, 'config'), {recursive: true});
  mkdirSync(path.join(appPath, 'config'), {recursive: true});

  assert.equal(
    loadPublicKeyPem({resourcesPath: resources, appPath, env: {}}),
    null,
  );

  writeFileSync(
    path.join(resources, 'config', 'plus-public-key.pem'),
    '-----BEGIN PUBLIC KEY-----\nREPLACE_WITH_YOUR_ED25519_PUBLIC_KEY\n-----END PUBLIC KEY-----\n',
  );
  assert.equal(
    loadPublicKeyPem({resourcesPath: resources, appPath, env: {}}),
    null,
  );

  writeFileSync(path.join(resources, 'config', 'plus-public-key.pem'), publicPem);
  assert.equal(
    loadPublicKeyPem({resourcesPath: resources, appPath, env: {}}),
    publicPem.trim(),
  );

  const envPem = publicPem.trim();
  assert.equal(
    loadPublicKeyPem({
      resourcesPath: resources,
      appPath,
      env: {UCHQUN_PLUS_PUBLIC_KEY: envPem},
    }),
    envPem,
  );

  rmSync(path.join(resources, 'config', 'plus-public-key.pem'));
  writeFileSync(path.join(appPath, 'config', 'plus-public-key.pem'), publicPem);
  assert.equal(
    loadPublicKeyPem({resourcesPath: resources, appPath, env: {}}),
    publicPem.trim(),
  );
});

test('sign-license script generates keys and signs verifiable licenses', t => {
  const dir = tempDir(t);
  const keysDir = path.join(dir, 'keys');
  const script = path.join(desktopDir, 'scripts', 'sign-license.mjs');
  execFileSync(process.execPath, [script, '--generate', keysDir], {
    encoding: 'utf8',
  });
  const publicPem = readFileSync(path.join(keysDir, 'plus-public-key.pem'), 'utf8');
  const privatePath = path.join(keysDir, 'plus-private-key.pem');

  const license = execFileSync(
    process.execPath,
    [
      script,
      '--private-key',
      privatePath,
      '--email',
      'buyer@example.com',
      '--exp',
      '2099-01-01',
    ],
    {encoding: 'utf8'},
  ).trim();
  const check = verifyLicenseKey(license, publicPem);
  assert.equal(check.valid, true);
  assert.equal(check.payload.email, 'buyer@example.com');
  assert.equal(check.payload.exp, '2099-01-01T00:00:00.000Z');

  const expiredLicense = execFileSync(
    process.execPath,
    [
      script,
      '--private-key',
      privatePath,
      '--email',
      'buyer@example.com',
      '--exp',
      '2000-01-01',
    ],
    {encoding: 'utf8'},
  ).trim();
  assert.match(verifyLicenseKey(expiredLicense, publicPem).error, /expired/);
});
