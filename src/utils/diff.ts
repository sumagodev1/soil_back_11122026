/**
 * Returns only the fields that changed, as { oldValues, newValues } for the audit log.
 * Dates are compared by value.
 */
export function diff<T extends Record<string, unknown>>(
  before: T,
  patch: Partial<T>,
): { oldValues: Partial<T>; newValues: Partial<T>; changed: boolean } {
  const oldValues: Partial<T> = {};
  const newValues: Partial<T> = {};
  for (const key of Object.keys(patch) as (keyof T)[]) {
    const a = before[key];
    const b = patch[key];
    if (b === undefined) continue;
    const same = a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;
    if (!same) {
      oldValues[key] = a;
      newValues[key] = b as T[keyof T];
    }
  }
  return { oldValues, newValues, changed: Object.keys(newValues).length > 0 };
}
