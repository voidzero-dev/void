import { defineFlags } from 'void/flags';

const checkout = defineFlags({ 'new-checkout': false, discounts: true });
const admin = defineFlags({ 'admin-layout': true });
const numeric = defineFlags({ 123: false, 'named-flag': true });

export const enabled: Promise<boolean> = checkout.getBoolean('new-checkout', {
  user: { country: 'CA', cohort: [1, null, 'new'] },
});
export const discounted: Promise<boolean> = checkout.getBoolean('discounts');
export const numericFlag: Promise<boolean> = numeric.getBoolean('123');

// @ts-expect-error The key must be declared on the map.
void numeric.getBoolean('124');
// @ts-expect-error The key is declared on a different flag map.
void admin.getBoolean('new-checkout');
// @ts-expect-error The fallback must be Boolean.
void defineFlags({ checkout: 'off' });
