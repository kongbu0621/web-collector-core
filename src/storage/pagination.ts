export interface PageOrigin { id: string; finalKey: string }
export interface PaginationEdge extends PageOrigin { target: string }

// Queue membership says nothing about ancestry. An existing seed, a detail
// link or a different listing can already own the job for the next URL.
export class Pagination {
  private readonly next = new Map<string, Set<string>>();

  closesLoop({ id, finalKey, target }: PaginationEdge): boolean {
    // A new edge closes a cycle exactly when its target leads back to its
    // origin. Follow only accepted pagination, never ordinary detail links.
    const pending = [target], seen = new Set<string>();
    while (pending.length) {
      const key = pending.pop()!;
      if (key === id || key === finalKey) return true;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const child of this.next.get(key) ?? []) pending.push(child);
    }
    return false;
  }

  add({ id, finalKey, target }: PaginationEdge): void {
    // A redirect destination can be shared by several requests.
    for (const key of new Set([id, finalKey])) {
      let children = this.next.get(key);
      if (!children) this.next.set(key, children = new Set());
      children.add(target);
    }
  }
}
