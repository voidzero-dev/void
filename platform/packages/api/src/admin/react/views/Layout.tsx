/** @jsxImportSource react */

import { Avatar, Badge, Button, DropdownMenu } from '@nkzw/design';
import { Link, SharedContext, useNavigation, useRouter } from '@void/react';
import {
  CircleArrowUp,
  Plug,
  KeyRound,
  Menu,
  X,
  ChevronDown,
  PanelLeftOpen,
  PanelLeftClose,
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
  ToggleRight,
  Users,
} from 'lucide-react';
import { useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { formatPlatformPageTitle } from '../../../platform-identity.ts';
import type { NewPlatformVersion } from '../../platform-upgrade.ts';
import type { SecurityChrome } from '../../security-data.ts';
import { Notice } from './Notice.tsx';
import { PageStack } from './PageStack.tsx';
import { VoidLogo } from './VoidLogo.tsx';

let isSideNavCollapsed = false;
/**
 * The path of the page whose menu is open. It's outside React, because the loading page and the page
 * that replaces it each render a `Layout`, and a menu opened on the first stays open on the second.
 */
let menuOpenOn: string | null = null;

/** The navigation fallback renders the shell outside a Void page, where there is no shared data. */
export function useAdminChrome() {
  const shared = useContext(SharedContext) as {
    newVersion?: NewPlatformVersion;
    securityChrome?: SecurityChrome;
    selfHosted?: boolean;
  } | null;
  return shared;
}

export function Layout({
  title,
  platformName,
  username,
  securityChrome: ownSecurityChrome,
  children,
}: {
  title: string;
  platformName: string;
  username?: string;
  /** From a page that can change it. The shared one is from when the page loaded. */
  securityChrome?: SecurityChrome | null;
  children: ReactNode;
}) {
  const routerPath = useRouter().path;
  const { newVersion, securityChrome: loadedSecurityChrome, selfHosted } = useAdminChrome() ?? {};
  const securityChrome = ownSecurityChrome === undefined ? loadedSecurityChrome : ownSecurityChrome;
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

  const [mobileOpen, setMobileOpen] = useState(menuOpenOn === path);
  const toggle = useRef<HTMLButtonElement>(null);
  const openMenu = (open: boolean) => {
    menuOpenOn = open ? path : null;
    setMobileOpen(open);
  };
  useEffect(() => {
    if (menuOpenOn !== path) {
      menuOpenOn = null;
      return;
    }
    // The button that had the focus is gone with the loading page.
    if (document.activeElement === document.body) {
      toggle.current?.focus();
    }
  }, [path]);

  const groups = [
    { label: 'Overview', items: [['Dashboard', '/admin/', LayoutDashboard]] },
    {
      label: 'Applications',
      items: [
        ['Connected apps', '/admin/connected-apps', LockKeyhole],
        ['Projects', '/admin/projects', FolderKanban],
        ['Deployments', '/admin/deployments', Rocket],
        ...(selfHosted ? [['Project bindings', '/admin/bindings', Plug] as const] : []),
      ],
    },
    {
      label: 'People',
      items: [
        ['Users', '/admin/users', Users],
        ['Access', '/admin/signup-control', KeyRound],
      ],
    },
    {
      label: 'Platform',
      items: [
        ['Platform status', '/admin/status', Activity],
        ...(selfHosted ? [['Features', '/admin/features', ToggleRight] as const] : []),
        ['Plans', '/admin/config/plans', SlidersHorizontal],
        ['Authentication', '/admin/config/auth', ShieldCheck],
        ['Email', '/admin/email', Mail],
        ...(securityChrome ? [['Security', '/admin/security', ShieldAlert] as const] : []),
        ['Zero Trust', '/admin/zero-trust', ShieldLock],
        ['CLI Versions', '/admin/cli-versions', Terminal],
      ],
    },
  ] as const;

  return (
    <div
      className="void-admin-shell"
      data-collapsed={collapsed}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && mobileOpen) {
          openMenu(false);
          toggle.current?.focus();
        }
      }}
    >
      <a className="void-skip" href="#admin-content">
        Skip to content
      </a>
      <header className="void-top">
        <Button
          ref={toggle}
          className="void-mobile"
          aria-controls="admin-sections"
          aria-expanded={mobileOpen}
          onClick={() => openMenu(!mobileOpen)}
          variant="quiet"
          iconOnly
          icon={mobileOpen ? <X /> : <Menu />}
        >
          Admin sections
        </Button>
        <Link className="void-admin-brand" href="/admin/">
          <VoidLogo />
          <span>{platformName}</span>
        </Link>
        <DropdownMenu
          align="end"
          label={username ?? 'Account'}
          trigger={
            <Button variant="quiet" className="void-account">
              <Avatar decorative variant="color" size="small" name={username ?? 'Account'} />
              <span>{username ?? 'Account'}</span>
              <ChevronDown size={14} />
            </Button>
          }
          items={[{ label: 'Log out', value: 'logout', icon: <LogOut size={16} /> }]}
          action={() => logoutForm.current?.requestSubmit()}
        />
        <form ref={logoutForm} method="post" action="/admin/logout" hidden />
      </header>
      <nav id="admin-sections" aria-label="Admin sections" data-open={mobileOpen}>
        {groups.map((group) => (
          <section key={group.label}>
            <h2>{group.label}</h2>
            {group.items.map(([label, href, Icon]) => {
              const selected =
                path === href ||
                (href !== '/admin/' && path.startsWith(href + '/')) ||
                (label === 'Access' && path.startsWith('/admin/invitations')) ||
                (label === 'Deployments' && path.startsWith('/admin/builds/'));
              const hasNewVersion = label === 'Platform status' && !!newVersion;
              return (
                <Link
                  key={href}
                  href={href}
                  title={label}
                  aria-label={hasNewVersion ? `${label}, Void ${newVersion.version} is out` : label}
                  aria-current={selected ? 'page' : undefined}
                  onClick={() => openMenu(false)}
                >
                  <Icon aria-hidden="true" size={18} strokeWidth={selected ? 2 : 1.75} />
                  <span>{label}</span>
                  {hasNewVersion && (
                    <span className="void-new-version-mark" aria-hidden="true">
                      <CircleArrowUp size={17} />
                    </span>
                  )}
                  {label === 'Security' && !!securityChrome?.unseenBypasses && (
                    <Badge>{securityChrome.unseenBypasses}</Badge>
                  )}
                </Link>
              );
            })}
          </section>
        ))}
        <Button
          variant="quiet"
          className="void-collapse"
          size="small"
          icon={collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          iconOnly={collapsed}
          onClick={() => {
            isSideNavCollapsed = !collapsed;
            setCollapsed(!collapsed);
          }}
        >
          {collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        </Button>
      </nav>
      <main id="admin-content">
        <PageStack className="void-admin-content">
          {securityChrome?.banners.map((banner) => (
            <Notice
              key={banner.text}
              role="alert"
              status={banner.status}
              title={banner.text}
              endContent={<Link href={banner.href}>Open Security</Link>}
            />
          ))}
          {children}
        </PageStack>
      </main>
    </div>
  );
}
