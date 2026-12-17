import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { keccak256 } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { decryptKeystore } from './keystore';

// Test vectors from the Web3 Secret Storage definition (password "testpassword").
const KEY = '7a28b5ba57c53603b0b07b56bba752f7784bf506fa95edc395f5cf6c7514fe9d';
const PBKDF2 = JSON.stringify({
  crypto: {
    cipher: 'aes-128-ctr',
    cipherparams: { iv: '6087dab2f9fdbbfaddc31a909735c1e6' },
    ciphertext: '5318b4d5bcd28de64ee5559e671353e16f075ecae9f99c7a79a38af5f869aa46',
    kdf: 'pbkdf2',
    kdfparams: { c: 262144, dklen: 32, prf: 'hmac-sha256', salt: 'ae3cd4e7013836a3df6bd7241b12db061dbe2c6785853cce422d148a624ce0bd' },
    mac: '517ead924a9d0dc3124507e3393d175ce3ff7c1e96529c6c555ce9e51205e9b2',
  },
  id: '3198bc9c-6672-5ab3-d995-4942343ae5b6',
  version: 3,
});
const SCRYPT = JSON.stringify({
  crypto: {
    cipher: 'aes-128-ctr',
    cipherparams: { iv: '83dbcc02d8ccb40e466191a123791e0e' },
    ciphertext: 'd172bf743a674da9cdad04534d56926ef8358534d458fffccd4e6ad2fbde479c',
    kdf: 'scrypt',
    kdfparams: { dklen: 32, n: 262144, p: 8, r: 1, salt: 'ab0c7876052600dd703518d6fc3fe8984592145b591fc8fb5c6d43190334ba19' },
    mac: '2103ac29920d71da29f15d75b4a16dbe95cfd7ff8faea1056c33131d846e3097',
  },
  id: '3198bc9c-6672-5ab3-d995-4942343ae5b6',
  version: 3,
});

/** Our own encryptor (test only), with cheap scrypt params, for round trips. */
function encrypt(key: Buffer, password: string, N = 1024) {
  const salt = randomBytes(32), iv = randomBytes(16);
  const dk = scryptSync(Buffer.from(password), salt, 32, { N, r: 8, p: 1 });
  const c = createCipheriv('aes-128-ctr', dk.subarray(0, 16), iv);
  const ct = Buffer.concat([c.update(key), c.final()]);
  const mac = keccak256(Buffer.concat([dk.subarray(16, 32), ct])).slice(2);
  return JSON.stringify({
    version: 3,
    crypto: { cipher: 'aes-128-ctr', cipherparams: { iv: iv.toString('hex') }, ciphertext: ct.toString('hex'), kdf: 'scrypt', kdfparams: { n: N, r: 8, p: 1, dklen: 32, salt: salt.toString('hex') }, mac },
  });
}

describe('decryptKeystore', () => {
  it('decrypts the spec pbkdf2 vector', () => {
    expect(decryptKeystore(PBKDF2, 'testpassword').privateKey.toString('hex')).toBe(KEY);
  });

  // The spec's scrypt vector uses r=1, N=2^18. OpenSSL (Node) enforces scrypt's N < 2^(16·r), so it
  // refuses it; `cast wallet import` (N=2^13, r=8) and geth (N=2^18, r=8) keystores are fine.
  it('refuses the r=1 spec scrypt vector with a clear error', () => {
    expect(() => decryptKeystore(SCRYPT, 'testpassword')).toThrow(/kdf parameters/);
  });

  it('decrypts a foundry-style scrypt keystore (N=8192, r=8)', () => {
    const key = randomBytes(32);
    expect(decryptKeystore(encrypt(key, 'pw', 8192), 'pw').privateKey.equals(key)).toBe(true);
  });

  it('round-trips our own encryption and rejects a wrong passphrase without leaking', () => {
    const key = randomBytes(32);
    const ks = encrypt(key, 'correct horse');
    expect(decryptKeystore(ks, 'correct horse').privateKey.equals(key)).toBe(true);
    let msg = '';
    try {
      decryptKeystore(ks, 'wrong');
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/wrong passphrase/);
    expect(msg).not.toContain(key.toString('hex'));
    expect(privateKeyToAddress(`0x${key.toString('hex')}`)).toMatch(/^0x/);
  });

  it('rejects junk', () => {
    expect(() => decryptKeystore('{}', 'x')).toThrow(/not a v3 keystore/);
    expect(() => decryptKeystore('not json', 'x')).toThrow(/not a v3 keystore/);
  });
});
