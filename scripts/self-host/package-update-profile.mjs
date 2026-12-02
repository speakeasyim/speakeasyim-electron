import fs from 'node:fs';
import path from 'node:path';
import { artifactName, officialFeed, trustedUrl, validateTrust } from '../../shared/selfHostUpdateContract.mjs';

export function packageUpdateProfile(packageKind, packageVersion, env = process.env) {
  artifactName(packageKind, packageVersion);
  const trustDocument = env.SPEAKEASY_UPDATE_TRUST_FILE ? JSON.parse(fs.readFileSync(env.SPEAKEASY_UPDATE_TRUST_FILE, 'utf8')) : null;
  const updateFeedUrl = env.SPEAKEASY_SERVER_UPDATE_FEED_URL ?? (trustDocument ? officialFeed : null);
  if (updateFeedUrl || trustDocument) trustedUrl(updateFeedUrl, validateTrust(trustDocument));
  return { packageKind, packageVersion, updateFeedUrl, trustDocument };
}

export function writePackageUpdateProfile(appRoot, profile) {
  fs.writeFileSync(path.join(appRoot, 'package-manifest.json'), JSON.stringify(profile) + '\n', { mode: 0o644 });
}
