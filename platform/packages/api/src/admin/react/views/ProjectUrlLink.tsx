/** @jsxImportSource react */

import { ArrowUpRight } from 'lucide-react';

export function ProjectUrlLink({ url }: { url: string }) {
  return (
    <a className="void-admin-url" href={url} title={url} target="_blank" rel="noopener noreferrer">
      <span>{url.replace(/^https:\/\//, '')}</span>
      <ArrowUpRight size={14} aria-hidden="true" />
    </a>
  );
}
