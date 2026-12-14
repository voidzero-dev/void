import { describe, expect, it } from 'vite-plus/test';
import {
  companyLoginsWithoutMembership,
  parsePlatformAccessProtection,
  parsePlatformAuthenticationSetup,
  parsePlatformAdmissionPolicy,
  parsePlatformLoginConfiguration,
  parsePlatformLoginDescriptor,
  parsePlatformSignupAllowlistEntry,
  isPlatformSignupAllowed,
  validatePlatformAdmissionPolicy,
} from '../../src/authentication.ts';
import { validatePlatformAdmissionPolicy as validateFromEntryPoint } from '../../src/index.ts';

const google = { id: 'google', kind: 'google', label: 'Google', clientId: 'client' };
const company = {
  id: 'company',
  kind: 'oidc',
  label: 'Company',
  clientId: 'client',
  issuer: 'https://identity.example.com/realm/',
};
const protection = {
  teamDomain: 'https://example.cloudflareaccess.com',
  applications: [{ origin: 'https://api.example.com', audience: 'expected-app' }],
};

describe('platform authentication configuration', () => {
  it('validates bootstrap authority and preserves opaque client secrets', () => {
    const input = {
      connections: [{ configuration: company, clientSecret: ' opaque-secret ' }],
      administratorConnectionId: 'company',
      bootstrapCredentialHash: 'a'.repeat(64),
      admission: { mode: 'restricted' },
      protection: null,
    };
    expect(parsePlatformAuthenticationSetup(input).connections[0]?.clientSecret).toBe(
      ' opaque-secret ',
    );
    expect(() =>
      parsePlatformAuthenticationSetup({ ...input, bootstrapCredentialHash: 'short' }),
    ).toThrow('SHA-256');
    expect(() =>
      parsePlatformAuthenticationSetup({ ...input, administratorConnectionId: 'missing' }),
    ).toThrow('included');
    expect(() =>
      parsePlatformAuthenticationSetup({
        ...input,
        connections: [...input.connections, ...input.connections],
      }),
    ).toThrow('unique');
  });
  it('keeps Access login and Access protection independent', () => {
    const login = parsePlatformLoginConfiguration({
      ...company,
      kind: 'cloudflare-access',
      issuer: 'https://example.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client',
    });
    expect(login.kind).toBe('cloudflare-access');
    expect(parsePlatformAccessProtection(null)).toBeNull();
    expect(parsePlatformAccessProtection(protection)).toEqual(protection);
  });

  it('uses the fixed Google issuer and exact Workspace domains', () => {
    expect(parsePlatformLoginConfiguration({ ...google, allowedDomains: ['Example.com'] })).toEqual(
      {
        ...google,
        issuer: 'https://accounts.google.com',
        allowedDomains: ['example.com'],
        requiredGroups: [],
      },
    );
    expect(() => parsePlatformLoginConfiguration({ ...google, issuer: company.issuer })).toThrow(
      'Google issuer',
    );
    for (const domains of [['*.example.com'], ['a@example.com'], ['example.com', 'EXAMPLE.COM']]) {
      expect(() =>
        parsePlatformLoginConfiguration({ ...google, allowedDomains: domains }),
      ).toThrow();
    }
  });

  it('preserves significant issuer paths and trailing slashes', () => {
    expect(parsePlatformLoginConfiguration(company).issuer).toBe(company.issuer);
  });

  it.each([
    'http://id.example.com',
    'https://user:secret@id.example.com',
    'https://id.example.com/?key=secret',
    'https://id.example.com/#fragment',
  ])('rejects unsafe issuer syntax %s', (issuer) => {
    expect(() => parsePlatformLoginConfiguration({ ...company, issuer })).toThrow();
  });

  it('public descriptors cannot disclose supplied credentials or endpoints', () => {
    expect(parsePlatformLoginDescriptor({ ...company, clientSecret: 'secret' })).toEqual({
      id: 'company',
      kind: 'oidc',
      label: 'Company',
    });
  });

  it('rejects provider IDs that would collide with routing or singleton providers', () => {
    for (const id of ['../company', 'company/one', 'Company', '', 'a'.repeat(65)]) {
      expect(() => parsePlatformLoginConfiguration({ ...company, id })).toThrow();
    }
    expect(() => parsePlatformLoginConfiguration({ ...google, id: 'company' })).toThrow(
      'fixed connection ID',
    );
    expect(() => parsePlatformLoginConfiguration({ ...company, id: 'github' })).toThrow('reserved');
  });

  it('rejects unsupported policy fields instead of silently pretending to enforce them', () => {
    expect(() =>
      parsePlatformLoginConfiguration({ ...company, allowedDomains: ['example.com'] }),
    ).toThrow('only supported by Google');
    expect(() =>
      parsePlatformLoginConfiguration({ ...google, requiredGroups: ['employees'] }),
    ).toThrow('Group restrictions');
    expect(() =>
      parsePlatformLoginConfiguration({ ...company, requiredGroups: ['employees', 'employees'] }),
    ).toThrow('duplicates');
  });

  it('pins the Access team and each protected origin to an audience', () => {
    for (const teamDomain of [
      'https://cloudflareaccess.com',
      'https://example.cloudflareaccess.com.evil.test',
      'https://example.cloudflareaccess.com/path',
      'https://example.cloudflareaccess.com:444',
    ]) {
      expect(() => parsePlatformAccessProtection({ ...protection, teamDomain })).toThrow();
    }
    expect(() => parsePlatformAccessProtection({ ...protection, applications: [] })).toThrow();
    expect(() =>
      parsePlatformAccessProtection({
        ...protection,
        applications: [...protection.applications, ...protection.applications],
      }),
    ).toThrow('exactly one');
  });

  it('keeps the three-argument call from the package entry point', () => {
    const policy = parsePlatformAdmissionPolicy({
      mode: 'company',
      access: false,
      connections: ['company'],
    });
    expect(() =>
      validateFromEntryPoint(policy, [parsePlatformLoginConfiguration(company)], null),
    ).toThrow('requires a required group');
  });

  it('does not allow company signup to become public by removing its gate', () => {
    const policy = parsePlatformAdmissionPolicy({ mode: 'company', access: true, connections: [] });
    expect(() => validatePlatformAdmissionPolicy(policy, [], null)).toThrow(
      'requires enabled protection',
    );
    expect(() =>
      validatePlatformAdmissionPolicy(policy, [], parsePlatformAccessProtection(protection)),
    ).not.toThrow();
    expect(() =>
      parsePlatformAdmissionPolicy({ mode: 'company', access: false, connections: [] }),
    ).toThrow();
  });

  it('requires explicit company connections and enforces their enabled state', () => {
    const policy = parsePlatformAdmissionPolicy({
      mode: 'company',
      access: false,
      connections: ['company'],
    });
    expect(() => validatePlatformAdmissionPolicy(policy, [], null)).toThrow('enabled connection');
    expect(() =>
      validatePlatformAdmissionPolicy(
        policy,
        [parsePlatformLoginConfiguration({ ...company, requiredGroups: ['employees'] })],
        null,
      ),
    ).not.toThrow();
    const social = parsePlatformAdmissionPolicy({
      mode: 'company',
      access: false,
      connections: ['google'],
    });
    expect(() =>
      validatePlatformAdmissionPolicy(social, [parsePlatformLoginConfiguration(google)], null),
    ).toThrow('company membership');
    expect(() =>
      validatePlatformAdmissionPolicy(
        social,
        [parsePlatformLoginConfiguration({ ...google, allowedDomains: ['example.com'] })],
        null,
      ),
    ).not.toThrow();
  });

  describe('company admission through generic OIDC', () => {
    const policy = parsePlatformAdmissionPolicy({
      mode: 'company',
      access: false,
      connections: ['company'],
    });
    // Any HTTPS issuer is accepted for OIDC, including a public one where anyone has an account.
    const publicIssuer = { ...company, issuer: 'https://accounts.google.com' };
    const setup = (configuration: Record<string, unknown>) => ({
      connections: [{ configuration, clientSecret: 'secret' }],
      administratorConnectionId: 'company',
      bootstrapCredentialHash: 'a'.repeat(64),
      admission: policy,
      protection: null,
    });
    const unrestricted =
      'Company admission through OIDC login company requires a required group. Without one, any account at its issuer could join.';

    it('refuses an OIDC connection without required groups, whatever its issuer', () => {
      for (const configuration of [company, publicIssuer]) {
        expect(() =>
          validatePlatformAdmissionPolicy(
            policy,
            [parsePlatformLoginConfiguration(configuration)],
            null,
          ),
        ).toThrow(new Error(unrestricted));
      }
    });

    it('reads a saved setup that an earlier release accepted', () => {
      expect(parsePlatformAuthenticationSetup(setup(company)).admission).toEqual(policy);
    });

    it('judges a trusted login without a group again only when admission changes', () => {
      const saved = parsePlatformLoginConfiguration(company);
      const grouped = parsePlatformLoginConfiguration({
        ...publicIssuer,
        id: 'replacement',
        requiredGroups: ['employees'],
      });
      const stored = { policy, connections: [saved], protection: null };
      // Renewing a setup code, replaying setup or recovering another login leaves admission as is.
      expect(() => validatePlatformAdmissionPolicy(policy, [saved], null, stored)).not.toThrow();
      expect(() =>
        validatePlatformAdmissionPolicy(policy, [saved, grouped], null, stored),
      ).not.toThrow();
      // Trusting another login changes the policy, so the saved login is judged again.
      const widened = parsePlatformAdmissionPolicy({
        mode: 'company',
        access: false,
        connections: ['company', 'replacement'],
      });
      expect(() =>
        validatePlatformAdmissionPolicy(widened, [saved, grouped], null, stored),
      ).toThrow(new Error(unrestricted));
      // So is a trusted login that drops the group it relied on.
      expect(() =>
        validatePlatformAdmissionPolicy(policy, [saved], null, {
          ...stored,
          connections: [parsePlatformLoginConfiguration({ ...company, requiredGroups: ['staff'] })],
        }),
      ).toThrow(new Error(unrestricted));
      expect(() => validatePlatformAdmissionPolicy(policy, [grouped], null, stored)).toThrow(
        'Company admission requires enabled connection company.',
      );
    });

    it('accepts an OIDC connection with required groups', () => {
      const restricted = { ...publicIssuer, requiredGroups: ['employees'] };
      expect(() =>
        validatePlatformAdmissionPolicy(
          policy,
          [parsePlatformLoginConfiguration(restricted)],
          null,
        ),
      ).not.toThrow();
      expect(parsePlatformAuthenticationSetup(setup(restricted)).admission).toEqual(policy);
    });

    it('still refuses OIDC email-domain restrictions, which nothing would enforce', () => {
      expect(() =>
        parsePlatformLoginConfiguration({ ...publicIssuer, allowedDomains: ['example.com'] }),
      ).toThrow('Workspace domain restrictions are only supported by Google login.');
      expect(() =>
        parsePlatformLoginConfiguration({
          ...publicIssuer,
          allowedDomains: ['example.com'],
          requiredGroups: ['employees'],
        }),
      ).toThrow('Workspace domain restrictions are only supported by Google login.');
    });

    it('names trusted logins that cannot admit anyone unless Access company signup covers them', () => {
      const login = parsePlatformLoginConfiguration(publicIssuer);
      const gated = parsePlatformLoginConfiguration({ ...publicIssuer, requiredGroups: ['staff'] });
      expect(companyLoginsWithoutMembership(policy, [login, gated], null)).toEqual([login]);
      expect(companyLoginsWithoutMembership({ mode: 'restricted' }, [login], null)).toEqual([]);
      // With protection, every sign-in carries an Access identity that Access company signup admits.
      const covered = parsePlatformAdmissionPolicy({
        mode: 'company',
        access: true,
        connections: ['company'],
      });
      const enabled = parsePlatformAccessProtection(protection);
      expect(companyLoginsWithoutMembership(covered, [login], enabled)).toEqual([]);
      expect(() => validatePlatformAdmissionPolicy(covered, [login], enabled)).not.toThrow();
    });

    it('leaves OIDC usable for invited signup and Access logins trusted without groups', () => {
      expect(() =>
        validatePlatformAdmissionPolicy(
          { mode: 'restricted' },
          [parsePlatformLoginConfiguration(publicIssuer)],
          null,
        ),
      ).not.toThrow();
      const access = parsePlatformLoginConfiguration({
        ...company,
        kind: 'cloudflare-access',
        issuer: 'https://example.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client',
      });
      expect(() => validatePlatformAdmissionPolicy(policy, [access], null)).not.toThrow();
    });
  });

  describe('Access login issuer', () => {
    const access = { ...company, kind: 'cloudflare-access', clientId: 'client' };
    const refusal =
      'Cloudflare Access login requires its application issuer URL and matching client ID. Use generic OIDC for another issuer.';

    it.each([
      'https://example.cloudflareaccess.com/cdn-cgi/access/sso/oidc/%',
      'https://example.cloudflareaccess.com/cdn-cgi/access/sso/oidc/%E0%A4%A',
      'https://example.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client%ZZ',
    ])('reports malformed percent-encoding in %s as a validation error', (issuer) => {
      expect(() => parsePlatformLoginConfiguration({ ...access, issuer })).toThrow(
        new Error(refusal),
      );
    });

    it.each([
      'https://example.cloudflareaccess.com.evil.example/cdn-cgi/access/sso/oidc/client',
      'https://example.cloudflareaccess.com:8443/cdn-cgi/access/sso/oidc/client',
      'https://example.cloudflareaccess.com/cdn-cgi/access/sso/oidc/other',
      'https://example.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client/extra',
      'https://example.cloudflareaccess.com/elsewhere/cdn-cgi/access/sso/oidc/client',
    ])('refuses a mismatched Access issuer %s', (issuer) => {
      expect(() => parsePlatformLoginConfiguration({ ...access, issuer })).toThrow(
        new Error(refusal),
      );
    });

    it('accepts an encoded client ID that decodes to the configured one', () => {
      expect(
        parsePlatformLoginConfiguration({
          ...access,
          issuer: 'https://example.cloudflareaccess.com/cdn-cgi/access/sso/oidc/%63lient/',
        }).issuer,
      ).toBe('https://example.cloudflareaccess.com/cdn-cgi/access/sso/oidc/%63lient/');
    });
  });

  it('matches stable signup identities exactly without treating them as email grants', () => {
    const entry = parsePlatformSignupAllowlistEntry({
      type: 'identity',
      connectionId: 'company',
      subject: 'Employee-42',
      note: 'No verified email',
    });
    const identity = {
      connectionId: 'company',
      subject: 'Employee-42',
      provider: 'oidc',
      login: 'employee@example.com',
      email: 'employee@example.com',
    };
    expect(isPlatformSignupAllowed(identity, [entry])).toBe(true);
    expect(isPlatformSignupAllowed({ ...identity, connectionId: 'another' }, [entry])).toBe(false);
    expect(isPlatformSignupAllowed({ ...identity, subject: 'employee-42' }, [entry])).toBe(false);
    expect(isPlatformSignupAllowed({ ...identity, subject: 'Employee-43' }, [entry])).toBe(false);
    expect(
      isPlatformSignupAllowed({ ...identity, subject: 'another', email: 'Employee-42' }, [entry]),
    ).toBe(false);
  });

  it('validates the public identity allowlist contract without folding subjects', () => {
    expect(
      parsePlatformSignupAllowlistEntry({
        type: 'identity',
        connectionId: 'company',
        subject: 'Case-Sensitive Subject',
      }),
    ).toEqual({
      type: 'identity',
      connectionId: 'company',
      subject: 'Case-Sensitive Subject',
    });
    expect(() =>
      parsePlatformSignupAllowlistEntry({
        type: 'identity',
        connectionId: 'missing/path',
        subject: 'employee',
      }),
    ).toThrow('connection IDs');
  });
});
