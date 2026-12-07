// Project lookups shared by the project pages (`pages/projects/[slug]/*`).
import type { Context } from 'hono';
import { apiClient, getApiErrorMessage, readApiJson } from './api.ts';
import type { ProjectListItem } from './api.ts';

export type ProjectRef = Readonly<{
  id: string;
  role: ProjectListItem['role'];
  /** The saved analytics setting, so the analytics page can show its switch without the analytics read. */
  analyticsEnabled: boolean;
}>;

/** The signed-in user's project with this slug, or `null` when they are not a member. */
export async function findProject(context: Context, slug: string): Promise<ProjectRef | null> {
  const response = await apiClient(context).projects.$get();
  if (!response.ok) {
    throw new Error(await getApiErrorMessage(response));
  }
  const projects = (await readApiJson<ReadonlyArray<ProjectListItem>>(response)) ?? [];
  const project = projects.find((item) => item.slug === slug);
  return project
    ? {
        id: project.id,
        role: project.role,
        // The column defaults to on; a list without it means on.
        analyticsEnabled: project.analytics_enabled !== false,
      }
    : null;
}

/** A project id as the API writes it: 1 to 64 of `A-Z a-z 0-9 _ -`. */
const PROJECT_ID_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
export function isProjectId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 64 &&
    Array.from(value).every((char) => PROJECT_ID_CHARS.includes(char))
  );
}

/** Owners and project admins hold the API's `settings` capability. */
export function canChangeSettings(role: ProjectListItem['role']): boolean {
  return role === 'owner' || role === 'admin';
}
