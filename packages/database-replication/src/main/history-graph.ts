/** 检查点只截断载荷回放，不截断前驱和撤销关系。非递归遍历避免长历史耗尽调用栈。 */
export function historyGraphComplete<T extends object>(
  versions: Iterable<T>,
  edges: (row: T) => readonly (T | null | undefined)[]
): boolean {
  const checked = new Set<T>();
  const active = new Set<T>();
  for (const version of versions) {
    if (checked.has(version)) continue;
    const stack: { row: T; exit: boolean }[] = [{ row: version, exit: false }];
    while (stack.length) {
      const { row, exit } = stack[stack.length - 1];
      stack.pop();
      if (checked.has(row)) continue;
      if (exit) {
        active.delete(row);
        checked.add(row);
        continue;
      }
      if (active.has(row)) return false;
      active.add(row);
      stack.push({ row, exit: true });
      for (const edge of edges(row)) {
        if (edge === undefined) return false;
        if (edge !== null) stack.push({ row: edge, exit: false });
      }
    }
  }
  return true;
}
