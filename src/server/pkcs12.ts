import { createCipheriv, createHash, createHmac, createPrivateKey, randomBytes } from 'node:crypto';
import { bmp, explicit, nullValue, octets, oid, sequence, set, smallInteger } from './der.js';
import { certificateDer } from './x509.js';

// The file a phone installs its device certificate from: PKCS#12 (RFC 7292), the format both
// iOS ("profile") and Android ("VPN & app user certificate") take, made with Node's own crypto.
//
// The key is encrypted with pbeWithSHAAnd3-KeyTripleDES-CBC and the file sealed with an
// HMAC-SHA1 MAC: the combination every phone reads (iOS refused the newer PBES2 one for years).
// The password is one-time and shown on the computer only; the file is handed out once, during
// pairing, and never written to disk.

const OIDS = {
  data: '1.2.840.113549.1.7.1',
  pkcs8ShroudedKeyBag: '1.2.840.113549.1.12.10.1.2',
  certBag: '1.2.840.113549.1.12.10.1.3',
  x509Certificate: '1.2.840.113549.1.9.22.1',
  friendlyName: '1.2.840.113549.1.9.20',
  localKeyId: '1.2.840.113549.1.9.21',
  pbeWithSHAAnd3KeyTripleDESCBC: '1.2.840.113549.1.12.1.3',
  sha1: '1.3.14.3.2.26',
};

const ITERATIONS = 2048;

/** The password as the PKCS#12 key derivation takes it: UTF-16 big-endian, two zero bytes after. */
function passwordBytes(password: string): Buffer {
  const b = Buffer.alloc((password.length + 1) * 2);
  for (let i = 0; i < password.length; i++) b.writeUInt16BE(password.charCodeAt(i), i * 2);
  return b;
}

/** `src` repeated to fill a whole number of 64-byte blocks (empty stays empty). */
function fill(src: Buffer): Buffer {
  if (src.length === 0) return Buffer.alloc(0);
  const out = Buffer.alloc(64 * Math.ceil(src.length / 64));
  for (let i = 0; i < out.length; i++) out[i] = src[i % src.length]!;
  return out;
}

/** The key derivation of RFC 7292, appendix B.2, with SHA-1. `id`: 1 key, 2 IV, 3 MAC key. */
export function pkcs12Kdf(password: Buffer, salt: Buffer, id: 1 | 2 | 3, iterations: number, n: number): Buffer {
  const u = 20;
  const v = 64;
  const d = Buffer.alloc(v, id);
  const i = Buffer.concat([fill(salt), fill(password)]);
  const out: Buffer[] = [];
  const rounds = Math.ceil(n / u);
  for (let round = 0; round < rounds; round++) {
    let a = createHash('sha1').update(d).update(i).digest();
    for (let r = 1; r < iterations; r++) a = createHash('sha1').update(a).digest();
    out.push(a);
    if (round === rounds - 1) break;
    // I_j = (I_j + B + 1) mod 2^(8v), for each v-byte block of I, B being A repeated.
    for (let j = 0; j < i.length; j += v) {
      let carry = 1;
      for (let k = v - 1; k >= 0; k--) {
        const sum = i[j + k]! + a[k % u]! + carry;
        i[j + k] = sum & 0xff;
        carry = sum >> 8;
      }
    }
  }
  return Buffer.concat(out).subarray(0, n);
}

function contentInfo(der: Buffer): Buffer {
  return sequence(oid(OIDS.data), explicit(0, octets(der)));
}

/** A PKCS#12 file holding one certificate and its key, sealed with `password`. */
export function pkcs12(o: { certPem: string; keyPem: string; password: string; friendlyName: string }): Buffer {
  const pw = passwordBytes(o.password);
  const certDer = certificateDer(o.certPem);
  const keyDer = createPrivateKey(o.keyPem).export({ type: 'pkcs8', format: 'der' });

  // The same id on the certificate and the key is how a reader pairs them.
  const attributes = set(
    sequence(oid(OIDS.friendlyName), set(bmp(o.friendlyName))),
    sequence(oid(OIDS.localKeyId), set(octets(createHash('sha1').update(certDer).digest()))),
  );

  const salt = randomBytes(8);
  const cipher = createCipheriv('des-ede3-cbc', pkcs12Kdf(pw, salt, 1, ITERATIONS, 24), pkcs12Kdf(pw, salt, 2, ITERATIONS, 8));
  const encryptedKey = Buffer.concat([cipher.update(keyDer), cipher.final()]);
  const keyBag = sequence(
    oid(OIDS.pkcs8ShroudedKeyBag),
    explicit(0, sequence(sequence(oid(OIDS.pbeWithSHAAnd3KeyTripleDESCBC), sequence(octets(salt), smallInteger(ITERATIONS))), octets(encryptedKey))),
    attributes,
  );
  // The certificate is public: it is stored without encryption, as OpenSSL does with -certpbe NONE.
  const certBag = sequence(oid(OIDS.certBag), explicit(0, sequence(oid(OIDS.x509Certificate), explicit(0, octets(certDer)))), attributes);

  const authSafe = sequence(contentInfo(sequence(certBag)), contentInfo(sequence(keyBag)));
  const macSalt = randomBytes(8);
  const mac = createHmac('sha1', pkcs12Kdf(pw, macSalt, 3, ITERATIONS, 20)).update(authSafe).digest();
  const macData = sequence(sequence(sequence(oid(OIDS.sha1), nullValue()), octets(mac)), octets(macSalt), smallInteger(ITERATIONS));
  return sequence(smallInteger(3), contentInfo(authSafe), macData);
}
