import { createCfAuth } from '@cloudflare/workers-auth/cf';
import {
  logoutCloudflare,
  persistCfKeyringPreference,
  resolveCfProfile,
} from './cloudflare-session.ts';

/*
 * Transitional: the `cf` child process (cloudflare-operation-process.ts) and its runner still
 * import these. Void's own auth runs in-process through cloudflare-session.ts; delete this file
 * once the operation runner does too.
 */

export { persistCfKeyringPreference, resolveCfProfile };

const logger = { debug() {}, info() {}, log() {}, warn() {}, error() {} };

/** Revoke and delete the project's cf profile token, keeping its directory bindings. */
export async function logoutCfProfile(root: string, _profile: string): Promise<void> {
  await logoutCloudflare(root);
}

/** Borrow only the profile just verified by cf, including its encrypted store. */
export function readCfSessionCredential(
  root: string,
  identity: Record<string, unknown>,
): string | null {
  if (identity.authenticated !== true || identity.tokenValid !== true) {
    return null;
  }
  const auth = createCfAuth({
    logger,
    userAgent: 'void',
    prompt: async () => {
      throw new Error('Cloudflare session reads cannot prompt.');
    },
    select: async () => {
      throw new Error('Cloudflare session reads cannot prompt.');
    },
    isNoDefaultValueProvidedError: () => false,
  });
  auth.setProfile(resolveCfProfile(root));
  if (identity.authSource !== `OAuth token from ${auth.getCredentialStore().path()}`) {
    return null;
  }
  const token = auth.readAuthCredentials()?.oauth_token;
  if (typeof token !== 'string' || token.length === 0) {
    return null;
  }
  persistCfKeyringPreference(root);
  return token;
}
