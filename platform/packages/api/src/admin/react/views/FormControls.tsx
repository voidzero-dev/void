/** @jsxImportSource react */

import { Checkbox, Field, NumberInput, Select, Textarea, TextField } from '@nkzw/design';
import { useResettableState } from '../use-resettable-state.ts';
import { SearchTypeahead } from './SearchTypeahead.tsx';
export function FormTextInput({
  label,
  name,
  initialValue = '',
  type = 'text',
  required = false,
  maxLength,
  placeholder,
  description,
  isReadOnly,
  autoComplete,
  width,
}: {
  label: string;
  name: string;
  initialValue?: string;
  type?: 'text' | 'password' | 'email' | 'url';
  required?: boolean;
  maxLength?: number;
  placeholder?: string;
  description?: string;
  isReadOnly?: boolean;
  autoComplete?: string;
  width?: number;
}) {
  const [value, setValue] = useResettableState(initialValue);
  return (
    <Field label={label} description={description}>
      {(control) => (
        <TextField
          {...control}
          name={name}
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
          type={type}
          required={required}
          maxLength={maxLength}
          placeholder={placeholder}
          readOnly={isReadOnly}
          autoComplete={autoComplete}
          style={{ width }}
        />
      )}
    </Field>
  );
}

export function FormTextArea({
  label,
  name,
  initialValue = '',
  required = false,
  placeholder,
  width,
}: {
  label: string;
  name: string;
  initialValue?: string;
  required?: boolean;
  placeholder?: string;
  width?: number;
}) {
  const [value, setValue] = useResettableState(initialValue);
  return (
    <Field label={label}>
      {(control) => (
        <Textarea
          {...control}
          autoGrow
          rows={1}
          name={name}
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
          required={required}
          placeholder={placeholder}
          style={{ width }}
        />
      )}
    </Field>
  );
}

type Choice = { value: string; label: string };
export function ChoiceField({
  label,
  name,
  options,
  value,
  onChange,
  width,
  hasSearch,
  id,
}: {
  label: string;
  name?: string;
  options: ReadonlyArray<Choice | string>;
  value: string;
  onChange: (value: string) => void;
  width?: number;
  hasSearch?: boolean;
  id?: string;
}) {
  const items = options.map((item) =>
    typeof item === 'string' ? { label: item, value: item } : item,
  );
  return (
    <div style={{ width, maxWidth: '100%' }}>
      <Field label={label} id={id}>
        {(control) =>
          hasSearch ? (
            <>
              <input type="hidden" name={name} value={value} />
              <SearchTypeahead
                label={label}
                id={control.id}
                selectionOnly
                initialValue={items.find((item) => item.value === value)?.label}
                suggestions={items.map((item) => ({ id: item.value, label: item.label }))}
                onChange={onChange}
                width={width}
              />
            </>
          ) : (
            <Select {...control} name={name} value={value} onChange={onChange}>
              {!items.some((item) => item.value === value) && (
                <option value="" disabled>
                  Choose…
                </option>
              )}
              {items.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </Select>
          )
        }
      </Field>
    </div>
  );
}

export function FormSelector({
  label,
  name,
  options,
  initialValue,
  width,
  hasSearch = false,
}: {
  label: string;
  name: string;
  options: Array<{ value: string; label: string }>;
  initialValue: string;
  width?: number;
  hasSearch?: boolean;
}) {
  const [value, setValue] = useResettableState(initialValue);
  return (
    <ChoiceField
      label={label}
      name={name}
      options={options}
      value={value}
      onChange={setValue}
      width={width}
      hasSearch={hasSearch}
    />
  );
}

export function FormCheckbox({
  label,
  name,
  submitValue,
  initialValue = false,
}: {
  label: string;
  name: string;
  submitValue: string;
  initialValue?: boolean;
}) {
  const [checked, setChecked] = useResettableState(initialValue);
  return (
    <Checkbox
      name={name}
      value={submitValue}
      label={label}
      checked={checked}
      onChange={setChecked}
    />
  );
}

export function FormNumberInput({
  label,
  name,
  width,
  initialValue = null,
  min = 1,
  max,
  required = false,
  units,
}: {
  label: string;
  name: string;
  width?: number;
  initialValue?: number | null;
  min?: number;
  max?: number;
  required?: boolean;
  /** Unit text shown at the end of the input, e.g. `minutes`. */
  units?: string;
}) {
  const [value, setValue] = useResettableState(initialValue === null ? '' : String(initialValue));
  return (
    <Field label={label}>
      {(control) => (
        <div className="void-number">
          <NumberInput
            {...control}
            name={name}
            value={value}
            required={required}
            signed={min < 0}
            onChange={(event) => {
              const input = event.currentTarget;
              setValue(input.value);
              const number = Number(input.value);
              input.setCustomValidity(
                input.value && number < min
                  ? 'Minimum: ' + min
                  : max !== undefined && number > max
                    ? 'Maximum: ' + max
                    : '',
              );
            }}
            style={{ width }}
          />
          {units && <span className="nkzw-hint">{units}</span>}
        </div>
      )}
    </Field>
  );
}
