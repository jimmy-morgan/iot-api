import type { JsonSchema } from './ajv.js';

type Node = Record<string, unknown>;

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolvePointer(root: Node, ref: string): unknown {
  return ref
    .slice(2)
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => decodeURIComponent(segment).replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce<unknown>((node, segment) => (isNode(node) ? node[segment] : undefined), root);
}

// Replaces a local `$ref` with a private copy of its target, so widening never leaks into
// other fields that share the same definition.
function inlineRef(root: Node, node: Node, where: string): Node {
  const seen = new Set<string>();
  let current = node;
  while ('$ref' in current) {
    const ref = current.$ref;
    if (typeof ref !== 'string' || !ref.startsWith('#')) throw new Error(`${where}: external $ref is not supported`);
    if (Object.keys(current).length > 1) throw new Error(`${where}: $ref with sibling keywords is not supported`);
    if (seen.has(ref)) throw new Error(`${where}: circular $ref ${ref}`);
    seen.add(ref);
    const target = ref === '#' ? root : ref.startsWith('#/') ? resolvePointer(root, ref) : undefined;
    if (!isNode(target)) throw new Error(`${where}: unresolvable $ref ${ref}`);
    if ('$id' in target) throw new Error(`${where}: $ref target carries $id`);
    current = target;
  }
  return current === node ? node : structuredClone(current);
}

function widenType(node: Node, where: string): void {
  if ('allOf' in node || 'anyOf' in node || 'oneOf' in node) throw new Error(`${where}: unsupported composition`);
  const { type } = node;
  if (type === 'number') return;
  if (type === 'integer') {
    node.type = 'number';
    return;
  }
  if (Array.isArray(type) && type.includes('number')) return;
  if (Array.isArray(type) && type.includes('integer')) {
    node.type = type.map((member) => (member === 'integer' ? 'number' : member));
    return;
  }
  throw new Error(`${where}: type ${JSON.stringify(type)} cannot be widened to number`);
}

function isNullBranch(branch: unknown): boolean {
  return isNode(branch) && Object.keys(branch).length === 1 && branch.type === 'null';
}

function widenTarget(root: Node, node: Node, where: string): void {
  if ('allOf' in node) throw new Error(`${where}: allOf is not supported`);
  const unionKey = 'anyOf' in node ? 'anyOf' : 'oneOf' in node ? 'oneOf' : undefined;
  if (!unionKey) {
    widenType(node, where);
    return;
  }
  const branches = node[unionKey];
  const nullIndex = Array.isArray(branches) ? branches.findIndex(isNullBranch) : -1;
  if (!Array.isArray(branches) || branches.length !== 2 || nullIndex === -1 || ('anyOf' in node && 'oneOf' in node)) {
    throw new Error(`${where}: only a nullable ${unionKey} union is supported`);
  }
  const valueIndex = 1 - nullIndex;
  const valueBranch = branches[valueIndex];
  if (!isNode(valueBranch)) throw new Error(`${where}: invalid ${unionKey} branch`);
  const inlined = inlineRef(root, valueBranch, where);
  widenType(inlined, where);
  branches[valueIndex] = inlined;
}

/** Returns a copy of `schema` in which the integer field at `path` (via `properties`) accepts any number. */
export function widenToNumber(schema: JsonSchema, path: readonly string[]): JsonSchema {
  const root = structuredClone(schema) as Node;
  const where = `widenToNumber(${path.join('.')})`;
  let node = inlineRef(root, root, where);
  for (const segment of path) {
    const properties = node.properties;
    const child = isNode(properties) ? properties[segment] : undefined;
    if (!isNode(properties) || !isNode(child)) throw new Error(`${where}: missing segment "${segment}"`);
    node = inlineRef(root, child, where);
    properties[segment] = node;
  }
  widenTarget(root, node, where);
  return root;
}
