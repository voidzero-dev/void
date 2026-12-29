import type {
  PlatformAccessProtection,
  PlatformAdmissionPolicy,
  PlatformLoginConfiguration,
  PlatformLoginKind,
} from '@void/platform';
import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { PlatformOidcIdentity, CompanyIdentity } from './auth/identity-types.ts';
import type { OAuthScope, OAuthRequestData, OAuthSession } from './auth/oauth-types.ts';
import type { PlatformWorkerName, PlatformEnv } from './operator/platform-workers.ts';
import type {
  ProjectAuditAction,
  ProjectAuditActor,
  ProjectAuditDetails,
} from './project-audit.ts';
import type { PlanId } from './tiers.ts';
import type {
  InvitationEmailDeliveryStatus,
  InvitationStatus,
  ProjectAccessEventAction,
  ProjectInvitationStatus,
  ProjectMemberRole,
} from './types.ts';

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------
export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull().default('github'),
    provider_id: text('provider_id').notNull().default(''),
    login: text('login').notNull().default(''),
    email: text('email'),
    plan: text('plan').notNull().default('free').$type<PlanId>(),
    role: text('role').notNull().default('user').$type<'user' | 'admin'>(),
    admin_session_generation: text('admin_session_generation'),
    billing_cycle_start: timestamp('billing_cycle_start', { mode: 'string' })
      .notNull()
      .defaultNow(),
    suspended_reason: text('suspended_reason'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_users_provider_id').on(table.provider, table.provider_id),
    index('idx_users_email').on(table.email),
  ],
);

// ---------------------------------------------------------------------------
// oauth_accounts
// ---------------------------------------------------------------------------
export const oauthAccounts = pgTable(
  'oauth_accounts',
  {
    id: text('id').primaryKey(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    provider_id: text('provider_id').notNull(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_oauth_accounts_provider_id').on(table.provider, table.provider_id),
    index('idx_oauth_accounts_user_id').on(table.user_id),
  ],
);

export const oauthClients = pgTable('oauth_clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  operator: text('operator').notNull(),
  redirect_uris: jsonb('redirect_uris').notNull().$type<Array<string>>(),
  scopes: jsonb('scopes').notNull().$type<Array<OAuthScope>>(),
  secret_hash: text('secret_hash').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const oauthGrants = pgTable(
  'oauth_grants',
  {
    id: text('id').primaryKey(),
    client_id: text('client_id')
      .notNull()
      .references(() => oauthClients.id),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    session: jsonb('session').notNull().$type<OAuthSession>(),
    scopes: jsonb('scopes').notNull().default(['profile']).$type<Array<OAuthScope>>(),
    token_hash: text('token_hash').notNull(),
    expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
    revoked_at: timestamp('revoked_at', { mode: 'string', withTimezone: true }),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('oauth_grants_token').on(table.token_hash),
    index('oauth_grants_user').on(table.user_id),
    index('oauth_grants_expiry').on(table.expires_at),
  ],
);

export const oauthRefreshTokens = pgTable(
  'oauth_refresh_tokens',
  {
    id: text('id').primaryKey(),
    grant_id: text('grant_id')
      .notNull()
      .references(() => oauthGrants.id, { onDelete: 'cascade' }),
    token_hash: text('token_hash').notNull(),
    // Set once from the token that started this rotation family and copied
    // forward unchanged on every rotation: an absolute cap that rotation
    // cannot extend.
    expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
    // Null while this generation is the live refresh token for the grant.
    // Set when rotated out; a later redemption of a used token is reuse and
    // revokes the whole grant.
    used_at: timestamp('used_at', { mode: 'string', withTimezone: true }),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('oauth_refresh_tokens_token').on(table.token_hash),
    index('oauth_refresh_tokens_grant').on(table.grant_id),
    index('oauth_refresh_tokens_expiry').on(table.expires_at),
  ],
);

export const oauthRequests = pgTable(
  'oauth_requests',
  {
    id: text('id').primaryKey(),
    client_id: text('client_id').references(() => oauthClients.id),
    user_id: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    browser_hash: text('browser_hash').notNull(),
    data: jsonb('data').notNull().$type<OAuthRequestData>(),
    code_hash: text('code_hash'),
    code_expires_at: timestamp('code_expires_at', { mode: 'string', withTimezone: true }),
    approved_at: timestamp('approved_at', { mode: 'string', withTimezone: true }),
    consumed_at: timestamp('consumed_at', { mode: 'string', withTimezone: true }),
    expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('oauth_requests_code').on(table.code_hash),
    index('oauth_requests_expiry').on(table.expires_at),
  ],
);

// Platform authentication is database-authoritative after its one-time import.
// Lock the singleton before changing connections, admission, or administrator reachability.
export const platformAuthSettings = pgTable(
  'platform_auth_settings',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    revision: integer('revision').notNull().default(1),
    admission: jsonb('admission').notNull().$type<PlatformAdmissionPolicy>(),
    protection: jsonb('protection').$type<PlatformAccessProtection>(),
    // Every new settings row starts at 7 days, whichever path creates it.
    session_seconds: integer('session_seconds').notNull().default(604_800),
    sessions_required: boolean('sessions_required').notNull().default(false),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check('platform_auth_settings_singleton', sql`${table.singleton} = true`),
    check('platform_auth_settings_revision', sql`${table.revision} > 0`),
    check(
      'platform_auth_settings_session_seconds',
      sql`${table.session_seconds} BETWEEN 300 AND 2592000`,
    ),
  ],
);

export const platformLoginConnections = pgTable(
  'platform_login_connections',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull().$type<PlatformLoginKind>(),
    enabled: boolean('enabled').notNull().default(false),
    active_revision: integer('active_revision'),
    revision: integer('revision').notNull().default(1),
    generation: integer('generation').notNull().default(1),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'platform_login_connections_kind',
      sql`${table.kind} IN ('github', 'google', 'oidc', 'cloudflare-access')`,
    ),
    check(
      'platform_login_connections_revision',
      sql`${table.revision} > 0 AND ${table.generation} > 0`,
    ),
    check(
      'platform_login_connections_active_revision',
      sql`${table.active_revision} IS NULL OR ${table.active_revision} BETWEEN 1 AND ${table.revision}`,
    ),
    check(
      'platform_login_connections_enabled',
      sql`NOT ${table.enabled} OR ${table.active_revision} IS NOT NULL`,
    ),
  ],
);

/** Immutable revisions keep a credential edit separate from the working login method. */
export const platformLoginRevisions = pgTable(
  'platform_login_revisions',
  {
    connection_id: text('connection_id')
      .notNull()
      .references(() => platformLoginConnections.id),
    revision: integer('revision').notNull(),
    configuration: jsonb('configuration').notNull().$type<PlatformLoginConfiguration>(),
    secret: jsonb('secret')
      .notNull()
      .$type<{ ciphertext: string; iv: string; keyVersion: string }>(),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.connection_id, table.revision] })],
);

export const platformLoginIdentities = pgTable(
  'platform_login_identities',
  {
    id: text('id').primaryKey(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    connection_id: text('connection_id')
      .notNull()
      .references(() => platformLoginConnections.id),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    /** The provider username last seen at this login, so GitHub grants match every linked GitHub login. */
    login: text('login'),
    last_authenticated_at: timestamp('last_authenticated_at', {
      mode: 'string',
      withTimezone: true,
    })
      .notNull()
      .defaultNow(),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('platform_login_identity_subject').on(
      table.connection_id,
      table.issuer,
      table.subject,
    ),
    uniqueIndex('platform_login_identity_user').on(table.connection_id, table.user_id),
  ],
);

export type PlatformSessionAudience = 'api' | 'admin' | 'operator' | 'link';

// One row per login session. Its bearer is `void_s_` and 32 random bytes; only the SHA-256 hash is
// stored, set once when the bearer is issued. A null hash is a session whose bearer was never issued
// (an unredeemed auth code) or one from before opaque sessions, whose signed bearer is accepted until
// it expires. Operator and account-link sessions are children: revoking or expiring the parent ends them.
export const platformHumanSessions = pgTable(
  'platform_human_sessions',
  {
    id: text('id').primaryKey(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    connection_id: text('connection_id')
      .notNull()
      .references(() => platformLoginConnections.id),
    generation: integer('generation').notNull(),
    audience: text('audience').notNull().$type<PlatformSessionAudience>(),
    token_hash: text('token_hash'),
    parent_id: text('parent_id').references((): AnyPgColumn => platformHumanSessions.id, {
      onDelete: 'cascade',
    }),
    // The account's administrator role grant when the session started; a role change rotates it.
    admin_session_generation: text('admin_session_generation'),
    // When a company gate is required, both identities must belong to the same person.
    access_issuer: text('access_issuer'),
    access_subject: text('access_subject'),
    expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
    revoked_at: timestamp('revoked_at', { mode: 'string', withTimezone: true }),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('platform_human_sessions_connection').on(table.connection_id),
    index('platform_human_sessions_user').on(table.user_id),
    index('platform_human_sessions_expiry').on(table.expires_at),
    index('platform_human_sessions_parent').on(table.parent_id),
    uniqueIndex('platform_human_sessions_token').on(table.token_hash),
    check(
      'platform_human_sessions_audience',
      sql`${table.audience} IN ('api', 'admin', 'operator', 'link')`,
    ),
    check(
      'platform_human_sessions_parent',
      sql`(${table.parent_id} IS NOT NULL) = (${table.audience} IN ('operator', 'link'))`,
    ),
    check(
      'platform_human_sessions_access_identity',
      sql`(${table.access_issuer} IS NULL) = (${table.access_subject} IS NULL)`,
    ),
  ],
);

export const platformCompanyIdentities = pgTable(
  'platform_company_identities',
  {
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.issuer, table.subject] }),
    uniqueIndex('platform_company_identity_user').on(table.issuer, table.user_id),
  ],
);

export const platformLoginTests = pgTable(
  'platform_login_tests',
  {
    id: text('id').primaryKey(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    connection_id: text('connection_id')
      .notNull()
      .references(() => platformLoginConnections.id),
    revision: integer('revision').notNull(),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    login: text('login').notNull().default(''),
    expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
  },
  (table) => [index('platform_login_tests_expiry').on(table.expires_at)],
);

export const platformAuthAttempts = pgTable(
  'platform_auth_attempts',
  {
    id: text('id').primaryKey(),
    connection_id: text('connection_id')
      .notNull()
      .references(() => platformLoginConnections.id),
    revision: integer('revision').notNull(),
    generation: integer('generation').notNull(),
    purpose: text('purpose').notNull().$type<'login' | 'admin' | 'test' | 'link' | 'bootstrap'>(),
    browser_hash: text('browser_hash').notNull(),
    // Contains the upstream PKCE verifier and callback context; consumed atomically.
    context: jsonb('context').notNull().$type<Record<string, unknown>>(),
    expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
  },
  (table) => [index('platform_auth_attempts_expiry').on(table.expires_at)],
);

export const platformAuthBootstrap = pgTable(
  'platform_auth_bootstrap',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    installation_id: text('installation_id').notNull(),
    credential_hash: text('credential_hash').notNull(),
    request_hash: text('request_hash').notNull().default(''),
    claim_hash: text('claim_hash'),
    pending_identity: jsonb('pending_identity').$type<{
      revision: number;
      generation: number;
      identity: PlatformOidcIdentity;
      companyIdentity?: CompanyIdentity;
      expiresAt: string;
    }>(),
    connection_id: text('connection_id')
      .notNull()
      .references(() => platformLoginConnections.id),
    expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
    consumed_at: timestamp('consumed_at', { mode: 'string', withTimezone: true }),
  },
  (table) => [check('platform_auth_bootstrap_singleton', sql`${table.singleton} = true`)],
);

// ---------------------------------------------------------------------------
// projects
// ---------------------------------------------------------------------------
export const projects = pgTable(
  'projects',
  {
    id: text('id').primaryKey(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id),
    slug: text('slug').notNull(),
    preview_client_id: text('preview_client_id').references(() => oauthClients.id),
    preview_workspace_id: text('preview_workspace_id'),
    preview_expires_at: timestamp('preview_expires_at', { mode: 'string', withTimezone: true }),
    type: text('mode').notNull().default('void').$type<'void' | 'spa' | 'static' | 'framework'>(),
    active_deployment_id: text('active_deployment_id'),
    // The deployment whose Sandbox controller Worker serves every deployment of
    // this project. Set once, by the first Sandbox deploy, until project deletion.
    sandbox_controller_deployment_id: text('sandbox_controller_deployment_id'),
    // Unused. Earlier platform releases read it, and rollback can return to one.
    websocket_version: integer('websocket_version').notNull().default(0),
    // Highest proxy token generation issued for this project. 0 = legacy token.
    proxy_token_gen: integer('proxy_token_gen').notNull().default(0),
    status: text('status').notNull().default('active').$type<'active' | 'deleting'>(),
    // A second mailbox name on the shared mail domain, set once by the owner. It
    // shares one namespace with slugs; a database trigger keeps them apart.
    email_alias: text('email_alias'),
    // Visit analytics switch. Dispatch reads the ROUTING KV marker
    // `project-analytics-off:<id>`, which mirrors this column when it is false.
    analytics_enabled: boolean('analytics_enabled').notNull().default(true),
    // When the assets its protected deployments list in `asset_hashes` were
    // registered as segments (design doc 0107). Asset GC skips the project
    // until then, since it would not know those objects are in use.
    asset_locations_backfilled_at: timestamp('asset_locations_backfilled_at', { mode: 'string' }),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.user_id, table.slug),
    uniqueIndex('idx_projects_slug').on(table.slug),
    uniqueIndex('idx_projects_email_alias')
      .on(table.email_alias)
      .where(sql`${table.email_alias} IS NOT NULL`),
    index('idx_projects_user_id').on(table.user_id),
    uniqueIndex('projects_preview_workspace').on(
      table.preview_client_id,
      table.user_id,
      table.preview_workspace_id,
    ),
    check(
      'projects_preview_identity',
      sql`(${table.preview_client_id} IS NULL AND ${table.preview_workspace_id} IS NULL AND ${table.preview_expires_at} IS NULL) OR (${table.preview_client_id} IS NOT NULL AND ${table.preview_workspace_id} IS NOT NULL AND ${table.preview_expires_at} IS NOT NULL AND ${table.slug} LIKE 'preview-%')`,
    ),
  ],
);

// A deleted project's slug and email alias, held for its former owner until
// `held_until` so the next person to claim the name does not inherit its traffic,
// OAuth callbacks or mail. No foreign keys: the hold outlives the project, and
// deleting the former owner's account does not release it early.
export const heldProjectNames = pgTable('held_project_names', {
  name: text('name').primaryKey(),
  former_owner_id: text('former_owner_id').notNull(),
  held_until: timestamp('held_until', { mode: 'string', withTimezone: true }).notNull(),
});

export const projectAiLogging = pgTable(
  'project_ai_logging',
  {
    project_id: text('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    mode: text('mode').notNull().$type<'off' | 'metadata' | 'full'>(),
  },
  (table) => [check('project_ai_logging_mode', sql`${table.mode} IN ('off', 'metadata', 'full')`)],
);

// Opaque, grant-bound preview credentials: a single-use `launch` ticket in the preview URL, then a
// `view` cookie for the visit. Both end with the connected-app grant.
export const previewTickets = pgTable('preview_tickets', {
  token_hash: text('token_hash').primaryKey(),
  kind: text('kind').notNull().default('launch').$type<'launch' | 'view'>(),
  project_id: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  grant_id: text('grant_id')
    .notNull()
    .references(() => oauthGrants.id, { onDelete: 'cascade' }),
  expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
});

// Superseded by `project_credentials`. Kept so the previous runtime keeps working while an upgrade
// rolls out, and read only for revocations it records in that window; dropped in the next release.
export const projectDeployCredentials = pgTable(
  'project_deploy_credentials',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    issued_by: text('issued_by')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
    revoked_at: timestamp('revoked_at', { mode: 'string', withTimezone: true }),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('project_deploy_credentials_project').on(table.project_id, table.created_at),
    index('project_deploy_credentials_expiry').on(table.expires_at),
    check('project_deploy_credentials_name', sql`length(${table.name}) BETWEEN 1 AND 80`),
  ],
);

export type ProjectCredentialKind = 'ci' | 'secrets' | 'build' | 'prerender' | 'approval';
/** What a credential may reach. Route allowlists in `middleware/auth.ts` are keyed by scope. */
export type ProjectCredentialScope = 'deploy' | 'secrets' | 'bindings' | 'publish';

// Every machine credential for one project. The bearer is `void_p_` and 32 random bytes; only the
// SHA-256 hash is stored. Each kind has one binding, and the credential ends with it:
// ci and secrets credentials stand alone, build credentials end with their build, prerender
// credentials with the session or credential that minted them, and approval credentials with their
// publish approval. A token that sets secrets has its own kind, because platforms before it renew
// every ci credential as a deploy token.
// A null hash is a CI credential issued before opaque tokens, whose signed bearer is accepted until it
// expires (at most 90 days).
export const projectCredentials = pgTable(
  'project_credentials',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull().$type<ProjectCredentialKind>(),
    scopes: text('scopes').array().notNull().$type<Array<ProjectCredentialScope>>(),
    issued_by: text('issued_by')
      .notNull()
      .references(() => users.id),
    name: text('name'),
    token_hash: text('token_hash'),
    parent_credential_id: text('parent_credential_id').references(
      (): AnyPgColumn => projectCredentials.id,
      { onDelete: 'cascade' },
    ),
    build_id: text('build_id').references(() => builds.id, { onDelete: 'cascade' }),
    session_id: text('session_id').references(() => platformHumanSessions.id, {
      onDelete: 'cascade',
    }),
    approval_id: text('approval_id').references(() => oauthRequests.id, { onDelete: 'cascade' }),
    expires_at: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
    revoked_at: timestamp('revoked_at', { mode: 'string', withTimezone: true }),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('project_credentials_project').on(table.project_id, table.created_at),
    index('project_credentials_expiry').on(table.expires_at),
    index('project_credentials_parent').on(table.parent_credential_id),
    uniqueIndex('project_credentials_token').on(table.token_hash),
    check(
      'project_credentials_kind',
      sql`${table.kind} IN ('ci', 'secrets', 'build', 'prerender', 'approval')`,
    ),
    check(
      'project_credentials_scopes',
      sql`cardinality(${table.scopes}) > 0 AND ${table.scopes} <@ ARRAY['deploy', 'secrets', 'bindings', 'publish']::text[]`,
    ),
    check(
      'project_credentials_name',
      sql`(${table.kind} IN ('ci', 'secrets')) = (${table.name} IS NOT NULL) AND (${table.name} IS NULL OR length(${table.name}) BETWEEN 1 AND 80)`,
    ),
    check(
      'project_credentials_binding',
      sql`CASE ${table.kind}
        WHEN 'ci' THEN num_nonnulls(${table.parent_credential_id}, ${table.build_id}, ${table.session_id}, ${table.approval_id}) = 0
        WHEN 'secrets' THEN num_nonnulls(${table.parent_credential_id}, ${table.build_id}, ${table.session_id}, ${table.approval_id}) = 0
        WHEN 'build' THEN ${table.build_id} IS NOT NULL AND num_nonnulls(${table.parent_credential_id}, ${table.session_id}, ${table.approval_id}) = 0
        WHEN 'prerender' THEN num_nonnulls(${table.parent_credential_id}, ${table.session_id}) = 1 AND num_nonnulls(${table.build_id}, ${table.approval_id}) = 0
        ELSE ${table.approval_id} IS NOT NULL AND num_nonnulls(${table.parent_credential_id}, ${table.build_id}, ${table.session_id}) = 0
      END`,
    ),
    check(
      'project_credentials_token',
      sql`${table.token_hash} IS NOT NULL OR ${table.kind} = 'ci'`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Project access. Ownership remains authoritative on projects.user_id; owners
// are deliberately not duplicated in project_members.
// ---------------------------------------------------------------------------
export const projectMembers = pgTable(
  'project_members',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().$type<ProjectMemberRole>(),
    // Durable audit identity. This may name an account deleted later.
    added_by_user_id: text('added_by_user_id'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.user_id] }),
    index('idx_project_members_user_project').on(table.user_id, table.project_id),
    check('project_members_role_check', sql`${table.role} IN ('reader', 'collaborator', 'admin')`),
  ],
);

export const projectInvitations = pgTable(
  'project_invitations',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    target_user_id: text('target_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    target_email_snapshot: text('target_email_snapshot').notNull(),
    role: text('role').notNull().$type<ProjectMemberRole>(),
    status: text('status').notNull().default('pending').$type<ProjectInvitationStatus>(),
    // Actor ids are durable audit data and intentionally have no user FK.
    invited_by_user_id: text('invited_by_user_id').notNull(),
    accepted_by_user_id: text('accepted_by_user_id'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { mode: 'string' }).notNull(),
    accepted_at: timestamp('accepted_at', { mode: 'string' }),
    revoked_at: timestamp('revoked_at', { mode: 'string' }),
    revoked_by_user_id: text('revoked_by_user_id'),
  },
  (table) => [
    index('idx_project_invitations_project_status').on(table.project_id, table.status),
    index('idx_project_invitations_target_status').on(table.target_user_id, table.status),
    uniqueIndex('idx_project_invitations_pending_target')
      .on(table.project_id, table.target_user_id)
      .where(sql`${table.status} = 'pending'`),
    check(
      'project_invitations_role_check',
      sql`${table.role} IN ('reader', 'collaborator', 'admin')`,
    ),
    check(
      'project_invitations_status_check',
      sql`${table.status} IN ('pending', 'accepted', 'declined', 'revoked', 'expired')`,
    ),
  ],
);

export const projectOwnershipPeriods = pgTable(
  'project_ownership_periods',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    // Billing and operator actor identities must survive account deletion.
    owner_user_id: text('owner_user_id').notNull(),
    starts_at: timestamp('starts_at', { mode: 'string' }).notNull(),
    ends_at: timestamp('ends_at', { mode: 'string' }),
    changed_by_user_id: text('changed_by_user_id'),
  },
  (table) => [
    index('idx_project_ownership_periods_owner_time').on(
      table.owner_user_id,
      table.starts_at,
      table.ends_at,
    ),
    index('idx_project_ownership_periods_project_time').on(table.project_id, table.starts_at),
    uniqueIndex('idx_project_ownership_periods_open')
      .on(table.project_id)
      .where(sql`${table.ends_at} IS NULL`),
    check(
      'project_ownership_periods_time_check',
      sql`${table.ends_at} IS NULL OR ${table.ends_at} >= ${table.starts_at}`,
    ),
  ],
);

export const projectAccessEvents = pgTable(
  'project_access_events',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    actor_user_id: text('actor_user_id').notNull(),
    subject_user_id: text('subject_user_id'),
    invitation_email_snapshot: text('invitation_email_snapshot'),
    previous_role: text('previous_role').$type<ProjectMemberRole>(),
    new_role: text('new_role').$type<ProjectMemberRole>(),
    action: text('action').notNull().$type<ProjectAccessEventAction>(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_project_access_events_project_created').on(table.project_id, table.created_at),
    index('idx_project_access_events_subject_created').on(table.subject_user_id, table.created_at),
    check(
      'project_access_events_previous_role_check',
      sql`${table.previous_role} IS NULL OR ${table.previous_role} IN ('reader', 'collaborator', 'admin')`,
    ),
    check(
      'project_access_events_new_role_check',
      sql`${table.new_role} IS NULL OR ${table.new_role} IN ('reader', 'collaborator', 'admin')`,
    ),
    check(
      'project_access_events_action_check',
      sql`${table.action} IN ('invited', 'invitation_resent', 'member_added', 'accepted', 'declined', 'invitation_revoked', 'role_changed', 'member_removed', 'left')`,
    ),
  ],
);

/**
 * A project's history: who changed its team, secrets, protection or existence.
 * `project_id` has no foreign key and `project_slug` is a snapshot, so the
 * history outlives the project. Secret events name the secret, never its value.
 */
export const projectAuditEvents = pgTable(
  'project_audit_events',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id').notNull(),
    project_slug: text('project_slug').notNull(),
    actor_kind: text('actor_kind').notNull().$type<ProjectAuditActor['kind']>(),
    actor_user_id: text('actor_user_id'),
    actor_role: text('actor_role'),
    action: text('action').notNull().$type<ProjectAuditAction>(),
    subject_user_id: text('subject_user_id'),
    details: jsonb('details').$type<ProjectAuditDetails>().notNull().default({}),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    seq: bigint('seq', { mode: 'number' })
      .notNull()
      .generatedAlwaysAsIdentity({ name: 'project_audit_events_seq' }),
  },
  (table) => [
    index('idx_project_audit_events_project_created').on(
      table.project_id,
      table.created_at,
      table.seq,
    ),
    check(
      'project_audit_events_actor_kind_check',
      sql`${table.actor_kind} IN ('user', 'installation_admin', 'system')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Project Cloudflare Access state. The desired/effective split is deliberate:
// publication is a multi-system operation and dispatch must keep enforcing the
// last completed state until the corresponding Access application mutation has
// been verified. Application ids are durable recovery handles for retries and
// project teardown.
// ---------------------------------------------------------------------------
export const projectZeroTrust = pgTable(
  'project_zero_trust',
  {
    project_id: text('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    desired_protected: boolean('desired_protected').notNull().default(false),
    effective_protected: boolean('effective_protected').notNull().default(false),
    // `ready` means routes and Access applications match the desired protection.
    status: text('status').notNull().default('ready').$type<'ready' | 'reconciling' | 'error'>(),
    bypass_application_id: text('bypass_application_id'),
    bypass_application_name: text('bypass_application_name'),
    protected_application_id: text('protected_application_id'),
    protected_application_name: text('protected_application_name'),
    protected_application_audience: text('protected_application_audience'),
    // Last custom hostname whose routing protection was cleared. Public
    // projects can have more domains than fit in one reconciliation run.
    routing_cursor: text('routing_cursor'),
    // Id of the installation operation this row last completed. Public rows
    // complete with their bypass; protected rows only after the wildcard phase.
    reconciled_operation: text('reconciled_operation'),
    last_error: text('last_error'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_project_zero_trust_status').on(table.status, table.updated_at),
    check(
      'project_zero_trust_status_check',
      sql`${table.status} IN ('ready', 'reconciling', 'error')`,
    ),
    check(
      'project_zero_trust_ready_check',
      sql`${table.status} <> 'ready' OR ${table.desired_protected} = ${table.effective_protected}`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// deployments
// ---------------------------------------------------------------------------
export const deployments = pgTable(
  'deployments',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id),
    status: text('status')
      .notNull()
      .default('pending')
      .$type<
        | 'pending'
        | 'uploading'
        | 'migrating'
        | 'prerendering'
        | 'cutover'
        | 'compensating'
        | 'canceling'
        | 'live'
        | 'failed'
        | 'canceled'
      >(),
    manifest: text('manifest'),
    source: text('source'),
    commit: text('commit'),
    repository_url: text('repository_url'),
    commit_url: text('commit_url'),
    git_ref: text('git_ref'),
    cli_version: text('cli_version'),
    // 3: managed Sandbox controller with live admission. 4: the controller also reports
    // whether each Sandbox starts with internet access, so the outbound policy can refuse it.
    // Negative for deployments with several Sandbox images, because releases up to 1.21 support one
    // and reject values below 3. Read it with `admissionProtocol()`.
    admission_protocol: integer('admission_protocol')
      .notNull()
      .default(0)
      .$default(() => 4),
    error_message: text('error_message'),
    // Path → asset entry JSON of deployments from before asset segments.
    // Read-only: new deployments write `asset_index` instead (design doc 0107).
    asset_hashes: text('asset_hashes'),
    // SHA-256 of the deployment's immutable asset index object, and its
    // totals, so history never loads the index itself.
    asset_index: text('asset_index'),
    asset_count: integer('asset_count'),
    asset_bytes: bigint('asset_bytes', { mode: 'number' }),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
    deployed_at: timestamp('deployed_at', { mode: 'string' }),
    retained: boolean('retained').notNull().default(false),
    applied_migrations: text('applied_migrations'),
    bundle_stored: boolean('bundle_stored').notNull().default(false),
    // billing_user_id is the project owner at admission time. The actor is
    // recorded separately and deliberately does not have a user FK so audit
    // attribution survives account deletion.
    billing_user_id: text('billing_user_id'),
    initiated_by_user_id: text('initiated_by_user_id'),
    // Proxy token generation this deployment's Worker holds. 0 = legacy token,
    // which every Worker deployed before generations were stored holds.
    proxy_token_gen: integer('proxy_token_gen').notNull().default(0),
    // Whether this deployment's `routing.subdomains` are served on `*.<slug>.<platform domain>`. False
    // when they are only served on the project's own domain: nobody checked the certificate for the
    // platform domain, so they stay off there after the project loses its domain. Older platform
    // versions don't know the column and always serve them there.
    platform_subdomains: boolean('platform_subdomains').notNull().default(true),
  },
  (table) => [
    index('idx_deployments_project_id').on(table.project_id, table.created_at),
    index('idx_deployments_project_status').on(table.project_id, table.status),
    index('idx_deployments_created_id').on(table.created_at, table.id),
  ],
);

/**
 * One R2 object of asset bytes (design doc 0107): a segment the CLI uploaded
 * under `asset-segments/{projectId}/{sha256}.{layout}`, or a per-asset object from an
 * older CLI under `assets/{projectId}/{hash}`. Presigning creates the row as
 * `pending` until `expires_at`; admission marks it `stored` once R2 has it.
 */
export const assetSegments = pgTable(
  'asset_segments',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    state: text('state').notNull().$type<'pending' | 'stored'>(),
    expires_at: timestamp('expires_at', { mode: 'string' }),
    stored_at: timestamp('stored_at', { mode: 'string' }),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('idx_asset_segments_project_key').on(table.project_id, table.key)],
);

/** Where an asset's bytes are inside a segment. A hash may live in several. */
export const assetLocations = pgTable(
  'asset_locations',
  {
    segment_id: text('segment_id')
      .notNull()
      .references(() => assetSegments.id, { onDelete: 'cascade' }),
    project_id: text('project_id').notNull(),
    hash: text('hash').notNull(),
    offset: bigint('offset', { mode: 'number' }).notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.segment_id, table.hash] }),
    index('idx_asset_locations_project_hash').on(table.project_id, table.hash),
  ],
);

/** The segments a deployment reads. Asset GC keeps any a protected deployment reads. */
export const deploymentSegments = pgTable(
  'deployment_segments',
  {
    deployment_id: text('deployment_id')
      .notNull()
      .references(() => deployments.id, { onDelete: 'cascade' }),
    segment_id: text('segment_id')
      .notNull()
      .references(() => assetSegments.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.deployment_id, table.segment_id] }),
    index('idx_deployment_segments_segment').on(table.segment_id),
  ],
);

// The receipt survives a no-op deployment's placeholder deletion. Execution is
// claimed once; an expired invocation is reconciled, never replayed.
export const deploymentOperations = pgTable(
  'deployment_operations',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    actor_id: text('actor_id').notNull(),
    build_id: text('build_id'),
    original_active_id: text('original_active_id'),
    cli_version: text('cli_version'),
    idempotency_key: text('idempotency_key').notNull(),
    input_digest: text('input_digest').notNull(),
    input_prefix: text('input_prefix').notNull(),
    payload: jsonb('payload')
      .notNull()
      .$type<import('./deployment-operation-types.ts').DeploymentInput>(),
    status: text('status')
      .notNull()
      .default('queued')
      .$type<import('./deployment-operation-types.ts').DeploymentOperation['status']>(),
    owner_id: text('owner_id'),
    lease_expires_at: timestamp('lease_expires_at', { mode: 'string' }),
    next_dispatch_at: timestamp('next_dispatch_at', { mode: 'string' }).notNull().defaultNow(),
    events: jsonb('events')
      .notNull()
      .default(sql`'[]'::jsonb`)
      .$type<Array<import('./deployment-operation-types.ts').DeploymentProgress>>(),
    last_seq: integer('last_seq').notNull().default(0),
    // The executor's heartbeats are not events. They record the step it is on
    // and when it last reported, so an observer can tell a busy executor from a
    // stopped one. Null until the executor first reports.
    progress_step: text('progress_step'),
    progress_at: timestamp('progress_at', { mode: 'string' }),
    inputs_deleted: boolean('inputs_deleted').notNull().default(false),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_deployment_operations_key').on(
      table.project_id,
      table.actor_id,
      table.idempotency_key,
    ),
    index('idx_deployment_operations_dispatch').on(table.status, table.next_dispatch_at),
  ],
);

// External project resources can outlive a deleted project when a provider
// deletion fails. These jobs deliberately have no project FK: the project row
// and its resource handles are removed after jobs have been recorded.
export const projectCleanupJobs = pgTable(
  'project_cleanup_jobs',
  {
    target: text('target').primaryKey(),
    project_id: text('project_id').notNull(),
    kind: text('kind')
      .notNull()
      .$type<
        | 'cf-resource'
        | 'worker'
        | 'worker-bundle'
        | 'retired-deployment'
        | 'durable-object-storage'
        | 'project-assets'
        | 'routing-key'
        | 'routing-put'
        | 'cron'
        | 'custom-domain-route'
        | 'custom-hostname'
        | 'project-ingress'
        | 'proxy-token-rotation'
        | 'artifacts-namespace'
        | 'artifacts-tokens'
        | 'ai-search-namespace'
        | 'project-domain'
      >(),
    payload: jsonb('payload').notNull().$type<Record<string, string>>(),
    attempts: integer('attempts').notNull().default(0),
    last_error: text('last_error'),
    next_attempt_at: timestamp('next_attempt_at', { mode: 'string' }).notNull().defaultNow(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [index('project_cleanup_jobs_due').on(table.next_attempt_at, table.created_at)],
);

// ---------------------------------------------------------------------------
// project_secrets
// ---------------------------------------------------------------------------
export const projectSecrets = pgTable(
  'project_secrets',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    ciphertext: text('ciphertext').notNull(),
    iv: text('iv').notNull(),
    key_version: text('key_version').notNull(),
    managed_reason: text('managed_reason'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.project_id, table.name),
    index('idx_project_secrets_project_id').on(table.project_id),
  ],
);

// ---------------------------------------------------------------------------
// resources
// ---------------------------------------------------------------------------
/** An instance keeps its tenant Worker available across deploys and rollbacks. */
export const workflowRuns = pgTable(
  'workflow_runs',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workflow: text('workflow').notNull(),
    instance_id: text('instance_id').notNull(),
    deployment_id: text('deployment_id')
      .notNull()
      .references(() => deployments.id, { onDelete: 'cascade' }),
    holds_slot: boolean('holds_slot').notNull().default(true),
    instance_started_at: timestamp('instance_started_at', { mode: 'date' }),
    checked_at: timestamp('checked_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.workflow, table.instance_id] }),
    index('workflow_runs_project_slot_idx').on(table.project_id, table.holds_slot),
    index('workflow_runs_deployment_idx').on(table.deployment_id),
    index('workflow_runs_checked_idx').on(table.checked_at),
  ],
);

export const resources = pgTable(
  'resources',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id),
    type: text('type')
      .notNull()
      .$type<
        | 'd1'
        | 'kv'
        | 'r2'
        | 'queue'
        | 'hyperdrive'
        | 'container'
        | 'durable-object'
        | 'workflow'
        | 'flagship'
        | 'artifacts'
        | 'ai-search'
        | 'vectorize'
        | 'pipeline'
      >(),
    cf_id: text('cf_id').notNull(),
    binding_name: text('binding_name').notNull(),
    metadata: jsonb('metadata')
      .notNull()
      .default(sql`'{}'::jsonb`)
      .$type<Record<string, unknown>>(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [unique().on(table.project_id, table.type, table.binding_name)],
);

// ---------------------------------------------------------------------------
// domains
// ---------------------------------------------------------------------------
export type DomainVerificationData = Readonly<{
  ownership_verification?: Readonly<{
    type: 'txt';
    name: string;
    value: string;
  }>;
  ssl_validation_records?: ReadonlyArray<
    Readonly<{
      txt_name?: string;
      txt_value?: string;
      status?: string;
    }>
  >;
}>;

/** The setup of a domain that an administrator assigned to the project. */
export type ProjectDomainSetup = Readonly<{
  /**
   * The next step: Access and the project's routes, then DNS records and Workers routes, then the
   * HTTPS check. An administrator's browser or CLI does the HTTPS check.
   */
  step: 'access' | 'dns' | 'https' | 'done';
  /** Why the last step failed. */
  error: string | null;
  /**
   * When the domain first passed the HTTPS check. From then on, `*.<slug>.<platform domain>` is
   * redirected to the domain.
   */
  activatedAt: string | null;
}>;

export const domains = pgTable(
  'domains',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id),
    hostname: text('hostname').notNull().unique(),
    cf_hostname_id: text('cf_hostname_id').notNull(),
    // Set for a domain that an administrator assigned to the project (`void platform domain add`). It
    // is a zone of the platform's account without a custom hostname, and `cf_hostname_id` is its zone
    // ID. The row's `id` identifies one assignment of one zone: assigning the hostname again after a
    // removal, or with another zone, creates another row.
    zone_setup: jsonb('zone_setup').$type<ProjectDomainSetup | null>(),
    status: text('status').notNull().default('pending').$type<'pending' | 'active'>(),
    verification_data: jsonb('verification_data').$type<DomainVerificationData | null>(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [index('idx_domains_project_id').on(table.project_id, table.created_at)],
);

// A project's claim on a custom hostname in a zone listed in the
// `domains.verifiedZones` setting. Void creates the hostname only after the
// project publishes `token` at `_void-challenge.<hostname>`, or a platform
// administrator approves the claim. The claim stays valid for that project.
export const domainChallenges = pgTable(
  'domain_challenges',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    hostname: text('hostname').notNull(),
    token: text('token').notNull(),
    approved_by: text('approved_by'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.project_id, table.hostname] })],
);

// ---------------------------------------------------------------------------
// email_destinations
// Per-project recipient consent for shared-sender email. Cloudflare destination
// tags are account-wide; SQL admission enforces consent separately for each project.
// ---------------------------------------------------------------------------
export const emailDestinations = pgTable(
  'email_destinations',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    address: text('address').notNull(),
    status: text('status').notNull().default('pending').$type<'pending' | 'verified'>(),
    // Cloudflare account-level tag, populated after destination creation.
    cf_destination_id: text('cf_destination_id'),
    // Audit timestamp: set the moment status first transitions to 'verified',
    // never cleared. Use `status === 'verified'` for current state, not
    // `verified_at !== null`.
    verified_at: timestamp('verified_at', { mode: 'string' }),
    // How the row reached `status='verified'`:
    //   - 'cf'       — Cloudflare Email Routing's verification email was
    //                   clicked (the default path). Includes the project
    //                   owner's own email when CF already had it verified
    //                   on a prior project (Option C: owner-relaxed reuse).
    //   - 'platform' — CF already had the address verified by a *different*
    //                   project. We cannot trust CF's verification flag for
    //                   per-project consent here, so we issue our own
    //                   single-use confirmation link to the recipient and
    //                   keep the row 'pending' until they click it. Once
    //                   the platform link is clicked, status flips to
    //                   'verified' but `verification_source` stays
    //                   'platform' for the audit trail.
    verification_source: text('verification_source')
      .notNull()
      .default('cf')
      .$type<'cf' | 'platform'>(),
    // Audit columns for owner-relaxed CF reuse (Option C in design doc
    // 0078). Populated only when:
    //   - `verification_source = 'cf'` AND
    //   - the row was inserted via the owner-relaxed branch (the
    //     address matched the project owner's `users.email` at
    //     insert-time and CF already had it verified).
    //
    // NULL for `verification_source = 'platform'` rows (no inheritance
    // — consent was per-recipient via the platform-side click) and for
    // fresh-CF-verification rows (no prior consent inherited).
    //
    // `verified_by_email_snapshot` is the email value the granter held
    // at insert-time. If the granter's `users.email` later changes, the
    // snapshot is how `revokeOwnerVerifiedDestinationsForUserChange`
    // identifies which inherited-consent rows to invalidate (the
    // identity that consented is no longer the user's identity).
    verified_by_user_id: text('verified_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    verified_by_email_snapshot: text('verified_by_email_snapshot'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    unique('email_destinations_project_address_uq').on(table.project_id, table.address),
    index('idx_email_destinations_project_id').on(table.project_id),
    index('idx_email_destinations_cf_destination_id').on(table.cf_destination_id),
    index('idx_email_destinations_verified_by_user_id').on(
      table.verified_by_user_id,
      table.verified_by_email_snapshot,
    ),
    // CHECK constraints are declared HERE, not only in raw migration SQL.
    // A `drizzle-kit generate` run diffs the schema against the previous
    // snapshot: an undeclared constraint reads as "dropped" and the next
    // migration would silently widen the consent gate.
    check('email_destinations_status_check', sql`${table.status} IN ('pending', 'verified')`),
    check(
      'email_destinations_verification_source_check',
      sql`${table.verification_source} IN ('cf', 'platform')`,
    ),
  ],
);

// Provider destination deletion outlives the project consent row. The opaque
// Cloudflare tag is retained as a tombstone so stale list responses cannot
// reattach a destination while its deletion is pending or after it completes.
export const emailDestinationCleanups = pgTable(
  'email_destination_cleanups',
  {
    cf_destination_id: text('cf_destination_id').primaryKey(),
    status: text('status')
      .notNull()
      .default('pending')
      .$type<'pending' | 'deleting' | 'completed'>(),
    attempts: integer('attempts').notNull().default(0),
    next_attempt_at: timestamp('next_attempt_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    lease_started_at: timestamp('lease_started_at', { mode: 'string', withTimezone: true }),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    updated_at: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_email_destination_cleanups_due').on(
      table.status,
      table.next_attempt_at,
      table.updated_at,
    ),
    check(
      'email_destination_cleanups_status_check',
      sql`${table.status} IN ('pending', 'deleting', 'completed')`,
    ),
    check('email_destination_cleanups_attempts_check', sql`${table.attempts} >= 0`),
  ],
);

// ---------------------------------------------------------------------------
// email_domains is retained for generated-schema compatibility with the
// published platform runtime rollback contract. New email routes do not use it.
// ---------------------------------------------------------------------------
export type EmailDomainSetupState = Readonly<{
  /** Orchestration step that left the row 'failed' (e.g. 'zone_lookup'). */
  failed_step?: string;
  /** Steps still owed by the human (e.g. the routing-subdomain dashboard form). */
  remaining_steps?: ReadonlyArray<string>;
  /** Historical removal failures. */
  removal_failed_steps?: ReadonlyArray<string>;
}>;

// Retained for database rollback to published platform runtimes. The current
// email implementation uses emailDomainRoutes and never reads this table.
export const emailDomains = pgTable(
  'email_domains',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    domain: text('domain').notNull(),
    zone_id: text('zone_id'),
    account_id: text('account_id'),
    mode: text('mode').$type<'apex' | 'subdomain'>(),
    status: text('status')
      .notNull()
      .default('pending')
      .$type<'pending' | 'active' | 'token_revoked' | 'token_expired' | 'failed'>(),
    // `platform` rows carry no credential of their own: the engine and the
    // lease resolve them to the runtime token (`CF_API_TOKEN`), so their
    // `token_*` triple is null — the CHECK below pins that pairing.
    credential_kind: text('credential_kind')
      .notNull()
      .$type<'oauth_grant' | 'api_token' | 'platform'>(),
    token_ciphertext: text('token_ciphertext'),
    token_iv: text('token_iv'),
    token_key_version: text('token_key_version'),
    // Who registered the row. An administrator's row runs on the platform's
    // credential; owners may read it but not sync or remove it.
    managed_by: text('managed_by').notNull().default('owner').$type<'owner' | 'admin'>(),
    relay_ciphertext: text('relay_ciphertext').notNull(),
    relay_iv: text('relay_iv').notNull(),
    relay_key_version: text('relay_key_version').notNull(),
    relay_worker_name: text('relay_worker_name'),
    relay_version: integer('relay_version'),
    token_id: text('token_id'),
    token_expires_on: timestamp('token_expires_on', { mode: 'string' }),
    // The CLI add attempt that last wrote the credential — lets a CLI that
    // lost the POST's answer tell its own committed row apart from the
    // pre-existing one. Null on rows written by an older CLI.
    attempt_id: text('attempt_id'),
    setup_state: jsonb('setup_state').$type<EmailDomainSetupState | null>(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    // A domain is GLOBALLY unique, not per-project: the relay secret and
    // the `email-domain:<domain>` KV mirror map to exactly one registered
    // domain of one project (design doc 0078, "Trust"), so two projects can
    // never hold the same domain — one mirror key could not name them both.
    unique('email_domains_domain_uq').on(table.domain),
    index('idx_email_domains_project_id').on(table.project_id),
    // One LIVE row per zone, one relay name per account — the DB backstop
    // for the check-then-write windows the engine cannot close against the
    // CF API (concurrent adds; design doc 0078). The
    // zone index covers only live statuses so a 'failed' row can still
    // RECORD the zone it failed in (the catch-all conflict path needs
    // that); the relay index reserves every deployed name outright,
    // because the worker really exists in the account. A violation reads
    // to the route as "another live row won the race" — a 409, never a
    // falsely-active second row.
    uniqueIndex('email_domains_zone_uq')
      .on(table.zone_id)
      .where(sql`${table.zone_id} IS NOT NULL AND ${table.status} IN ('active', 'pending')`),
    uniqueIndex('email_domains_relay_uq')
      .on(table.account_id, table.relay_worker_name)
      .where(sql`${table.relay_worker_name} IS NOT NULL`),
    // The proxy's credential lease (POST /internal/email/domain-credential)
    // resolves rows by domain alone; the domain unique constraint's own
    // index covers those lookups.
    // CHECK constraints are declared HERE, not only in raw migration SQL —
    // same reason as email_destinations: an undeclared constraint reads as
    // "dropped" to the next `drizzle-kit generate` diff.
    check('email_domains_mode_check', sql`${table.mode} IN ('apex', 'subdomain')`),
    check(
      'email_domains_status_check',
      sql`${table.status} IN ('pending', 'active', 'token_revoked', 'token_expired', 'failed')`,
    ),
    check(
      'email_domains_credential_kind_check',
      sql`${table.credential_kind} IN ('oauth_grant', 'api_token', 'platform')`,
    ),
    check(
      'email_domains_platform_token_check',
      sql`(${table.credential_kind} = 'platform' AND ${table.token_ciphertext} IS NULL AND ${table.token_iv} IS NULL AND ${table.token_key_version} IS NULL) OR (${table.credential_kind} <> 'platform' AND ${table.token_ciphertext} IS NOT NULL AND ${table.token_iv} IS NOT NULL AND ${table.token_key_version} IS NOT NULL)`,
    ),
    check('email_domains_managed_by_check', sql`${table.managed_by} IN ('owner', 'admin')`),
  ],
);

// ---------------------------------------------------------------------------
// Installation-scoped settings an administrator changes at runtime (design
// doc 0078, "Recipient policy"). Authoritative here; hot-path readers get a
// ROUTING KV mirror written by the setting's own writer.
// ---------------------------------------------------------------------------
type PlatformSettingValue =
  | null
  | string
  | number
  | boolean
  | ReadonlyArray<PlatformSettingValue>
  | { readonly [key: string]: PlatformSettingValue | undefined };

export const platformSettings = pgTable('platform_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<PlatformSettingValue>().notNull(),
  updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Operator mutation audit. Operator sessions are `platform_human_sessions` children.
// Audit identities survive account deletion deliberately.
// ---------------------------------------------------------------------------
// Superseded by operator child sessions. Kept, unread, so the previous runtime keeps working while
// an upgrade rolls out; dropped in the next release.
export const operatorSessions = pgTable(
  'operator_sessions',
  {
    id: text('id').primaryKey(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    human_session_id: text('human_session_id').references(() => platformHumanSessions.id, {
      onDelete: 'cascade',
    }),
    expires_at: timestamp('expires_at', { mode: 'string' }).notNull(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [index('idx_operator_sessions_expiry').on(table.expires_at)],
);

export const operatorEvents = pgTable(
  'operator_events',
  {
    id: text('id').primaryKey(),
    user_id: text('user_id').notNull(),
    login: text('login').notNull(),
    action: text('action').notNull(),
    target: text('target').notNull(),
    status: text('status').notNull().$type<'pending' | 'success' | 'failed'>(),
    http_status: integer('http_status'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [index('idx_operator_events_created').on(table.created_at, table.id)],
);

/** Authoritative, serialized checkpoint for the managed Sandbox shutdown. */
export const sandboxDrainCheckpoints = pgTable('sandbox_drain_checkpoints', {
  singleton: boolean('singleton').primaryKey(),
  admission_protocol: integer('admission_protocol').notNull().default(0),
  generation: text('generation').notNull(),
  state: text('state').notNull().$type<'draining' | 'complete'>(),
  phase: text('phase').notNull().$type<'deployments' | 'resources'>(),
  cursor: jsonb('cursor').$type<Record<string, string> | null>(),
  lease_owner: text('lease_owner'),
  lease_expires_at: timestamp('lease_expires_at', { mode: 'string' }),
  started_at: timestamp('started_at', { mode: 'string' }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
  completed_at: timestamp('completed_at', { mode: 'string' }),
});

// ---------------------------------------------------------------------------
// sandbox_snapshots (container snapshots a managed project took)
// ---------------------------------------------------------------------------
/**
 * One row per snapshot reservation. Snapshot ids are bearer handles to the
 * platform's account, so a restore is allowed only for a `ready` row of the
 * same project, with the image it was taken from.
 */
export const sandboxSnapshots = pgTable(
  'sandbox_snapshots',
  {
    id: text('id').primaryKey(),
    /** Cloudflare's snapshot id, once the snapshot is taken. */
    snapshot_id: text('snapshot_id').unique(),
    project_id: text('project_id').notNull(),
    deployment_id: text('deployment_id').notNull(),
    user_id: text('user_id').notNull(),
    image: text('image').notNull(),
    name: text('name'),
    size: bigint('size', { mode: 'number' }),
    /** The disk it was taken on. Its files can't be larger. Null for a row from before this. */
    disk_mb: integer('disk_mb'),
    /**
     * Cloudflare's id of the snapshot this one is built on: it stores only what changed since.
     * Null without one, and for a row whose controller didn't say.
     */
    parent_snapshot_id: text('parent_snapshot_id'),
    state: text('state').notNull().$type<'pending' | 'ready' | 'deleting'>(),
    /**
     * The first idle snapshot of its sandbox, for every later one. Each replaces the one before, so
     * all of them count as one. Null for the first, and for a snapshot that the app took.
     */
    replaces_snapshot_id: text('replaces_snapshot_id'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    /** Cloudflare expires a snapshot 30 days after it's taken or last restored. */
    expires_at: timestamp('expires_at', { mode: 'string' }),
    /** Cloudflare isn't asked to delete it before this. */
    delete_after: timestamp('delete_after', { mode: 'string' }),
  },
  (table) => [
    index('sandbox_snapshots_project').on(table.project_id, table.state),
    index('sandbox_snapshots_parent').on(table.parent_snapshot_id),
  ],
);

// ---------------------------------------------------------------------------
// platform_events (audit log for admin platform rollbacks)
// ---------------------------------------------------------------------------
export const platformEvents = pgTable(
  'platform_events',
  {
    id: text('id').primaryKey(),
    batch_id: text('batch_id'),
    action: text('action').notNull().$type<'rollback' | 'rollback_all'>(),
    worker_name: text('worker_name').notNull().$type<PlatformWorkerName>(),
    environment: text('environment').notNull().$type<PlatformEnv>(),
    version_id: text('version_id').notNull(),
    script_name: text('script_name').notNull(),
    status: text('status')
      .notNull()
      .default('pending')
      .$type<'pending' | 'success' | 'failed' | 'skipped'>(),
    error_message: text('error_message'),
    admin_user_id: text('admin_user_id').notNull(),
    admin_login: text('admin_login').notNull(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_platform_events_batch_id').on(table.batch_id),
    index('idx_platform_events_env_created').on(table.environment, table.created_at),
  ],
);

// ---------------------------------------------------------------------------
// oauth_nonces — short-lived, single-use tokens for OAuth CSRF/replay protection.
// Stored in PostgreSQL (not KV) because the login and callback requests can hit
// different CF colos, and KV's eventual consistency would make nonce lookups flaky.
// Atomic DELETE … RETURNING guarantees true single-use semantics.
// ---------------------------------------------------------------------------
export const oauthNonces = pgTable('oauth_nonces', {
  nonce: text('nonce').primaryKey(),
  expires_at: timestamp('expires_at', { mode: 'string' }).notNull(),
});

// ---------------------------------------------------------------------------
// auth_codes — short-lived, single-use authorization codes for dashboard login.
// Same rationale as oauth_nonces: cross-colo consistency requires PostgreSQL,
// and atomic DELETE … RETURNING guarantees single-use.
// ---------------------------------------------------------------------------
export const authCodes = pgTable('auth_codes', {
  code: text('code').primaryKey(),
  // The session's bearer is issued when the code is redeemed; the code never holds a bearer.
  // Nullable only while the previous runtime, which wrote `jwt`, may still be serving.
  session_id: text('session_id').references(() => platformHumanSessions.id, {
    onDelete: 'cascade',
  }),
  // Written only by the previous runtime; never read. Dropped in the next release.
  jwt: text('jwt'),
  cli_state: text('cli_state'),
  code_challenge: text('code_challenge'),
  code_challenge_method: text('code_challenge_method'),
  expires_at: timestamp('expires_at', { mode: 'string' }).notNull(),
});

// ---------------------------------------------------------------------------
// migration_renames — audit log of successfully committed `/migrations/rename`
// pairs. Written inside the same locked transaction as the D1 UPDATE +
// `renameAppliedMigrationsForProject` healing write, so a row exists iff
// both the D1 UPDATE and the pg rewrite have committed.
//
// This table is a durable, rename-specific second corroboration source for
// same-payload retries after a partial-failure heal: a matching row means
// "this exact (project_id, from, to) rename was already committed here, so
// an idempotent retry that observes `to` in D1 and not `from` is genuine
// rather than a fat-fingered request against an unrelated existing migration".
// It is needed because the heal rewrites the active deployment's
// `applied_migrations` to the new name, erasing the active-deployment-based
// corroboration that would otherwise classify the retry.
// ---------------------------------------------------------------------------
export const migrationRenames = pgTable(
  'migration_renames',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    from_name: text('from_name').notNull(),
    to_name: text('to_name').notNull(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.from_name, table.to_name] }),
    index('idx_migration_renames_project_id').on(table.project_id),
  ],
);

// ---------------------------------------------------------------------------
// project_migrations — current project database truth
// ---------------------------------------------------------------------------
export const projectMigrations = pgTable(
  'project_migrations',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    applied_at: timestamp('applied_at', { mode: 'string' }).notNull().defaultNow(),
    source_deployment_id: text('source_deployment_id').references(() => deployments.id, {
      onDelete: 'set null',
    }),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.name] }),
    index('idx_project_migrations_project_id').on(table.project_id, table.applied_at),
  ],
);

// ---------------------------------------------------------------------------
// project_database_credentials
// ---------------------------------------------------------------------------
export const projectDatabaseCredentials = pgTable('project_database_credentials', {
  project_id: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  ciphertext: text('ciphertext').notNull(),
  iv: text('iv').notNull(),
  key_version: text('key_version').notNull(),
  created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// github_installations — GitHub App installations.
//
// `user_id` is the owner of a personal (account_type='User') installation and
// is always null for organization installations, which are reached only
// through `github_installation_members`. A personal installation can also be
// unlinked (install-before-signin) until the GitHub OAuth callback backfills it
// (`linkGitHubInstallationToUser`). `repositories` mirrors the installation's
// repository selection as a JSON array of `{ full_name, id }`.
// ---------------------------------------------------------------------------
export type GitHubInstallationRepository = Readonly<{
  full_name: string;
  id: number;
}>;

export const githubInstallations = pgTable(
  'github_installations',
  {
    id: text('id').primaryKey(),
    installation_id: text('installation_id').notNull().unique(),
    // `set null` (not the default NO ACTION): an installation can be linked to a
    // user (backfilled in the OAuth callback), but deleting that user must not
    // fail on this FK. Orphaning the row back to user_id=null returns it to the
    // install-before-signin state, recoverable by re-linking.
    user_id: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    account_login: text('account_login').notNull(),
    account_id: text('account_id').notNull(),
    account_type: text('account_type').notNull().$type<'User' | 'Organization'>(),
    repositories: jsonb('repositories')
      .notNull()
      .default(sql`'[]'::jsonb`)
      .$type<ReadonlyArray<GitHubInstallationRepository>>(),
    // GitHub's `repository_selection`: `all` grants every repo in the account
    // (the `repositories` cache is then irrelevant); `selected` restricts to
    // the cached set. Defaults to `selected` so the OIDC connection lookup
    // requires explicit membership unless a webhook proves an all-repos
    // install — an empty `repositories` array never means "all".
    repository_selection: text('repository_selection')
      .notNull()
      .default('selected')
      .$type<'all' | 'selected'>(),
    status: text('status').notNull().default('active').$type<'active' | 'suspended' | 'deleted'>(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_github_installations_user_id').on(table.user_id),
    index('idx_github_installations_account_id').on(table.account_id),
  ],
);

// ---------------------------------------------------------------------------
// github_connections — links a project to a GitHub repository + branch.
//
// `project_id` is unique (one connection per project) and cascades on project
// delete (mirrors `project_secrets`). `build_executor` selects which build
// backend runs on push: CF Containers (`container`) or GitHub Actions
// (`github_actions`).
// ---------------------------------------------------------------------------
export const githubConnections = pgTable(
  'github_connections',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .unique()
      .references(() => projects.id, { onDelete: 'cascade' }),
    installation_id: text('installation_id').notNull(),
    repo_full_name: text('repo_full_name').notNull(),
    // The repository's immutable numeric GitHub id (as text). A repo can be
    // renamed, deleted, or have its name reused under the same installation, so
    // `repo_full_name` is mutable and unsafe as a routing key — a rename/reuse
    // could match a DIFFERENT repository to this connection and deploy to the
    // wrong project. Webhook (`repository.id`) and OIDC (`claims.repository_id`)
    // resolution match on this immutable id, treating `repo_full_name` as
    // display/fetch metadata.
    repository_id: text('repository_id').notNull(),
    // The project owner or administrator who proved repository access during
    // connect. Runtime authorization accepts the row only while this still
    // names the owner or a project administrator. Every path that removes that
    // authority deletes the connection first, so deleting a user that still
    // authorizes a connection fails instead of leaving it behind.
    authorized_by_user_id: text('authorized_by_user_id')
      .notNull()
      .references(() => users.id),
    branch: text('branch').notNull().default('main'),
    build_executor: text('build_executor')
      .notNull()
      .default('container')
      .$type<'container' | 'github_actions'>(),
    // The `.github/workflows/*.yml` file the GitHub Actions OIDC exchange binds
    // the deploy token to (see `routes/auth-oidc.ts`). Configurable by members
    // with project settings access; defaults to the file `void init --github`
    // scaffolds. Only the authenticated connect/update routes write this —
    // never the webhook or the OIDC path — so it stays a trusted server-side pin.
    workflow_path: text('workflow_path').notNull().default('.github/workflows/void-deploy.yml'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_github_connections_installation_id').on(table.installation_id),
    index('idx_github_connections_repo_full_name').on(table.repo_full_name),
    // Webhook resolution matches on the immutable (installation_id, repository_id).
    index('idx_github_connections_installation_repo_id').on(
      table.installation_id,
      table.repository_id,
    ),
  ],
);

// ---------------------------------------------------------------------------
// github_installation_members — cached org co-membership for the org-shared
// GitHub App installation flow.
//
// Each row records that a Void user (`user_id`) was verified as a member of the
// GitHub account behind a numeric installation (`installation_id`). It is a TTL
// cache (`expires_at`): NO GitHub token is stored — access is re-verified
// per-repo, and this table only short-circuits the org-membership check while
// the cache is fresh. `installation_id` is keyed on GitHub's NUMERIC
// installation id as text with NO `.references()`, deliberately mirroring
// `github_connections.installation_id` (every call site has the numeric id in
// hand). `user_id` cascades on user delete (mirrors `oauth_accounts`).
// `github_account_id` is the GitHub account that proved membership. Every
// writer sets it. The column stays nullable for now: the schema-compat CI job
// runs the deployed runtime's tests, which still insert rows without it.
// ---------------------------------------------------------------------------
export const githubInstallationMembers = pgTable(
  'github_installation_members',
  {
    id: text('id').primaryKey(),
    installation_id: text('installation_id').notNull(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    github_account_id: text('github_account_id'),
    verified_at: timestamp('verified_at', { mode: 'string' }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { mode: 'string' }).notNull(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    // Serves the UNIQUE constraint + the onConflict target + the
    // find-members-of-install leading-column scan + composite delete.
    uniqueIndex('idx_github_installation_members_install_user').on(
      table.installation_id,
      table.user_id,
    ),
    // list-for-user + revocation.
    index('idx_github_installation_members_user_id').on(table.user_id),
  ],
);

// ---------------------------------------------------------------------------
// github_installation_revocations — durable per-(installation, github_account) tombstone
//
// Membership rows are a TTL cache that `member_removed` HARD-DELETES, so on their
// own they cannot make revocation MONOTONIC: a removed org member who pre-minted
// a stateless HMAC `join_code`/`connect_grant` could replay it (within its 5-min
// TTL) to recreate a membership/connection that then auto-deploys forever. This
// table records the high-water mark `revoked_at` for
// `(installation_id, github_account_id)`; `member_removed` upserts
// `revoked_at = now()` (always advances). At redemption, the join/complete +
// connect gate compare an artifact's `iat` (mint time) to `revoked_at`: an
// artifact with `iat <= revoked_at` predates the revocation and is rejected, while
// a legit re-join AFTER re-add mints a fresh artifact with `iat > revoked_at` and
// is allowed.
//
// The tombstone keys on the GitHub ACCOUNT id (X), NOT a Void user id: X is the
// durable identity the stateless artifacts carry, and it is the ONLY identity
// `member_removed` reliably knows from the webhook payload (`membership.user.id`).
// A soon-to-be-removed member can pre-mint a join_code + connect_grant while still
// in the org WITHOUT any Void user / membership / oauth-link, so a user-keyed
// tombstone would find no user to key on and write nothing — leaving a
// post-removal replay path. Keying by X closes that hole. `installation_id` keys
// on GitHub's NUMERIC installation id as text with NO FK (mirrors
// `github_installation_members`); `github_account_id` is the NUMERIC GitHub
// account id as text with NO FK — it is not a Void user id and the tombstone must
// outlive Void user deletion.
// ---------------------------------------------------------------------------
export const githubInstallationRevocations = pgTable(
  'github_installation_revocations',
  {
    id: text('id').primaryKey(),
    installation_id: text('installation_id').notNull(),
    github_account_id: text('github_account_id').notNull(),
    // `withTimezone` (timestamptz) is LOAD-BEARING here, UNLIKE the rest of the
    // schema's tz-naive `created_at`/`expires_at`. This is the one timestamp the
    // app reads back as an absolute epoch (`extract(epoch from ...) * 1000`) to
    // compare against an artifact's JS `iat` (`Date.now()`). A tz-naive
    // `timestamp` stores `now()` as a session-local WALL CLOCK, and
    // `extract(epoch ...)` then treats those components as UTC — so on any non-UTC
    // session (PGlite in tests picks up the host tz) the extracted epoch is skewed
    // by the offset and the comparison breaks. `timestamptz` stores the true
    // instant, so `extract(epoch ...)` is correct on prod pg (UTC) AND PGlite
    // (host tz) alike. Membership TTLs avoid this only because they compare
    // in-SQL (`expires_at > now()`), never crossing into a JS epoch.
    revoked_at: timestamp('revoked_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    // Serves the UNIQUE constraint + the onConflict target + the single-row
    // (installation_id, github_account_id) lookup at redemption.
    uniqueIndex('idx_github_installation_revocations_install_account').on(
      table.installation_id,
      table.github_account_id,
    ),
  ],
);

// ---------------------------------------------------------------------------
// github_webhook_redeliveries — ledger of GitHub webhook deliveries we asked
// GitHub to REDELIVER (catch-up for missed/failed webhooks, design 0074).
//
// GitHub's own delivery log is the source of truth for what we failed to ack;
// the hourly replay job lists `status=failure` deliveries and re-sends each one
// we have not already retried. The dedup key is GitHub's `guid`, which is stable
// across an event's original delivery AND all of its redeliveries — so keying on
// it retries each failed event at most once, bounding permanently-failing events.
// The remaining columns are audit-only.
// ---------------------------------------------------------------------------
export const githubWebhookRedeliveries = pgTable(
  'github_webhook_redeliveries',
  {
    id: text('id').primaryKey(),
    // GitHub delivery guid — shared across an event's original + redeliveries;
    // the dedup key (unique index below).
    guid: text('guid').notNull(),
    // The numeric GitHub delivery id (as text) we POSTed the attempt for (audit).
    delivery_id: text('delivery_id').notNull(),
    // Event type at time of failure (audit; nullable).
    event: text('event'),
    // The failed delivery's HTTP status (audit; nullable).
    status_code: integer('status_code'),
    redelivered_at: timestamp('redelivered_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    // UNIQUE on guid — serves the onConflictDoNothing target and the
    // already-redelivered lookup, so concurrent runs never double-redeliver.
    uniqueIndex('idx_github_webhook_redeliveries_guid').on(table.guid),
  ],
);

// ---------------------------------------------------------------------------
// builds — server-side build runs (one per push that triggers a build).
//
// A build runs the real `void deploy` CLI in a build environment (CF Container
// or GitHub Actions runner) and produces a `deployment_id` once the deploy
// endpoint accepts the manifest. `executor` records which backend ran it;
// `status` tracks the build lifecycle independent of the deployment's status.
// ---------------------------------------------------------------------------
export const builds = pgTable(
  'builds',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id),
    executor: text('executor')
      .notNull()
      .default('container')
      .$type<'container' | 'github_actions'>(),
    status: text('status')
      .notNull()
      .default('queued')
      .$type<
        'queued' | 'starting' | 'building' | 'deploying' | 'complete' | 'failed' | 'cancelled'
      >(),
    commit_sha: text('commit_sha'),
    branch: text('branch'),
    deployment_id: text('deployment_id').references(() => deployments.id),
    github_run_id: text('github_run_id'),
    // The GitHub Actions `run_attempt` (as text). A workflow RERUN reuses the
    // same `run_id` with an incremented `run_attempt`, so the pair
    // `(github_run_id, github_run_attempt)` — not `run_id` alone — identifies a
    // single attempt. NULL means a container build. The `workflow_run` completion
    // handler matches on the attempt so a redelivered/late completion from
    // attempt 1 cannot finalize attempt 2's active build.
    github_run_attempt: text('github_run_attempt'),
    logs_url: text('logs_url'),
    // GitHub Check Run id (numeric, stored as text like github_run_id), or NULL.
    // NULL = no check-run was created (Actions builds, builds that failed a
    // pre-create recheck, builds created before this column, or a best-effort
    // create failure). Finalizers no-op when NULL. Additive-only; backward-compat.
    check_run_id: text('check_run_id'),
    error: text('error'),
    exit_code: integer('exit_code'),
    instance_type: text('instance_type'),
    started_at: timestamp('started_at', { mode: 'string' }),
    completed_at: timestamp('completed_at', { mode: 'string' }),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_builds_project_created').on(table.project_id, table.created_at),
    index('idx_builds_status').on(table.status),
    index('idx_builds_user_status').on(table.user_id, table.status),
    // A GitHub Actions `run_id` is unique only WITHIN a repository, not
    // globally, so build identity is scoped to the connection's project. The
    // composite partial unique index closes the concurrent-OIDC-exchange race
    // (two ACTIVE rows for one run on the same project) without colliding across
    // projects that happen to share a numeric run_id. `github_run_id IS NULL`
    // rows (the container-build path) are exempt.
    //
    // Scoped to ACTIVE statuses (`starting`/`building`/`deploying`, mirroring
    // `ACTIVE_BUILD_STATUSES` in db.ts): the invariant is "at most one ACTIVE
    // build per (project, run_id, run_attempt)". A GitHub RERUN reuses the same
    // `run_id` with an incremented `run_attempt`, so the attempt is part of the
    // key — two attempts of the same run can be transiently active (e.g. a
    // redelivered late completion for attempt 1 while attempt 2 builds) without
    // violating uniqueness, while a duplicate concurrent insert for the SAME
    // attempt is still rejected. A GitHub RERUN after the prior attempt reaches
    // a terminal status (`complete`/`failed`/`cancelled`) must be able to start
    // a fresh build, so terminal rows are intentionally NOT covered. Rows with a
    // NULL `github_run_attempt` are container builds and are not covered by the
    // partial WHERE.
    uniqueIndex('idx_builds_project_github_run_id')
      .on(table.project_id, table.github_run_id, table.github_run_attempt)
      .where(
        sql`${table.github_run_id} IS NOT NULL AND ${table.github_run_attempt} IS NOT NULL AND ${table.status} IN ('starting', 'building', 'deploying')`,
      ),
  ],
);

// ---------------------------------------------------------------------------
// invitations
// ---------------------------------------------------------------------------
export const invitations = pgTable(
  'invitations',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    status: text('status').notNull().default('pending').$type<InvitationStatus>(),
    // Null covers invitations created before delivery tracking and interrupted attempts.
    email_delivery_status: text('email_delivery_status').$type<InvitationEmailDeliveryStatus>(),
    // Invitation actor ids are durable audit data. They deliberately outlive
    // the corresponding user rows, like operator_events.user_id.
    invited_by: text('invited_by').notNull(),
    accepted_by: text('accepted_by'),
    revoked_at: timestamp('revoked_at', { mode: 'string' }),
    revoked_by: text('revoked_by'),
    created_at: timestamp('created_at', { mode: 'string' }).notNull().defaultNow(),
    accepted_at: timestamp('accepted_at', { mode: 'string' }),
  },
  (table) => [
    index('idx_invitations_email').on(table.email),
    index('idx_invitations_status').on(table.status),
    check(
      'invitations_email_delivery_status_check',
      sql`${table.email_delivery_status} IS NULL OR ${table.email_delivery_status} IN ('sent', 'failed', 'unavailable')`,
    ),
  ],
);

export * from './email/connection-schema.ts';

export * from './email/admission-schema.ts';

export * from './security/schema.ts';
