// Tabs between a project's pages.
const TABS = [
  { id: 'security', label: 'Security' },
  { id: 'analytics', label: 'Analytics' },
] as const;

export type ProjectTab = (typeof TABS)[number]['id'];

export default function ProjectNav({ slug, current }: { slug: string; current: ProjectTab }) {
  return (
    <nav className="project-nav" aria-label="Project">
      {TABS.map((tab) => (
        <a
          key={tab.id}
          href={`/projects/${encodeURIComponent(slug)}/${tab.id}`}
          aria-current={tab.id === current ? 'page' : undefined}
        >
          {tab.label}
        </a>
      ))}
    </nav>
  );
}
