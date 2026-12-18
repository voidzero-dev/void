import type { DeployArtifact } from '@void/deploy-core';
import type { CompanyIdentity } from './identity-types.ts';

export type OAuthScope = 'profile' | 'deploy:approve' | 'preview:deploy';
export type OAuthRequestData = {
  kind: 'profile' | 'deployment' | 'preview' | 'connections';
  scopes?: Array<OAuthScope>;
  redirectUri: string;
  state: string;
  challenge: string;
  loginVerifier?: string;
  grantId?: string;
  slug?: string;
  checkpoint?: string;
  artifact?: DeployArtifact;
  artifactDigest?: string;
  workerModules?: Array<string>;
  projectId?: string;
};
/** The login session a connected-app grant was approved from; the grant ends with it. */
export type OAuthSession = {
  sub: string;
  aud: 'api';
  /** Absent only on grants approved before every login had a session; those no longer validate. */
  sid?: string;
  /** The session's expiry, epoch seconds. */
  exp: number;
  // Attested by Void's Access middleware during consent, never by the client.
  companyIdentity?: CompanyIdentity;
};
