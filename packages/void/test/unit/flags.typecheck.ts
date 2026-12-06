import { defineFlags } from 'void/flags';

const checkout = defineFlags({ 'new-checkout': false, discounts: true });
const admin = defineFlags({ 'admin-layout': true });

export const enabled: Promise<boolean> = checkout.getBoolean('new-checkout', {
  user: { country: 'CA', cohort: [1, null, 'new'] },
});
export const discounted: Promise<boolean> = checkout.getBoolean('discounts');

// @ts-expect-error The key is declared on a different flag map.
void admin.getBoolean('new-checkout');
// @ts-expect-error The fallback must be Boolean.
void defineFlags({ checkout: 'off' });
