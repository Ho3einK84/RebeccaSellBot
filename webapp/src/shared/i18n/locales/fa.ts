import { coreFa } from './core-fa.js';
import { adminFa } from './admin-fa.js';

export const fa = {
  ...coreFa,
  admin: adminFa,
} as const;
