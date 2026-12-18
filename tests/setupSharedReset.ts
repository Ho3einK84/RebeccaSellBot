import { afterEach, beforeEach } from 'vitest';
import { resetActionCooldowns } from '../src/telegram/middleware/actionCooldown.js';
import { resetRateLimits } from '../src/telegram/middleware/rateLimit.js';
import { resetUiRegistriesForTests } from '../src/telegram/ui.js';

function resetSharedTelegramRegistries(): void {
  resetUiRegistriesForTests();
  resetActionCooldowns();
  resetRateLimits();
}

beforeEach(resetSharedTelegramRegistries);
afterEach(resetSharedTelegramRegistries);
