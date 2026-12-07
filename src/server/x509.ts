import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { bits, boolTrue, explicit, integer, octets, oid, sequence, set, time, tlv, utf8 } from './der.js';

// Certificates for phone access, made with Node's own crypto: no dependency.
//
// ShellYard is its own small certificate authority, one per local network (subnet) phone access
// was used on. A phone trusts the root of a network once; the root then vouches for:
// - the certificate of this computer's address, made at each start of phone access;
// - the certificate of each paired device, which the device presents to get in (mutual TLS).
// The root is limited by a name constraint to the one subnet it was made for, and to the
// reserved name "invalid": even with its key, a phone that trusts it accepts nothing it signs
// for a website, nor for an address outside that subnet.
//
// The encoding is DER (X.690) of X.509 v3 (RFC 5280), only as much of it as these certificates
// need. Keys are ECDSA P-256, signatures ECDSA with SHA-256.

/** How long a root lasts. */
const AUTHORITY_YEARS = 10;
/** How long a certificate of this computer lasts; it is made again at each start of phone access. */
export const SERVER_DAYS = 30;
/** How long a device's certificate lasts; the device is then paired again. */
export const DEVICE_DAYS = 30;
/** Backdating, for phones whose clock is a little behind. */
const SKEW_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const OID = {
  commonName: '2.5.4.3',
  ecPublicKey: '1.2.840.10045.2.1',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
  clientAuth: '1.3.6.1.5.5.7.3.2',
  subjectAltName: '2.5.29.17',
  nameConstraints: '2.5.29.30',
  subjectKeyIdentifier: '2.5.29.14',
  authorityKeyIdentifier: '2.5.29.35',
};

/** An IPv4 network: its first address and the length of its prefix. */
export interface Subnet {
  ip: string;
  prefix: number;
}

export function ipv4Bytes(ip: string): Buffer {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) throw new Error(`Not an IPv4 address: ${ip}`);
  return Buffer.from(parts);
}

function maskBytes(prefix: number): Buffer {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return Buffer.from([mask >>> 24, (mask >>> 16) & 0xff, (mask >>> 8) & 0xff, mask & 0xff]);
}

function name(commonName: string): Buffer {
  return sequence(set(sequence(oid(OID.commonName), utf8(commonName))));
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return sequence(oid(id), ...(critical ? [boolTrue()] : []), octets(value));
}

// GeneralName, implicitly tagged (RFC 5280, 4.2.1.6): dNSName [2], iPAddress [7].
const dnsName = (s: string): Buffer => tlv(0x82, Buffer.from(s, 'ascii'));
const ipAddress = (b: Buffer): Buffer => tlv(0x87, b);

/** The root of one network: its certificate and key (PEM), the name it signs with, and the subnet it vouches for. */
export interface Authority {
  name: string;
  cert: string;
  key: string;
}

export interface IssuedCertificate {
  cert: string;
  key: string;
  notAfter: Date;
  /** The SHA-256 fingerprint, as a TLS peer shows it (see fingerprint). */
  fingerprint: string;
}

export interface ServerCertificate extends IssuedCertificate {
  /** The addresses it is valid for. */
  ips: string[];
}

function pem(label: string, der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/** The DER of a PEM certificate. */
export function certificateDer(certPem: string): Buffer {
  return Buffer.from(certPem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, ''), 'base64');
}

/** The SHA-256 fingerprint as phones and Node's TLS show it: pairs of hex digits, colon-separated. */
export function fingerprint(certPem: string): string {
  return (createHash('sha256').update(certificateDer(certPem)).digest('hex').toUpperCase().match(/../g) ?? []).join(':');
}

/** A key identifier: a hash of the public key (RFC 7093, method 1). */
function keyId(spki: Buffer): Buffer {
  return createHash('sha256').update(spki).digest().subarray(0, 20);
}

function newKeyPair(): { spki: Buffer; keyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { spki: publicKey.export({ type: 'spki', format: 'der' }), keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}

function serial(): Buffer {
  const b = randomBytes(16);
  // Positive, and never starting with a zero byte, so every tool prints it the same way.
  b[0] = (b[0]! & 0x7f) | 0x10;
  return b;
}

function signCertificate(tbs: Buffer, signerKeyPem: string): string {
  const signature = sign('sha256', tbs, signerKeyPem);
  return pem('CERTIFICATE', sequence(tbs, sequence(oid(OID.ecdsaWithSha256)), bits(0, signature)));
}

function tbsCertificate(o: { issuer: string; subject: string; notBefore: Date; notAfter: Date; spki: Buffer; extensions: Buffer[] }): Buffer {
  return sequence(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial()),
    sequence(oid(OID.ecdsaWithSha256)),
    name(o.issuer),
    sequence(time(o.notBefore), time(o.notAfter)),
    name(o.subject),
    o.spki,
    explicit(3, sequence(...o.extensions)),
  );
}

/** A new root that vouches for the addresses of `subnets` only, and for no DNS name. */
export function createAuthority(commonName: string, subnets: Subnet[], now: Date = new Date()): Authority {
  if (subnets.length === 0) throw new Error('A root needs at least one subnet');
  const { spki, keyPem } = newKeyPair();
  const notAfter = new Date(now);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + AUTHORITY_YEARS);
  const permitted = [
    ...subnets.map((s) => sequence(ipAddress(Buffer.concat([ipv4Bytes(s.ip), maskBytes(s.prefix)])))),
    // With a dNSName subtree present, every DNS name must fall under it: "invalid" is reserved
    // (RFC 2606) and never names a real site. Device certificates carry such a name.
    sequence(dnsName('invalid')),
  ];
  const tbs = tbsCertificate({
    issuer: commonName,
    subject: commonName,
    notBefore: new Date(now.getTime() - SKEW_MS),
    notAfter,
    spki,
    extensions: [
      extension(OID.basicConstraints, true, sequence(boolTrue(), integer(Buffer.from([0])))),
      // keyCertSign (bit 5) and cRLSign (bit 6).
      extension(OID.keyUsage, true, bits(1, Buffer.from([0x06]))),
      extension(OID.nameConstraints, true, sequence(tlv(0xa0, Buffer.concat(permitted)))),
      extension(OID.subjectKeyIdentifier, false, octets(keyId(spki))),
    ],
  });
  return { name: commonName, cert: signCertificate(tbs, keyPem), key: keyPem };
}

function leafExtensions(authority: Authority, spki: Buffer, usage: string, altNames: Buffer[]): Buffer[] {
  const authoritySpki = createPublicKey(authority.cert).export({ type: 'spki', format: 'der' });
  const extensions = [
    extension(OID.basicConstraints, true, sequence()),
    // digitalSignature (bit 0): what an ECDSA key does in TLS.
    extension(OID.keyUsage, true, bits(7, Buffer.from([0x80]))),
    extension(OID.extKeyUsage, false, sequence(oid(usage))),
    extension(OID.subjectKeyIdentifier, false, octets(keyId(spki))),
    extension(OID.authorityKeyIdentifier, false, sequence(tlv(0x80, keyId(authoritySpki)))),
  ];
  if (altNames.length > 0) extensions.push(extension(OID.subjectAltName, false, sequence(...altNames)));
  return extensions;
}

/**
 * A certificate for this computer's addresses, signed by the root. `dnsNames` exists for the
 * tests, which check that the root's constraint makes phones refuse such names.
 */
export function issueServerCertificate(authority: Authority, ips: string[], now: Date = new Date(), days: number = SERVER_DAYS, dnsNames: string[] = []): ServerCertificate {
  const { spki, keyPem } = newKeyPair();
  const notAfter = new Date(now.getTime() + days * DAY_MS);
  const altNames = [...dnsNames.map(dnsName), ...ips.map((ip) => ipAddress(ipv4Bytes(ip)))];
  const tbs = tbsCertificate({
    issuer: authority.name,
    subject: 'ShellYard phone access',
    notBefore: new Date(now.getTime() - SKEW_MS),
    notAfter,
    spki,
    extensions: leafExtensions(authority, spki, OID.serverAuth, altNames),
  });
  const cert = signCertificate(tbs, authority.key);
  return { cert, key: keyPem, ips: [...ips], notAfter, fingerprint: fingerprint(cert) };
}

/**
 * The certificate a paired device presents to get in. `deviceId` gives it a name under
 * "invalid", inside the root's constraint, so that verifiers never take its common name (the
 * name the user gave the device) for a host name.
 */
export function issueDeviceCertificate(authority: Authority, deviceId: string, commonName: string, now: Date = new Date(), days: number = DEVICE_DAYS): IssuedCertificate {
  if (!/^[0-9a-f]{8,64}$/.test(deviceId)) throw new Error('A device id is lowercase hex');
  const { spki, keyPem } = newKeyPair();
  const notAfter = new Date(now.getTime() + days * DAY_MS);
  const tbs = tbsCertificate({
    issuer: authority.name,
    subject: commonName,
    notBefore: new Date(now.getTime() - SKEW_MS),
    notAfter,
    spki,
    extensions: leafExtensions(authority, spki, OID.clientAuth, [dnsName(`${deviceId}.device.invalid`)]),
  });
  const cert = signCertificate(tbs, authority.key);
  return { cert, key: keyPem, notAfter, fingerprint: fingerprint(cert) };
}

/** When a certificate ends. */
export function notAfterOf(certPem: string): Date {
  return new Date(new X509Certificate(certPem).validTo);
}
