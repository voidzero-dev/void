/** @jsxImportSource react */

import { Disclosure } from '@nkzw/design';
import type { DeployManifest } from '../../../types.ts';
import { AdminCard } from './AdminCard.tsx';
import { AdminTable } from './AdminTable.tsx';
import { CodeBlock } from './CodeBlock.tsx';

export function DeploymentManifestCard({
  manifest,
  manifestJson,
}: {
  manifest: Pick<DeployManifest, 'bindings' | 'migrations' | 'schedules'>;
  manifestJson: string;
}) {
  return (
    <AdminCard title="Manifest">
      <AdminTable>
        <tbody>
          {manifest.bindings &&
            Object.entries(manifest.bindings).map(([type, value]) =>
              Array.isArray(value) && value.length > 0 ? (
                <tr key={type}>
                  <th>{type.toUpperCase()}</th>
                  <td>
                    {value
                      .map((entry) => (typeof entry === 'string' ? entry : entry.name))
                      .map((name, index) => (
                        <span key={name}>
                          {index > 0 && ', '}
                          <code>{name}</code>
                        </span>
                      ))}
                  </td>
                </tr>
              ) : value === true ? (
                <tr key={type}>
                  <th>{type === 'flagship' ? 'Feature flags' : type.toUpperCase()}</th>
                  <td>enabled</td>
                </tr>
              ) : null,
            )}
          {manifest.migrations && (
            <tr>
              <th>Migrations</th>
              <td>
                {manifest.migrations.dialect} — {manifest.migrations.pending} pending
              </td>
            </tr>
          )}
          {manifest.schedules && manifest.schedules.length > 0 && (
            <tr>
              <th>Schedules</th>
              <td>
                {manifest.schedules.map((schedule, index) => (
                  <span key={schedule.name}>
                    {index > 0 && ', '}
                    {schedule.name}: {schedule.cron}
                  </span>
                ))}
              </td>
            </tr>
          )}
        </tbody>
      </AdminTable>
      <Disclosure title="Raw JSON" caret="start" className="void-admin-disclosure">
        <CodeBlock code={manifestJson} language="json" />
      </Disclosure>
    </AdminCard>
  );
}
