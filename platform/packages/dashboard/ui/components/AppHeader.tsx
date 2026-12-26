import { Button, DropdownMenu } from '@nkzw/design';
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
          label={accountMenuLabel}
          align="end"
          trigger={
            <Button variant="quiet" icon={<CircleUserRound className="dashboard-account-icon" />}>
              {accountMenuLabel}
            </Button>
          }
          items={[
            {
              label: 'Logout',
              value: 'logout',
              icon: <LogOut className="dashboard-account-icon" />,
            },
          ]}
          action={() => logoutForm.current?.requestSubmit()}
        />
        {/* Menu items can't be form buttons, so the item submits this form. Logout is a POST so
            another site can't sign someone out with a link. */}
        <form ref={logoutForm} method="post" action="/logout" hidden />
      </div>
    </header>
  );
}
