import {generateKeyPairSync, sign} from 'node:crypto';
import {chmodSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import * as path from 'node:path';

const usage = `Usage:
  node scripts/sign-license.mjs --generate <output-dir>
  node scripts/sign-license.mjs --private-key <private-key.pem> --email <buyer@example.com> [--exp <YYYY-MM-DD>]

License payload: {"v":1,"email":"...","plan":"plus","exp":"...","iat":"..."}
The exp field is optional; omit it for a non-expiring license.
`;

const parseArgs = argv => {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      continue;
    }
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = value;
      i += 1;
    }
  }
  return args;
};

const fail = message => {
  console.error(message);
  console.error(usage);
  process.exit(1);
};

const args = parseArgs(process.argv.slice(2));

if (args.help || Object.keys(args).length === 0) {
  console.log(usage);
  process.exit(args.help ? 0 : 1);
}

if (typeof args.generate === 'string') {
  const outDir = path.resolve(args.generate);
  mkdirSync(outDir, {recursive: true});
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({type: 'pkcs8', format: 'pem'});
  const publicPem = publicKey.export({type: 'spki', format: 'pem'});
  const privatePath = path.join(outDir, 'plus-private-key.pem');
  const publicPath = path.join(outDir, 'plus-public-key.pem');
  writeFileSync(privatePath, privatePem, {encoding: 'utf8', mode: 0o600});
  writeFileSync(publicPath, publicPem, 'utf8');
  try {
    chmodSync(privatePath, 0o600);
  } catch {
    // best effort on filesystems without POSIX modes
  }
  console.log(`Private key (keep secret): ${privatePath}`);
  console.log(`Public key (ship in the app): ${publicPath}`);
  console.log('Copy the public key to desktop/config/plus-public-key.pem or set UCHQUN_PLUS_PUBLIC_KEY.');
  process.exit(0);
}

if (typeof args['private-key'] !== 'string' || typeof args.email !== 'string') {
  fail('--private-key and --email are required.');
}

let privateKey;
try {
  privateKey = readFileSync(path.resolve(args['private-key']), 'utf8');
} catch (error) {
  fail(`Could not read private key: ${error.message}`);
}

const email = args.email.trim();
if (!email) {
  fail('--email must not be empty.');
}

const payload = {
  v: 1,
  email,
  plan: 'plus',
  iat: new Date().toISOString(),
};
if (typeof args.exp === 'string') {
  const expiry = new Date(args.exp);
  if (!Number.isFinite(expiry.getTime())) {
    fail('--exp must be a valid date like 2027-12-31.');
  }
  payload.exp = expiry.toISOString();
}

const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
let signature;
try {
  signature = sign(null, Buffer.from(encodedPayload, 'utf8'), privateKey).toString('base64url');
} catch (error) {
  fail(`Could not sign license: ${error.message}`);
}
console.log(`${encodedPayload}.${signature}`);
