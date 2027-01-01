/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { useState } from 'react';
import { AdminEntityTypeahead } from './AdminEntityTypeahead.tsx';
import type { AdminEntitySuggestion } from './AdminEntityTypeahead.tsx';
import { SectionStack } from './SectionStack.tsx';

export function ProjectOwnerTransferSection({ projectId }: { projectId: string }) {
  const [selected, setSelected] = useState<AdminEntitySuggestion | null>(null);

  return (
    <SectionStack id="owner-transfer" className="void-admin-owner-transfer">
      <h2>Transfer Ownership</h2>
      <p>
        Transfer this project to an existing Void Platform user. You will review the ownership,
        plan, suspension, active-work, routing, and usage-counter changes before applying them.
      </p>
      <SectionStack
        as="form"
        className="void-admin-owner-transfer-form"
        method="post"
        action={`/admin/projects/${projectId}/owner/preview`}
      >
        <AdminEntityTypeahead label="New owner" selected={selected} onChange={setSelected} />
        <input type="hidden" name="userId" value={selected?.id ?? ''} />
        <Button type="submit" disabled={!selected} variant="primary">
          Preview Transfer
        </Button>
      </SectionStack>
    </SectionStack>
  );
}
