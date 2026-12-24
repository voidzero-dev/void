/** @jsxImportSource react */

import { AppShell } from '@astryxdesign/core/AppShell';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { SideNav, SideNavItem, SideNavSection } from '@astryxdesign/core/SideNav';
import { TopNav, TopNavHeading } from '@astryxdesign/core/TopNav';
import { SharedContext, useNavigation, useRouter } from '@void/react';
import {
  Plug,
  FolderKanban,
  Activity,
  LayoutDashboard,
  LockKeyhole,
  LogOut,
  Mail,
  Rocket,
  SlidersHorizontal,
  ShieldCheck,
  ShieldAlert,
  ShieldLock,
  Terminal,
  Users,
} from 'lucide-react';
import { useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { formatPlatformPageTitle } from '../../../platform-identity.ts';
import type { SecurityChrome } from '../../security-data.ts';
import { PageStack } from './PageStack.tsx';
import { VoidLogo } from './VoidLogo.tsx';

let isSideNavCollapsed = false;

/** The navigation fallback renders the shell outside a Void page, where there is no shared data. */
function useAdminChrome() {
  const shared = useContext(SharedContext) as {
    securityChrome?: SecurityChrome;
    selfHosted?: boolean;
  } | null;
  return shared;
}

export function Layout({
  title,
  platformName,
  username,
  children,
}: {
  title: string;
  platformName: string;
  username?: string;
  children: ReactNode;
}) {
  const routerPath = useRouter().path;
  const { securityChrome, selfHosted } = useAdminChrome() ?? {};
  const path = useNavigation().location?.pathname ?? routerPath;
  const [collapsed, setCollapsed] = useState(isSideNavCollapsed);
  const logoutForm = useRef<HTMLFormElement>(null);
  useEffect(() => {
    document.title = formatPlatformPageTitle(title, platformName);
  }, [title, platformName]);

  useEffect(() => {
    const onSubmit = (event: SubmitEvent) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) {
        return;
      }
      const message = form.dataset.confirm;
      if (message && !window.confirm(message)) {
        event.preventDefault();
      }
    };
    document.addEventListener('submit', onSubmit, true);
    return () => document.removeEventListener('submit', onSubmit, true);
  }, []);

  return (
    <AppShell
      className="void-admin-shell"
      height="auto"
      contentPadding={6}
      mobileNav={{ breakpoint: 'lg' }}
      topNav={
        <TopNav
          label="Platform administration"
          heading={
            <TopNavHeading
              className="void-admin-brand"
              logo={<VoidLogo />}
              heading={platformName}
            />
          }
          endContent={
            <>
              <DropdownMenu
                button={{ label: username ?? 'Account', variant: 'ghost' }}
                alignment="end"
                items={[
                  {
                    label: 'Log out',
                    icon: LogOut,
                    onClick: () => logoutForm.current?.requestSubmit(),
                  },
                ]}
              />
              {/* Menu items can't be form buttons, so the item submits this form. Logout is a
                  POST so another site can't sign an administrator out with a link. */}
              <form ref={logoutForm} method="post" action="/admin/logout" hidden />
            </>
          }
        />
      }
      sideNav={
        <SideNav
          aria-label="Admin sections"
          collapsible={{
            isCollapsed: collapsed,
            onCollapsedChange: (next: boolean) => {
              isSideNavCollapsed = next;
              setCollapsed(next);
            },
          }}
        >
          <SideNavSection title="Overview">
            <SideNavItem
              label="Dashboard"
              icon={LayoutDashboard}
              href="/admin/"
              isSelected={path === '/admin/'}
            />
          </SideNavSection>
          <SideNavSection title="Applications">
            <SideNavItem
              label="Connected apps"
              icon={LockKeyhole}
              href="/admin/connected-apps"
              isSelected={path.startsWith('/admin/connected-apps')}
            />
            <SideNavItem
              label="Projects"
              icon={FolderKanban}
              href="/admin/projects"
              isSelected={path.startsWith('/admin/projects')}
            />
            <SideNavItem
              label="Deployments"
              icon={Rocket}
              href="/admin/deployments"
              isSelected={path.startsWith('/admin/deployments')}
            />
            {selfHosted && (
              <SideNavItem
                label="Project bindings"
                icon={Plug}
                href="/admin/bindings"
                isSelected={path === '/admin/bindings'}
              />
            )}
          </SideNavSection>
          <SideNavSection title="People">
            <SideNavItem
              label="Users"
              icon={Users}
              href="/admin/users"
              isSelected={path.startsWith('/admin/users')}
            />
            <SideNavItem
              label="Access"
              icon={LockKeyhole}
              href="/admin/signup-control"
              isSelected={
                path.startsWith('/admin/signup-control') || path.startsWith('/admin/invitations')
              }
            />
          </SideNavSection>
          <SideNavSection title="Platform">
            <SideNavItem
              label="Platform status"
              icon={Activity}
              href="/admin/status"
              isSelected={path === '/admin/status'}
            />
            <SideNavItem
              label="Plans"
              icon={SlidersHorizontal}
              href="/admin/config/plans"
              isSelected={path.startsWith('/admin/config/plans')}
            />
            <SideNavItem
              label="Authentication"
              icon={ShieldCheck}
              href="/admin/config/auth"
              isSelected={path.startsWith('/admin/config/auth')}
            />
            <SideNavItem
              label="Email"
              icon={Mail}
              href="/admin/email"
              isSelected={path.startsWith('/admin/email')}
            />
            {securityChrome && (
              <SideNavItem
                label="Security"
                icon={ShieldAlert}
                href="/admin/security"
                isSelected={path.startsWith('/admin/security')}
                endContent={
                  securityChrome.unseenBypasses > 0 ? (
                    <Badge label={String(securityChrome.unseenBypasses)} variant="warning" />
                  ) : undefined
                }
              />
            )}
            <SideNavItem
              label="Zero Trust"
              icon={ShieldLock}
              href="/admin/zero-trust"
              isSelected={path === '/admin/zero-trust'}
            />
            <SideNavItem
              label="CLI Versions"
              icon={Terminal}
              href="/admin/cli-versions"
              isSelected={path === '/admin/cli-versions'}
            />
          </SideNavSection>
        </SideNav>
      }
    >
      <PageStack className="void-admin-content">
        {securityChrome?.banners.map((banner) => (
          <Banner
            key={banner.text}
            role="alert"
            status={banner.status}
            title={banner.text}
            endContent={
              <Button href={banner.href} label="Open Security" variant="secondary" size="sm" />
            }
          />
        ))}
        {children}
      </PageStack>
    </AppShell>
  );
}
