/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { useState } from 'react';
import { useRequest, useView } from 'react-fate';
import { BindingsView, bindingsRequest } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminCard } from './AdminCard.tsx';
import { AdminEntityTypeahead } from './AdminEntityTypeahead.tsx';
import type { AdminEntitySuggestion } from './AdminEntityTypeahead.tsx';
import { ChoiceField, FormTextInput } from './FormControls.tsx';
import { Layout } from './Layout.tsx';
import { PageStack } from './PageStack.tsx';
import { SectionStack } from './SectionStack.tsx';

export function BindingsPage({ path, platformName, username }: AdminPageProps) {
  const { bindings } = useRequest(bindingsRequest(path));
  const data = useView(BindingsView, bindings);
  const [project, setProject] = useState<AdminEntitySuggestion | null>(null);
  const [resourceId, setResourceId] = useState('');
  if (!data) {
    throw new Error('Project bindings are unavailable.');
  }
  const { enabled, configured, resources, grants } = data;
  const resource = resources.find((item) => item.id === resourceId);
  return (
    <Layout title="Project bindings" platformName={platformName} username={username}>
      <PageStack maxWidth={800}>
        <h1>Project bindings</h1>
        <AdminCard title="Platform access">
          {!configured ? (
            <p>
              To approve services or Secrets Store entries, run{' '}
              <code>void platform upgrade &lt;installation&gt; --bindings bindings.json</code> on
              the machine that manages this platform.
            </p>
          ) : (
            <>
              <p>
                Only production deployments can use approved resources. Previews never receive them.
              </p>
              <form
                method="post"
                action={enabled ? '/admin/bindings/disable' : '/admin/bindings/enable'}
                data-confirm={
                  enabled
                    ? 'Disable bindings and revoke all grants? You will need to grant access again and redeploy each project.'
                    : undefined
                }
              >
                {enabled ? (
                  <Button type="submit" variant="quiet" tone="danger" size="small">
                    Disable and revoke all
                  </Button>
                ) : (
                  <Button type="submit" variant="primary">
                    Enable project bindings
                  </Button>
                )}
              </form>
            </>
          )}
        </AdminCard>
        {enabled && (
          <AdminCard
            title="Grant access"
            description="The next production deployment gets the binding. Anyone who can deploy to this project can use it."
          >
            <form
              method="post"
              action="/admin/bindings/grant"
              data-confirm={
                resource?.kind === 'secret'
                  ? 'Allow this project to read the secret value? Revoking access cannot erase copies.'
                  : undefined
              }
            >
              <SectionStack>
                <AdminEntityTypeahead
                  kind="projects"
                  label="Project"
                  selected={project}
                  onChange={setProject}
                />
                <input type="hidden" name="projectId" value={project?.id ?? ''} />
                <ChoiceField
                  label="Approved resource"
                  name="resourceId"
                  value={resourceId}
                  onChange={setResourceId}
                  options={resources.map((item) => ({
                    value: item.id,
                    label: item.name + ' · ' + (item.kind === 'service' ? 'Service' : 'Secret'),
                  }))}
                  width={320}
                  hasSearch={resources.length > 8}
                />
                {resource?.kind === 'secret' && (
                  <p role="alert">
                    The app can read and copy the secret value. To keep credentials private, grant a
                    service that performs the operation instead.
                  </p>
                )}
                <FormTextInput
                  label="Binding name"
                  name="alias"
                  placeholder="REPOSITORY"
                  description="Use uppercase letters, digits and underscores. Start with a letter."
                  maxLength={63}
                  required
                  width={320}
                />
                <Button type="submit" disabled={!project || !resource} variant="primary">
                  Grant access
                </Button>
              </SectionStack>
            </form>
          </AdminCard>
        )}
        {enabled && (
          <AdminCard
            title="Project grants"
            description="Revoking a grant blocks future calls on every deployment, including rollbacks."
          >
            {grants.length === 0 && <p>No projects have access.</p>}
            {grants.map((grant) => (
              <form
                key={grant.id}
                className="void-admin-team-add"
                action="/admin/bindings/revoke"
                method="post"
                data-confirm={`Revoke ${grant.alias} on all deployments of this project?`}
              >
                <input type="hidden" name="grantId" value={grant.id} />
                {grant.projectName ? (
                  <a href={`/admin/projects/${grant.projectId}`}>{grant.projectName}</a>
                ) : (
                  <span>{grant.projectId} · Ownership ended</span>
                )}
                <span>
                  <code>{grant.alias}</code> ·{' '}
                  {resources.find((item) => item.id === grant.resourceId)?.name ??
                    'Resource removed'}
                </span>
                <Button type="submit" variant="quiet" tone="danger" size="small">
                  Revoke
                </Button>
              </form>
            ))}
          </AdminCard>
        )}
      </PageStack>
    </Layout>
  );
}
