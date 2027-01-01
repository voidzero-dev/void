/** @jsxImportSource react */

import { Box } from '@nkzw/design';
import { Link } from '@void/react';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { SectionStack } from './SectionStack.tsx';

export function AdminCard({
  title,
  titleId,
  headingLevel = 2,
  titleIcon,
  description,
  href,
  headerAccessory,
  children,
  footer,
}: {
  title: string;
  titleId?: string;
  headingLevel?: 2 | 3;
  titleIcon?: ReactNode;
  description?: ReactNode;
  href?: string;
  headerAccessory?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const content = (
    <Box className="void-admin-card">
      <header className="void-admin-card-title">
        <Heading id={titleId} className="void-admin-card-label">
          {titleIcon}
          {title}
        </Heading>
        {headerAccessory}
        {href && <ChevronRight className="void-admin-card-arrow" size={17} aria-hidden="true" />}
      </header>
      {((description !== undefined && description !== null) ||
        (children !== undefined && children !== null)) && (
        <SectionStack as="div" className="void-admin-card-content">
          {description !== undefined && description !== null && <p>{description}</p>}
          {children}
        </SectionStack>
      )}
      {footer !== undefined && footer !== null && (
        <footer className="void-admin-card-footer">{footer}</footer>
      )}
    </Box>
  );
  return href ? (
    <Link className="void-card-link" aria-label={title} href={href}>
      {content}
    </Link>
  ) : (
    content
  );
}
