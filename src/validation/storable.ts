// The raw body is stored as jsonb and hashed with JSON.stringify, so before anything recurses into it the body
// must be shallow enough not to exhaust the stack, and every string and key must be one PostgreSQL accepts:
// no U+0000 and no unpaired UTF-16 surrogate.
export const MAX_JSON_DEPTH = 64;

export interface StorableProblem {
  path: string;
  message: string;
}

const pointer = (key: string) => key.replaceAll('~', '~0').replaceAll('/', '~1');

function badText(text: string): string | null {
  if (text.includes('\0')) return 'must not contain the NUL character (U+0000)';
  if (!text.isWellFormed()) return 'must not contain an unpaired UTF-16 surrogate';
  return null;
}

/** The first thing PostgreSQL or the stack couldn't take, found without recursion; null when the body is fine. */
export function storableProblem(value: unknown): StorableProblem | null {
  const stack: { value: unknown; path: string; depth: number }[] = [{ value, path: '', depth: 0 }];
  while (stack.length > 0) {
    const { value: item, path, depth } = stack.pop()!;
    if (typeof item === 'string') {
      const message = badText(item);
      if (message) return { path, message };
      continue;
    }
    if (typeof item !== 'object' || item === null) continue;
    if (depth >= MAX_JSON_DEPTH) return { path, message: `must not nest more than ${MAX_JSON_DEPTH} levels deep` };
    for (const [key, child] of Object.entries(item)) {
      const childPath = `${path}/${pointer(key)}`;
      const message = badText(key);
      if (message) return { path: childPath, message: `key ${message}` };
      stack.push({ value: child, path: childPath, depth: depth + 1 });
    }
  }
  return null;
}

/** Whether the value nests deeper than MAX_JSON_DEPTH, found without recursion. */
export function tooDeep(value: unknown): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [item, depth] = stack.pop()!;
    if (typeof item !== 'object' || item === null) continue;
    if (depth >= MAX_JSON_DEPTH) return true;
    for (const child of Object.values(item)) stack.push([child, depth + 1]);
  }
  return false;
}
