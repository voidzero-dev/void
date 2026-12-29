/** @jsxImportSource react */

import { Shimmer } from '@nkzw/design';
import { useNavigation } from '@void/react';
import type { PageObject } from 'void/pages-protocol';
import { matchAdminRoute } from './pages.ts';
import type { AdminPageId } from './pages.ts';
import { Layout } from './views/Layout.tsx';
import { SectionStack } from './views/SectionStack.tsx';

const TITLES: Partial<Record<AdminPageId, string>> = {
  platformStatus: 'Platform status',
  platformUpgrade: 'New version',
  dashboard: 'Dashboard',
  plans: 'Plans',
  planEdit: 'Edit plan',
  planPreview: 'Review plan change',
  planProgress: 'Updating accounts',
  users: 'Users',
  userDetail: 'User',
  projects: 'Projects',
  projectDetail: 'Project',
  projectOwnerPreview: 'Transfer owner',
  deployments: 'Deployments',
  deploymentDetail: 'Deployment',
  buildDetail: 'Build',
  cliVersions: 'CLI Versions',
  signupChangeReview: 'Review access change',
  signupControl: 'Access',
  authSettings: 'Authentication',
  authNew: 'Add login method',
  authEdit: 'Edit login method',
  email: 'Email',
  emailProject: 'Project email',
  emailOperation: 'Email operation',
  invitations: 'Invitations',
  bindings: 'Project bindings',
  features: 'Features',
  customDomains: 'Custom domains',
  zeroTrust: 'Zero Trust',
};

export function AdminNavigationFallback({ initialPageData }: { initialPageData: PageObject }) {
  const navigation = useNavigation();
  const path =
    navigation.location?.pathname ?? new URL(initialPageData.url, 'https://void.invalid').pathname;
  const title = TITLES[matchAdminRoute(path) ?? 'adminError'] ?? 'Admin';
  const platformName = String(initialPageData.props.platformName ?? 'Void');
  const username =
    typeof initialPageData.props.username === 'string' ? initialPageData.props.username : undefined;

  return (
    <Layout title={title} platformName={platformName} username={username}>
      <SectionStack as="div" className="void-admin-loading" role="status" aria-live="polite">
        <h1>{title}</h1>
        <span className="void-admin-sr-only">Loading {title.toLowerCase()}…</span>
        <SectionStack as="div" className="void-admin-loading-lines" aria-hidden="true">
          <Shimmer loading style={{ width: '32%', height: 24 }}>
            {null}
          </Shimmer>
          <Shimmer loading style={{ width: '100%', height: 48 }}>
            {null}
          </Shimmer>
          <Shimmer loading style={{ width: '100%', height: 48 }}>
            {null}
          </Shimmer>
          <Shimmer loading style={{ width: '78%', height: 48 }}>
            {null}
          </Shimmer>
        </SectionStack>
      </SectionStack>
    </Layout>
  );
}
