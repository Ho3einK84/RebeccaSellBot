import { COHESION } from '@/shared/components/liquid-glass/engine.js';

/**
 * Disable cross-button SDF metaball cohesion globally (documented runtime toggle in `engine.ts`).
 * `cohere()` measures 2D screen-space overlap across all visible `GlassButton` hosts regardless of
 * stacking context / `z-index`, which causes a button inside a portaled modal (`CheckoutModal`)
 * to carve a notch when positioned over a background page `GlassButton` (e.g. Custom Volume CTA).
 */
COHESION.on = false;

export { GlassButton } from '@/shared/components/liquid-glass/glass-button.js';
export { GlassActionButton } from '@/shared/components/liquid-glass/glass-action-button.js';
export {
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
} from '@/shared/components/liquid-glass/glass-button-group.js';
export { GlassLens } from '@/shared/components/liquid-glass/glass-lens.js';
export { GlassSlideToConfirm } from '@/shared/components/liquid-glass/glass-slide-to-confirm.js';
export { GlassToaster, createToaster } from '@/shared/components/liquid-glass/glass-toast.js';
