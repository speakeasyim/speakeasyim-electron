import nodemailer from 'nodemailer';

function optionalTimeouts(timeouts = {}) {
  const supported = ['connectionTimeout', 'greetingTimeout', 'socketTimeout'];
  const values = {};
  for (const key of supported) {
    if (timeouts[key] === undefined) continue;
    if (!Number.isSafeInteger(timeouts[key]) || timeouts[key] < 1) throw new Error(`Invalid SMTP ${key}`);
    values[key] = timeouts[key];
  }
  return values;
}

export function createSmtpTransport({ host, port, user, password, rejectUnauthorized = true, timeouts = {} }) {
  if (typeof host !== 'string' || !host.trim() || /[\r\n\0]/u.test(host)) throw new Error('SMTP host is invalid');
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('SMTP port is invalid');
  if (typeof user !== 'string' || !user || typeof password !== 'string' || !password) throw new Error('SMTP credentials are required');
  if (typeof rejectUnauthorized !== 'boolean') throw new Error('SMTP rejectUnauthorized must be boolean');
  const implicitTls = port === 465;
  return nodemailer.createTransport({
    host,
    port,
    secure: implicitTls,
    requireTLS: !implicitTls,
    auth: { user, pass: password },
    tls: { rejectUnauthorized },
    ...optionalTimeouts(timeouts)
  });
}
