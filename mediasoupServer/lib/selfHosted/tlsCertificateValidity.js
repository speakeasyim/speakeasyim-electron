import fs from 'node:fs';
import { X509Certificate, createPrivateKey } from 'node:crypto';

export const TLS_RENEWAL_WINDOW_DAYS = 30;
export const TLS_RENEWAL_WINDOW_MS = TLS_RENEWAL_WINDOW_DAYS * 24 * 60 * 60 * 1000;

export function readTlsCertificateNotAfter(certPath) {
  const certificate = new X509Certificate(fs.readFileSync(certPath));
  const notAfterMs = Date.parse(certificate.validTo);
  if (!Number.isFinite(notAfterMs)) {
    throw new Error(`TLS certificate has an unreadable validity window: ${certPath}`);
  }
  return notAfterMs;
}

export function assertTlsCertificateOutsideRenewalWindow(certPath, nowMs = Date.now()) {
  const notAfterMs = readTlsCertificateNotAfter(certPath);
  if (notAfterMs - nowMs <= TLS_RENEWAL_WINDOW_MS) {
    throw new Error(`TLS certificate remains inside the renewal window: ${certPath}`);
  }
  return notAfterMs;
}

export const TLS_PAIR_REFUSAL = Object.freeze({ UNREADABLE: 'unreadable', KEY_MISMATCH: 'key-mismatch', HOSTNAME_NOT_COVERED: 'hostname-not-covered', NOT_YET_VALID: 'not-yet-valid', EXPIRED: 'expired' });

export class TlsPairRefusedError extends Error {
  constructor(status) {
    super(status.detail);
    this.code = 'TLS_PAIR_REFUSED';
    this.refusal = status.refusal;
    this.detail = status.detail;
  }
}

export function readTlsPairStatus(certPem, keyPem, hostname, nowMs = Date.now()) {
  if (typeof hostname !== 'string' || !hostname.trim()) throw new TypeError('TLS hostname is required');
  let certificate;
  let key;
  try {
    certificate = new X509Certificate(certPem);
    key = createPrivateKey(keyPem);
  } catch (error) {
    return { ok: false, refusal: TLS_PAIR_REFUSAL.UNREADABLE, detail: error.message };
  }
  const refuse = (refusal, detail) => ({ ok: false, refusal, detail });
  if (!certificate.checkPrivateKey(key)) return refuse(TLS_PAIR_REFUSAL.KEY_MISMATCH, 'The TLS certificate and private key do not match.');
  if (certificate.checkHost(hostname, { subject: 'never', wildcards: true, partialWildcards: false, multiLabelWildcards: false }) === undefined) return refuse(TLS_PAIR_REFUSAL.HOSTNAME_NOT_COVERED, `The TLS certificate does not cover ${hostname}.`);
  if (Date.parse(certificate.validFrom) > nowMs) return refuse(TLS_PAIR_REFUSAL.NOT_YET_VALID, 'The TLS certificate is not valid yet.');
  const notAfterMs = Date.parse(certificate.validTo);
  if (notAfterMs <= nowMs) return refuse(TLS_PAIR_REFUSAL.EXPIRED, 'The TLS certificate has expired.');
  return { ok: true, notAfterMs, fingerprint256: certificate.fingerprint256 };
}

export function readTlsPairFiles(certPath, keyPath, hostname, nowMs = Date.now()) {
  if (typeof hostname !== 'string' || !hostname.trim()) throw new TypeError('TLS hostname is required');
  let certPem;
  let keyPem;
  try {
    certPem = fs.readFileSync(certPath);
    keyPem = fs.readFileSync(keyPath);
  } catch (error) {
    return { ok: false, refusal: TLS_PAIR_REFUSAL.UNREADABLE, detail: error.message };
  }
  return readTlsPairStatus(certPem, keyPem, hostname, nowMs);
}

export function resolveTlsReadPaths(tlsState, env, runtimePaths) {
  return {
    certificatePath: tlsState.certificatePath ?? (env.HTTPS_CERT_FULLCHAIN || runtimePaths.tlsCertPath),
    privateKeyPath: tlsState.privateKeyPath ?? (env.HTTPS_CERT_PRIVKEY || runtimePaths.tlsKeyPath)
  };
}
