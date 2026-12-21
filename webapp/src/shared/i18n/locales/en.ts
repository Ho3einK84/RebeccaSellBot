import type { DeepPartial, TranslationSchema } from '../types.js';
import { coreEn } from './core-en.js';
import { adminEn } from './admin-en.js';

export const en: DeepPartial<TranslationSchema> = {
  ...coreEn,
  admin: adminEn,
};
