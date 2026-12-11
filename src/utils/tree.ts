/**
 * True when making `newParentId` the parent of `id` would create a loop
 * (the new parent is the node itself or one of its descendants).
 * `parentOf` maps every node id to its current parent id.
 */
export function wouldCreateCycle(parentOf: Map<string, string | null>, id: string, newParentId: string | null): boolean {
  let cursor = newParentId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === id) return true;
    if (seen.has(cursor)) return true; // existing corrupt loop - refuse
    seen.add(cursor);
    cursor = parentOf.get(cursor) ?? null;
  }
  return false;
}

/** Generic parent/child tree assembly (any depth). Items whose parent is missing are dropped. */
export function toTree<T extends { id: string; parentId: string | null }>(items: T[]): (T & { children: (T & { children: unknown[] })[] })[] {
  type Node = T & { children: Node[] };
  const nodes = new Map<string, Node>(items.map((i) => [i.id, { ...i, children: [] as Node[] }]));
  const roots: Node[] = [];
  for (const node of nodes.values()) {
    if (node.parentId === null) roots.push(node);
    else nodes.get(node.parentId)?.children.push(node);
  }
  return roots as never;
}
