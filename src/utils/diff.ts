/**
 * Builds a "field: old → new" summary for fields that changed between two
 * flat records. Used to populate security_log.details on update events.
 */
export function summariseChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fields: string[],
): string | null {
  const changes: string[] = [];
  for (const field of fields) {
    const oldValue = before[field];
    const newValue = after[field];
    if (oldValue !== newValue) {
      changes.push(`${field}: ${formatValue(oldValue)} → ${formatValue(newValue)}`);
    }
  }
  return changes.length > 0 ? changes.join('; ') : null;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '(none)';
  return String(value);
}

/**
 * Describes membership changes between two id lists — used for an app's
 * restricted-access user list, where the scalar field diff above can't see
 * the change: "access granted: alice, bob; access revoked: carol".
 */
export function summariseAccessChanges(
  before: number[],
  after: number[],
  nameOf: (id: number) => string,
): string | null {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const granted = [...afterSet].filter((id) => !beforeSet.has(id)).map(nameOf).sort();
  const revoked = [...beforeSet].filter((id) => !afterSet.has(id)).map(nameOf).sort();
  const parts: string[] = [];
  if (granted.length > 0) parts.push(`access granted: ${granted.join(', ')}`);
  if (revoked.length > 0) parts.push(`access revoked: ${revoked.join(', ')}`);
  return parts.length > 0 ? parts.join('; ') : null;
}
