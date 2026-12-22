import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';

// One build serves three inbox projects, which differ only in `APP_CALL_USERS`.
export default defineAuth(({ defaults, env }) => ({
  ...defaults,
  plugins: [
    cloudflareAccess({
      teamDomain: 'https://app-calls.cloudflareaccess.com',
      audience: 'app-calls-aud',
      appCallUsers:
        env.APP_CALL_USERS === 'existing' || env.APP_CALL_USERS === 'create'
          ? env.APP_CALL_USERS
          : undefined,
    }),
  ],
}));
