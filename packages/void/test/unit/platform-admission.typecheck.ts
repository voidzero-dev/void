import { validatePlatformAdmissionPolicy } from '@void/platform';

// Callers validating a new policy can omit the previous settings.
validatePlatformAdmissionPolicy({ mode: 'restricted' }, [], null);
