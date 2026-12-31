type BranchMessage = { id: string; parentId?: string | null; at: number };

export function branchLeafFrom(messages: readonly BranchMessage[], messageId: string): string {
  const newestChild = new Map<string, BranchMessage>();
  for (const message of messages) {
    if (typeof message.parentId !== "string") continue;
    const previous = newestChild.get(message.parentId);
    if (!previous || message.at >= previous.at) newestChild.set(message.parentId, message);
  }
  let leaf = messageId;
  const seen = new Set([leaf]);
  for (let child = newestChild.get(leaf); child && !seen.has(child.id); child = newestChild.get(leaf)) {
    leaf = child.id;
    seen.add(leaf);
  }
  return leaf;
}

/** Returns the selected leaf's ancestors in conversation order, retaining the input message objects.
 * Missing ancestors stop the path; a missing leaf returns an empty path. */
export function branchPath<T extends Pick<BranchMessage, "id" | "parentId">>(messages: readonly T[], leafId: string | null | undefined): T[] {
  const path: T[] = [];
  let parent = leafId;
  for (let i = messages.length - 1; i >= 0 && parent; i--) {
    const message = messages[i]!;
    if (message.id !== parent) continue;
    path.push(message);
    parent = message.parentId;
  }
  if (parent && path.length && messages.some((message) => message.id === parent)) {
    const byId = new Map<string, T>();
    for (const message of messages) byId.set(message.id, message);
    for (const message of path) byId.delete(message.id);
    for (let message = byId.get(parent); message; message = message.parentId ? byId.get(message.parentId) : undefined) {
      byId.delete(message.id);
      path.push(message);
    }
  }
  return path.reverse();
}
