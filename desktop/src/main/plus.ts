import {existsSync, readFileSync} from 'node:fs';
import * as path from 'node:path';
import {verify} from 'node:crypto';

import {readJsonFile, writeJsonFile} from './settings';
import type {LicenseActivationResult, PlusStatus} from '../shared/types';

export interface LicensePayload {
  v: 1;
  email: string;
  plan: 'plus';
  exp?: string;
  iat?: string;
}

export type LicenseCheck =
  | {valid: true; payload: LicensePayload}
  | {valid: false; error: string};

const isPayload = (value: unknown): value is LicensePayload => {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const data = value as Record<string, unknown>;
  return (
    data.v === 1 &&
    data.plan === 'plus' &&
    typeof data.email === 'string' &&
    data.email.length > 0 &&
    (data.exp === undefined || typeof data.exp === 'string')
  );
};

/**
 * License key format: base64url(payload JSON) + "." + base64url(ed25519 signature
 * over the ASCII bytes of the encoded payload). The private key stays with the
 * seller; the app only carries the public key.
 */
export const verifyLicenseKey = (
  key: string,
  publicKeyPem: string | null,
): LicenseCheck => {
  if (!publicKeyPem) {
    return {
      valid: false,
      error: 'License verification key is not configured in this build.',
    };
  }
  const trimmed = key.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {valid: false, error: 'License key format is not valid.'};
  }
  const [encodedPayload, encodedSignature] = parts;
  let signature: Buffer;
  try {
    signature = Buffer.from(encodedSignature, 'base64url');
  } catch {
    return {valid: false, error: 'License key format is not valid.'};
  }
  if (signature.length !== 64) {
    return {valid: false, error: 'License key format is not valid.'};
  }
  let validSignature = false;
  try {
    validSignature = verify(
      null,
      Buffer.from(encodedPayload, 'utf8'),
      publicKeyPem,
      signature,
    );
  } catch {
    return {valid: false, error: 'License verification key is invalid.'};
  }
  if (!validSignature) {
    return {valid: false, error: 'License key is not valid.'};
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return {valid: false, error: 'License payload is not valid.'};
  }
  if (!isPayload(payload)) {
    return {valid: false, error: 'License payload is not valid.'};
  }
  if (payload.exp !== undefined) {
    const expiry = Date.parse(payload.exp);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) {
      return {valid: false, error: 'License key has expired.'};
    }
  }
  return {valid: true, payload};
};

export const loadPublicKeyPem = (options: {
  resourcesPath?: string;
  appPath?: string;
  env?: NodeJS.ProcessEnv;
}): string | null => {
  const env = options.env ?? process.env;
  const inline = env.UCHQUN_PLUS_PUBLIC_KEY?.trim();
  if (inline && inline.includes('BEGIN PUBLIC KEY')) {
    return inline;
  }
  const candidates: string[] = [];
  if (options.resourcesPath) {
    candidates.push(path.join(options.resourcesPath, 'config', 'plus-public-key.pem'));
  }
  if (options.appPath) {
    candidates.push(path.join(options.appPath, 'config', 'plus-public-key.pem'));
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      continue;
    }
    try {
      const pem = readFileSync(candidate, 'utf8').trim();
      if (pem.includes('BEGIN PUBLIC KEY') && !pem.includes('REPLACE_WITH')) {
        return pem;
      }
    } catch {
      // try the next candidate
    }
  }
  return null;
};

interface PlusSettings {
  licenseKey?: string;
}

export class PlusManager {
  private readonly settingsPath: string;
  private readonly publicKeyPem: string | null;
  private readonly devUnlock: boolean;
  private licenseKey: string;

  constructor(options: {
    settingsPath: string;
    publicKeyPem: string | null;
    devUnlock?: boolean;
  }) {
    this.settingsPath = options.settingsPath;
    this.publicKeyPem = options.publicKeyPem;
    this.devUnlock = !!options.devUnlock;
    const stored = readJsonFile<PlusSettings>(options.settingsPath, {});
    this.licenseKey =
      typeof stored.licenseKey === 'string' ? stored.licenseKey : '';
  }

  private persist(): void {
    const current = readJsonFile<PlusSettings>(this.settingsPath, {});
    writeJsonFile(this.settingsPath, {...current, licenseKey: this.licenseKey});
  }

  status(): PlusStatus {
    if (this.devUnlock) {
      return {
        unlocked: true,
        source: 'dev',
        licenseConfigured: this.publicKeyPem !== null,
      };
    }
    if (this.licenseKey) {
      const check = verifyLicenseKey(this.licenseKey, this.publicKeyPem);
      if (check.valid) {
        return {
          unlocked: true,
          source: 'license',
          email: check.payload.email,
          expires: check.payload.exp,
          licenseConfigured: this.publicKeyPem !== null,
        };
      }
    }
    return {
      unlocked: false,
      source: 'none',
      licenseConfigured: this.publicKeyPem !== null,
    };
  }

  isUnlocked(): boolean {
    return this.status().unlocked;
  }

  activate(key: string): LicenseActivationResult {
    const check = verifyLicenseKey(key, this.publicKeyPem);
    if (!check.valid) {
      return {ok: false, error: check.error, plus: this.status()};
    }
    this.licenseKey = key.trim();
    this.persist();
    return {ok: true, plus: this.status()};
  }

  deactivate(): PlusStatus {
    this.licenseKey = '';
    this.persist();
    return this.status();
  }
}
