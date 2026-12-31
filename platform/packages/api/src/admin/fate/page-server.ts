import { dataView, FateRequestError, resolver, resolveSourceById } from '@nkzw/fate/server';
import type { Entity, SourceDefinition, SourceInput, SourceRegistry } from '@nkzw/fate/server';
import type { Context } from 'hono';
import { object, string } from 'valibot';
import type { InferOutput } from 'valibot';
import type { ApiEnv } from '../../env.ts';
import { OperatorError } from '../../operator/common.ts';
import {
  loadProjectGate,
  loadProjectSecurity,
  loadSecurityAdminPage as loadSecurityPage,
} from '../security-data.ts';
import {
  loadPlansPage,
  loadBuildDetailPage,
  loadAuthEditPage,
  loadAuthNewPage,
  loadAuthSettingsPage,
  loadCliVersionsPage,
  loadDeploymentDetailPage,
  loadCustomDomainsPage,
  loadDeploymentsPage,
  loadEmailSettingsPage,
  loadEmailProjectPage,
  loadFeaturesPage,
  loadInvitationsPage,
  loadProjectDetailPage,
  loadProjectsPage,
  loadSignupPage,
  loadUserDetailPage,
  loadUsersPage,
  loadBindingsPage,
  loadZeroTrustPage,
} from './page-data.ts';

type PlansRecord = Awaited<ReturnType<typeof loadPlansPage>>;
const plansDataView = dataView<PlansRecord>('AdminPlans')({
  id: true,
  catalog: true,
  accounts: true,
  aiLogging: true,
  securityCaps: true,
  securityAudits: true,
  editableLimits: true,
  selectedPlanId: true,
});
export type AdminPlans = Entity<typeof plansDataView, 'AdminPlans'>;
const plansSource: SourceDefinition<PlansRecord> = { id: 'id', view: plansDataView };

type AdminContext = Context<ApiEnv>;
type UsersPageRecord = Awaited<ReturnType<typeof loadUsersPage>>;
type ProjectsPageRecord = Awaited<ReturnType<typeof loadProjectsPage>>;
type DeploymentsPageRecord = Awaited<ReturnType<typeof loadDeploymentsPage>>;
type UserDetailRecord = Awaited<ReturnType<typeof loadUserDetailPage>>;
type ProjectDetailRecord = Awaited<ReturnType<typeof loadProjectDetailPage>>;
type DeploymentDetailRecord = Awaited<ReturnType<typeof loadDeploymentDetailPage>>;
type BuildDetailRecord = Awaited<ReturnType<typeof loadBuildDetailPage>>;
type CliVersionsRecord = Awaited<ReturnType<typeof loadCliVersionsPage>>;
type SignupRecord = Awaited<ReturnType<typeof loadSignupPage>>;
type InvitationsRecord = Awaited<ReturnType<typeof loadInvitationsPage>>;
type AuthSettingsRecord = Awaited<ReturnType<typeof loadAuthSettingsPage>>;
type AuthNewRecord = Awaited<ReturnType<typeof loadAuthNewPage>>;
type AuthEditRecord = Awaited<ReturnType<typeof loadAuthEditPage>>;
type EmailSettingsRecord = Awaited<ReturnType<typeof loadEmailSettingsPage>>;
type EmailProjectRecord = Awaited<ReturnType<typeof loadEmailProjectPage>>;
type BindingsRecord = Awaited<ReturnType<typeof loadBindingsPage>>;
type FeaturesRecord = Awaited<ReturnType<typeof loadFeaturesPage>>;
type CustomDomainsRecord = Awaited<ReturnType<typeof loadCustomDomainsPage>>;
type ZeroTrustRecord = Awaited<ReturnType<typeof loadZeroTrustPage>>;
type SecurityRecord = Awaited<ReturnType<typeof loadSecurityPage>>;

const usersPageDataView = dataView<UsersPageRecord>('AdminUsersPage')({
  id: true,
  users: true,
  search: true,
  page: true,
  totalPages: true,
  tz: true,
});
const projectsPageDataView = dataView<ProjectsPageRecord>('AdminProjectsPage')({
  id: true,
  projects: true,
  search: true,
  page: true,
  totalPages: true,
  siteDomain: true,
  tz: true,
});
const deploymentsPageDataView = dataView<DeploymentsPageRecord>('AdminDeploymentsPage')({
  id: true,
  deployments: true,
  search: true,
  page: true,
  totalPages: true,
  tz: true,
});
const userDetailDataView = dataView<UserDetailRecord>('AdminUserDetail')({
  limits: true,
  aiLogging: true,
  plans: true,
  id: true,
  user: true,
  projects: true,
  deploysToday: true,
  usage: true,
  tz: true,
});
const projectDetailDataView = dataView<ProjectDetailRecord>('AdminProjectDetail')({
  id: true,
  project: true,
  deployments: true,
  resources: true,
  owner: true,
  teamMembers: true,
  pendingTeamInvitations: true,
  domains: true,
  builds: true,
  zeroTrust: resolver({
    resolve: async (page: ProjectDetailRecord, ctx: AdminContext) => ({
      ...page.zeroTrust,
      gate: await loadProjectGate(ctx, page.project),
    }),
  }),
  security: resolver({
    resolve: (page: ProjectDetailRecord, ctx: AdminContext) =>
      loadProjectSecurity(ctx, page.project),
  }),
  aiLogging: true,
  cfAccountId: true,
  deployUrl: true,
  tz: true,
});
const deploymentDetailDataView = dataView<DeploymentDetailRecord>('AdminDeploymentDetail')({
  id: true,
  deployment: true,
  project: true,
  manifest: true,
  canCancel: true,
  tz: true,
});
const buildDetailDataView = dataView<BuildDetailRecord>('AdminBuildDetail')({
  id: true,
  build: true,
  tz: true,
});
const cliVersionsDataView = dataView<CliVersionsRecord>('AdminCliVersions')({
  id: true,
  allTime: true,
  last30Days: true,
  tz: true,
});
const signupDataView = dataView<SignupRecord>('AdminSignup')({
  id: true,
  enabled: true,
  entries: true,
  directEntries: true,
  admission: true,
  refusedAtNextSignIn: true,
  connections: true,
  initialized: true,
  revision: true,
  methods: true,
  protection: true,
  invitations: true,
  page: true,
  totalPages: true,
  emailEnabled: true,
  connectCommand: true,
  inviteUrl: true,
  result: true,
  tz: true,
});
const invitationsDataView = dataView<InvitationsRecord>('AdminInvitations')({
  id: true,
  invitations: true,
  page: true,
  totalPages: true,
  tz: true,
});
const authSettingsDataView = dataView<AuthSettingsRecord>('AdminAuthSettings')({
  id: true,
  data: true,
  tested: true,
});
const authNewDataView = dataView<AuthNewRecord>('AdminAuthNew')({
  id: true,
  kind: true,
  connectionId: true,
  callbackUrl: true,
});
const authEditDataView = dataView<AuthEditRecord>('AdminAuthEdit')({
  id: true,
  configuration: true,
  label: true,
  revision: true,
  callbackUrl: true,
});
const emailSettingsDataView = dataView<EmailSettingsRecord>('AdminEmailSettings')({
  id: true,
  policy: true,
  management: true,
  senderDomain: true,
});
const emailProjectDataView = dataView<EmailProjectRecord>('AdminEmailProject')({
  id: true,
  projectId: true,
  project: true,
  month: true,
  attempts: true,
  received: true,
  monthlyLimit: true,
  burstLimit: true,
  isSuspended: true,
  domains: true,
  destinations: true,
  senderDomain: true,
  tz: true,
});
const securityDataView = dataView<SecurityRecord>('AdminSecurity')({
  id: true,
  section: true,
  capability: true,
  emailEnabled: true,
  urgentTotal: true,
  unseenBypasses: true,
  seenAt: true,
  revision: true,
  tz: true,
  page: true,
  totalPages: true,
  settings: true,
  findings: true,
  findingFilter: true,
  scans: true,
  requests: true,
});
const bindingsDataView = dataView<BindingsRecord>('AdminBindings')({
  id: true,
  enabled: true,
  configured: true,
  resources: true,
  grants: true,
});
const featuresDataView = dataView<FeaturesRecord>('AdminFeatures')({
  id: true,
  features: true,
  readOnlyReason: true,
  events: true,
  signIn: true,
  tokensUrl: true,
  securityChrome: true,
  tz: true,
});
const customDomainsDataView = dataView<CustomDomainsRecord>('AdminCustomDomains')({
  id: true,
  feature: true,
  setup: true,
  links: true,
  apiHostname: true,
  readOnlyReason: true,
  tokensUrl: true,
  tz: true,
});
const zeroTrustDataView = dataView<ZeroTrustRecord>('AdminZeroTrust')({
  id: true,
  publicGate: true,
  configured: true,
  enabled: true,
  status: true,
  accountId: true,
  teamDomain: true,
  identityProviderIds: true,
  policyIds: true,
  protectNewProjects: true,
  publicApproval: true,
  waitingApproval: true,
  operation: true,
  lastError: true,
  checked: true,
  live: true,
  projects: true,
});

export type AdminUsersPage = Entity<typeof usersPageDataView, 'AdminUsersPage'>;
export type AdminProjectsPage = Entity<typeof projectsPageDataView, 'AdminProjectsPage'>;
export type AdminDeploymentsPage = Entity<typeof deploymentsPageDataView, 'AdminDeploymentsPage'>;
export type AdminUserDetail = Entity<typeof userDetailDataView, 'AdminUserDetail'>;
export type AdminProjectDetail = Entity<typeof projectDetailDataView, 'AdminProjectDetail'>;
export type AdminDeploymentDetail = Entity<
  typeof deploymentDetailDataView,
  'AdminDeploymentDetail'
>;
export type AdminBuildDetail = Entity<typeof buildDetailDataView, 'AdminBuildDetail'>;
export type AdminCliVersions = Entity<typeof cliVersionsDataView, 'AdminCliVersions'>;
export type AdminSignup = Entity<typeof signupDataView, 'AdminSignup'>;
export type AdminInvitations = Entity<typeof invitationsDataView, 'AdminInvitations'>;
export type AdminAuthSettings = Entity<typeof authSettingsDataView, 'AdminAuthSettings'>;
export type AdminAuthNew = Entity<typeof authNewDataView, 'AdminAuthNew'>;
export type AdminAuthEdit = Entity<typeof authEditDataView, 'AdminAuthEdit'>;
export type AdminEmailSettings = Entity<typeof emailSettingsDataView, 'AdminEmailSettings'>;
export type AdminEmailProject = Entity<typeof emailProjectDataView, 'AdminEmailProject'>;
export type AdminBindings = Entity<typeof bindingsDataView, 'AdminBindings'>;
export type AdminFeatures = Entity<typeof featuresDataView, 'AdminFeatures'>;
export type AdminCustomDomains = Entity<typeof customDomainsDataView, 'AdminCustomDomains'>;
export type AdminZeroTrust = Entity<typeof zeroTrustDataView, 'AdminZeroTrust'>;
export type AdminSecurity = Entity<typeof securityDataView, 'AdminSecurity'>;

const usersSource: SourceDefinition<UsersPageRecord> = { id: 'id', view: usersPageDataView };
const projectsSource: SourceDefinition<ProjectsPageRecord> = {
  id: 'id',
  view: projectsPageDataView,
};
const deploymentsSource: SourceDefinition<DeploymentsPageRecord> = {
  id: 'id',
  view: deploymentsPageDataView,
};
const userDetailSource: SourceDefinition<UserDetailRecord> = { id: 'id', view: userDetailDataView };
const projectDetailSource: SourceDefinition<ProjectDetailRecord> = {
  id: 'id',
  view: projectDetailDataView,
};
const deploymentDetailSource: SourceDefinition<DeploymentDetailRecord> = {
  id: 'id',
  view: deploymentDetailDataView,
};
const buildDetailSource: SourceDefinition<BuildDetailRecord> = {
  id: 'id',
  view: buildDetailDataView,
};
const cliVersionsSource: SourceDefinition<CliVersionsRecord> = {
  id: 'id',
  view: cliVersionsDataView,
};
const signupSource: SourceDefinition<SignupRecord> = { id: 'id', view: signupDataView };
const invitationsSource: SourceDefinition<InvitationsRecord> = {
  id: 'id',
  view: invitationsDataView,
};
const authSettingsSource: SourceDefinition<AuthSettingsRecord> = {
  id: 'id',
  view: authSettingsDataView,
};
const authNewSource: SourceDefinition<AuthNewRecord> = { id: 'id', view: authNewDataView };
const authEditSource: SourceDefinition<AuthEditRecord> = { id: 'id', view: authEditDataView };
const emailSettingsSource: SourceDefinition<EmailSettingsRecord> = {
  id: 'id',
  view: emailSettingsDataView,
};
const emailProjectSource: SourceDefinition<EmailProjectRecord> = {
  id: 'id',
  view: emailProjectDataView,
};
const bindingsSource: SourceDefinition<BindingsRecord> = { id: 'id', view: bindingsDataView };
const featuresSource: SourceDefinition<FeaturesRecord> = { id: 'id', view: featuresDataView };
const customDomainsSource: SourceDefinition<CustomDomainsRecord> = {
  id: 'id',
  view: customDomainsDataView,
};
const zeroTrustSource: SourceDefinition<ZeroTrustRecord> = { id: 'id', view: zeroTrustDataView };
const securitySource: SourceDefinition<SecurityRecord> = { id: 'id', view: securityDataView };

export const pageSourceByType = new Map<string, SourceDefinition>([
  ['AdminPlans', plansSource],
  ['AdminUsersPage', usersSource],
  ['AdminProjectsPage', projectsSource],
  ['AdminDeploymentsPage', deploymentsSource],
  ['AdminUserDetail', userDetailSource],
  ['AdminProjectDetail', projectDetailSource],
  ['AdminDeploymentDetail', deploymentDetailSource],
  ['AdminBuildDetail', buildDetailSource],
  ['AdminCliVersions', cliVersionsSource],
  ['AdminSignup', signupSource],
  ['AdminInvitations', invitationsSource],
  ['AdminAuthSettings', authSettingsSource],
  ['AdminAuthNew', authNewSource],
  ['AdminAuthEdit', authEditSource],
  ['AdminEmailSettings', emailSettingsSource],
  ['AdminEmailProject', emailProjectSource],
  ['AdminBindings', bindingsSource],
  ['AdminFeatures', featuresSource],
  ['AdminCustomDomains', customDomainsSource],
  ['AdminZeroTrust', zeroTrustSource],
  ['AdminSecurity', securitySource],
]);

export const pageRegistry: SourceRegistry<AdminContext> = new Map();
async function loadPages<Item>(
  context: AdminContext,
  ids: Array<string>,
  loader: (context: AdminContext, path: string) => Promise<Item>,
): Promise<Array<Item>> {
  try {
    return await Promise.all(ids.map((id) => loader(context, id)));
  } catch (error) {
    if (error instanceof OperatorError) {
      throw new FateRequestError(
        error.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
        error.message,
        {
          status: error.status,
        },
      );
    }
    throw error;
  }
}
function registerPage(
  source: SourceDefinition,
  loader: (context: AdminContext, path: string) => Promise<Record<string, unknown>>,
) {
  pageRegistry.set(source, { byIds: async ({ ctx, ids }) => loadPages(ctx, ids, loader) });
}
registerPage(plansSource, loadPlansPage);
registerPage(usersSource, loadUsersPage);
registerPage(projectsSource, loadProjectsPage);
registerPage(deploymentsSource, loadDeploymentsPage);
registerPage(userDetailSource, loadUserDetailPage);
registerPage(projectDetailSource, loadProjectDetailPage);
registerPage(deploymentDetailSource, loadDeploymentDetailPage);
registerPage(buildDetailSource, loadBuildDetailPage);
registerPage(cliVersionsSource, loadCliVersionsPage);
registerPage(signupSource, loadSignupPage);
registerPage(invitationsSource, loadInvitationsPage);
registerPage(authSettingsSource, loadAuthSettingsPage);
registerPage(authNewSource, loadAuthNewPage);
registerPage(authEditSource, loadAuthEditPage);
registerPage(emailSettingsSource, loadEmailSettingsPage);
registerPage(emailProjectSource, loadEmailProjectPage);
registerPage(bindingsSource, loadBindingsPage);
registerPage(featuresSource, loadFeaturesPage);
registerPage(customDomainsSource, loadCustomDomainsPage);
registerPage(zeroTrustSource, loadZeroTrustPage);
registerPage(securitySource, loadSecurityPage);

export const PageRoot = {
  plans: plansDataView,
  usersPage: usersPageDataView,
  projectsPage: projectsPageDataView,
  deploymentsPage: deploymentsPageDataView,
  userDetail: userDetailDataView,
  projectDetail: projectDetailDataView,
  deploymentDetail: deploymentDetailDataView,
  buildDetail: buildDetailDataView,
  cliVersions: cliVersionsDataView,
  signupControl: signupDataView,
  invitations: invitationsDataView,
  authSettings: authSettingsDataView,
  authNew: authNewDataView,
  authEdit: authEditDataView,
  emailSettings: emailSettingsDataView,
  emailProject: emailProjectDataView,
  bindings: bindingsDataView,
  features: featuresDataView,
  customDomains: customDomainsDataView,
  zeroTrust: zeroTrustDataView,
  security: securityDataView,
};

const pageArgs = object({ path: string() });
type PageInput = SourceInput & { args: InferOutput<typeof pageArgs> };

function pageQuery(source: SourceDefinition) {
  return {
    args: pageArgs,
    resolve: ({ ctx, input }: { ctx: AdminContext; input: PageInput }) =>
      resolveSourceById({
        ctx,
        id: input.args.path,
        input,
        registry: pageRegistry,
        source,
      }),
  };
}

export const pageQueries = {
  plans: pageQuery(plansSource),
  usersPage: pageQuery(usersSource),
  projectsPage: pageQuery(projectsSource),
  deploymentsPage: pageQuery(deploymentsSource),
  userDetail: pageQuery(userDetailSource),
  projectDetail: pageQuery(projectDetailSource),
  deploymentDetail: pageQuery(deploymentDetailSource),
  buildDetail: pageQuery(buildDetailSource),
  cliVersions: pageQuery(cliVersionsSource),
  signupControl: pageQuery(signupSource),
  invitations: pageQuery(invitationsSource),
  authSettings: pageQuery(authSettingsSource),
  authNew: pageQuery(authNewSource),
  authEdit: pageQuery(authEditSource),
  emailSettings: pageQuery(emailSettingsSource),
  emailProject: pageQuery(emailProjectSource),
  bindings: pageQuery(bindingsSource),
  features: pageQuery(featuresSource),
  customDomains: pageQuery(customDomainsSource),
  zeroTrust: pageQuery(zeroTrustSource),
  security: pageQuery(securitySource),
};
