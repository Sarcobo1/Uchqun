# Desktop build config

## Plus license verification key

Uchqun checks Uchqun Plus license keys offline with an Ed25519 public key.
Put the public key here as `plus-public-key.pem` (PEM, `BEGIN PUBLIC KEY`):

```
desktop/config/plus-public-key.pem
```

electron-builder copies this folder to `Contents/Resources/config` inside the
app, and the main process reads `Resources/config/plus-public-key.pem` at
startup. You can also supply the key at runtime through the
`UCHQUN_PLUS_PUBLIC_KEY` environment variable (the full PEM text).

Never commit the **private** key. Keep it on the machine that issues licenses.

Create a key pair and sign a license:

```bash
# 1. Generate keys (writes plus-private-key.pem and plus-public-key.pem)
node desktop/scripts/sign-license.mjs --generate ./keys

# 2. Ship the public key with the desktop build
cp keys/plus-public-key.pem desktop/config/plus-public-key.pem

# 3. Issue a license for a buyer (omit --exp for a non-expiring key)
node desktop/scripts/sign-license.mjs \
  --private-key ./keys/plus-private-key.pem \
  --email buyer@example.com \
  --exp 2027-12-31
```

License keys are verified in the Electron main process. `ik_llamacpp` and
`mlx` are also rejected by the main-process load handler with `PLUS_REQUIRED`
when Plus is not active, so the renderer gate is not the only barrier.

For development only, an unpacked build (`yarn start`) unlocks Plus when
`UCHQUN_PLUS_DEV_UNLOCK=1` is set. Packaged builds ignore this variable.
