/**
 * Web3 Secret Storage v3 keystore decryption (the format `cast wallet import` writes):
 * KDF scrypt or pbkdf2-hmac-sha256 → derived key; MAC = keccak256(dk[16..32] ‖ ciphertext);
 * private key = AES-128-CTR(dk[0..16], iv).decrypt(ciphertext).
 *
 * Written from the format spec (no wallet library). The decrypted key is returned as a Buffer so the
 * caller can zero it after building the account; it is never logged or put in an error message.
 */
import { createDecipheriv, pbkdf2Sync, scryptSync, timingSafeEqual } from 'node:crypto';
import { keccak256 } from 'viem';
import { z } from 'zod';

const hex = z.string().regex(/^(0x)?[0-9a-fA-F]+$/);
const Keystore = z.object({
  version: z.literal(3),
  address: z.string().optional(),
  crypto: z.object({
    cipher: z.literal('aes-128-ctr'),
    cipherparams: z.object({ iv: hex }),
    ciphertext: hex,
    kdf: z.enum(['scrypt', 'pbkdf2']),
    kdfparams: z.record(z.unknown()),
    mac: hex,
  }),
});

const buf = (h: string) => Buffer.from(h.replace(/^0x/, ''), 'hex');

/** Decrypt a keystore JSON. Throws `KeystoreError` with a safe message on any problem. */
export function decryptKeystore(json: string, password: string): { privateKey: Buffer; address?: string } {
  let k: z.infer<typeof Keystore>;
  try {
    const parsed: unknown = JSON.parse(json);
    // geth writes `crypto`, some tools `Crypto`
    if (parsed && typeof parsed === 'object' && 'Crypto' in parsed && !('crypto' in parsed)) (parsed as Record<string, unknown>).crypto = (parsed as Record<string, unknown>).Crypto;
    k = Keystore.parse(parsed);
  } catch {
    throw new KeystoreError('not a v3 keystore (aes-128-ctr, scrypt/pbkdf2)');
  }
  const c = k.crypto;
  const p = c.kdfparams as Record<string, unknown>;
  const pw = Buffer.from(password.normalize('NFKC'), 'utf8');
  let dk: Buffer;
  try {
    if (c.kdf === 'scrypt') {
      const N = Number(p.n), r = Number(p.r), pp = Number(p.p), dklen = Number(p.dklen);
      if (!(N > 1 && r > 0 && pp > 0 && dklen >= 32)) throw new Error();
      dk = scryptSync(pw, buf(String(p.salt)), dklen, { N, r, p: pp, maxmem: 256 * N * r + 32 * 1024 * 1024 });
    } else {
      if (p.prf !== 'hmac-sha256') throw new Error();
      const iter = Number(p.c), dklen = Number(p.dklen);
      if (!(iter > 0 && dklen >= 32)) throw new Error();
      dk = pbkdf2Sync(pw, buf(String(p.salt)), iter, dklen, 'sha256');
    }
  } catch {
    throw new KeystoreError('unsupported or invalid kdf parameters');
  } finally {
    pw.fill(0);
  }
  const ct = buf(c.ciphertext);
  const mac = buf(keccak256(Buffer.concat([dk.subarray(16, 32), ct])));
  const want = buf(c.mac);
  if (want.length !== mac.length || !timingSafeEqual(mac, want)) {
    dk.fill(0);
    throw new KeystoreError('wrong passphrase (MAC mismatch)');
  }
  const d = createDecipheriv('aes-128-ctr', dk.subarray(0, 16), buf(c.cipherparams.iv));
  const privateKey = Buffer.concat([d.update(ct), d.final()]);
  dk.fill(0);
  if (privateKey.length !== 32) {
    privateKey.fill(0);
    throw new KeystoreError('decrypted key has the wrong length');
  }
  return { privateKey, address: k.address };
}

export class KeystoreError extends Error {
  override readonly name = 'KeystoreError';
}
