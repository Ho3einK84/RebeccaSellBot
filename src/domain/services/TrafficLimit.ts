/**
 * Traffic limit normalization helper aligned with upstream Rebecca Panel semantics:
 *
 *   limited := DataLimit != nil && *DataLimit > 0 && used >= limit
 *
 * Therefore:
 *  - absent (undefined due to omitempty), null, 0, or <= 0 => null (Unlimited)
 *  - positive integers (> 0) => byte count (Limited)
 *  - NaN / unparseable non-numbers => undefined (Unknown)
 */
export function normalizeDataLimit(value: unknown): number | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === 'bigint') {
    if (value <= 0n) return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : undefined;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    if (value <= 0) return null;
    return Math.floor(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return undefined;
    if (num <= 0) return null;
    return Math.floor(num);
  }
  return undefined;
}
