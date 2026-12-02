/** Account for a plain-data graph before V8 allocates its serialization buffer outside the worker heap.
 * The report is consumed as JSON, where each occurrence is written in full. Snapshots preserve object identity.
 */
export function fitsBridgeOutput(value: unknown, budget: number, preserveReferences: boolean): boolean {
  const seen = preserveReferences ? new WeakSet<object>() : undefined;
  function visit(item: unknown, depth: number): boolean {
    budget -= 16;
    if (budget < 0 || depth > 256) return false;
    if (typeof item === "string") {
      budget -= 2 * item.length;
      return budget >= 0;
    }
    if (item == null || typeof item === "boolean" || typeof item === "number") return true;
    if (typeof item !== "object") return false;
    if (seen?.has(item)) return true;
    seen?.add(item);
    if (Array.isArray(item)) {
      for (const child of item) if (!visit(child, depth + 1)) return false;
      return true;
    }
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== null && prototype !== Object.prototype) return false;
    for (const key of Object.keys(item)) {
      budget -= 8 + 2 * key.length;
      if (!visit((item as Record<string, unknown>)[key], depth + 1)) return false;
    }
    return true;
  }
  return visit(value, 0);
}
