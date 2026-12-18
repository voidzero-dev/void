import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { CircleUserRound, LogOut } from 'lucide-react';
import { useRef } from 'react';
import logoDark from '../assets/logos/void-dark.svg';
import logoLight from '../assets/logos/void-light.svg';

type AppHeaderProps = Readonly<{
  accountMenuLabel: string;
}>;

export default function AppHeader({ accountMenuLabel }: AppHeaderProps) {
  const logoutForm = useRef<HTMLFormElement>(null);
  return (
    <header className="wrapper dashboard-header">
      <div className="dashboard-brand">
        <a className="dashboard-brand-link" href="/">
          <div className="dashboard-brand-spacer" />
          <picture>
            <source media="(prefers-color-scheme: dark)" srcSet={logoLight} />
            <img alt="Void" className="dashboard-logo" src={logoDark} />
          </picture>
        </a>
      </div>

      <div className="dashboard-account">
        <DropdownMenu
          alignment="end"
          button={{
            label: accountMenuLabel,
            variant: 'ghost',
            tooltip: accountMenuLabel,
            icon: <CircleUserRound aria-hidden="true" className="dashboard-account-icon" />,
          }}
          hasChevron={false}
          items={[
            {
              label: 'Logout',
              icon: <LogOut aria-hidden="true" className="dashboard-account-icon" />,
              onClick: () => logoutForm.current?.requestSubmit(),
            },
          ]}
        />
        {/* Menu items can't be form buttons, so the item submits this form. Logout is a POST so
            another site can't sign someone out with a link. */}
        <form ref={logoutForm} method="post" action="/logout" hidden />
      </div>
    </header>
  );
}
