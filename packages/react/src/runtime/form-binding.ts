import { useState, useSyncExternalStore } from 'react';
import { cloneFormValue, createFormController } from 'void/pages-client';
import type { FormController, FormSnapshot } from 'void/pages-client';

type FormBinding = {
  controller: FormController;
  snapshot: FormSnapshot;
  data: Record<string, unknown>;
  /** The data as of the latest edit, which a render may not show yet. */
  readData: () => Record<string, unknown>;
  setData: (field: string, value: unknown) => void;
};

/** Keep a form's data in React state and render its controller's snapshot. */
export function useFormController(
  defaults: Record<string, unknown>,
  pageErrors?: Readonly<Record<string, string>> | null,
): FormBinding {
  const [data, setDataState] = useState(() => cloneFormValue(defaults));
  const [binding] = useState(() => {
    // Edits and submits in one event read the data before React renders it.
    let latest = data;
    const writeData = (next: Record<string, unknown>) => {
      latest = next;
      setDataState(next);
    };
    const controller = createFormController({
      defaults,
      pageErrors,
      data: {
        read: () => latest,
        write: (values, replace) => writeData(replace ? values : { ...latest, ...values }),
      },
    });
    return {
      controller,
      readData: () => latest,
      setData(field: string, value: unknown) {
        writeData({ ...latest, [field]: value });
        controller.dataChanged();
      },
    };
  });
  const { controller } = binding;
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  return { ...binding, snapshot, data };
}
