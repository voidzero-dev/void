import { defineFlags } from 'void/flags';
import type { FlagDetails } from 'void/flags';

const checkout = defineFlags({ 'new-checkout': false, discounts: true });
const admin = defineFlags({ 'admin-layout': true });
const numeric = defineFlags({ 123: false, 'named-flag': true });

function register<T extends Record<string, boolean>>(defaults: T) {
  return defineFlags(defaults);
}
export const registered: Promise<boolean> = register({ active: true }).getBoolean('active');
// @ts-expect-error The generic factory retains the declared keys.
void register({ active: true }).getBoolean('other');
export function readBoolean<T extends boolean>(value: T): Promise<boolean> {
  return defineFlags({ active: value }).getBoolean('active');
}

export const enabled: Promise<boolean> = checkout.getBoolean('new-checkout', {
  user: { country: 'CA', cohort: [1, null, 'new'] },
});
export const discounted: Promise<boolean> = checkout.getBoolean('discounts');
export const numericFlag: Promise<boolean> = numeric.getBoolean('123');

// @ts-expect-error The key must be declared on the map.
void numeric.getBoolean('124');
// @ts-expect-error The key is declared on a different flag map.
void admin.getBoolean('new-checkout');
const typed = defineFlags({
  theme: 'dark',
  count: 3,
  options: { colors: ['red'], height: 20 },
  list: [1, 2],
  checkout: true,
});
export const theme: Promise<string> = typed.getValue('theme');
export const count: Promise<number> = typed.getValue('count');
export const options: Promise<{ colors: Array<string>; height: number }> =
  typed.getValue('options');
export const list: Promise<Array<number>> = typed.getValue('list');
export const details: Promise<FlagshipEvaluationDetails<string>> = typed.getDetails('theme');
export const numericValue: Promise<boolean> = numeric.getValue('123');
// @ts-expect-error Only Boolean flags can use getBoolean.
void typed.getBoolean('theme');
// @ts-expect-error Unknown flag.
void typed.getDetails('unknown');
// @ts-expect-error JSON defaults cannot contain functions.
void defineFlags({ options: { render: () => true } });
// @ts-expect-error A top-level null has no flag type.
void defineFlags({ test: null });

interface LayoutFlag {
  columns: number;
  labels?: Array<string>;
}
const layout: LayoutFlag = { columns: 1 };
export const layoutDetails: Promise<FlagDetails<LayoutFlag>> = defineFlags({ layout }).getDetails(
  'layout',
);
