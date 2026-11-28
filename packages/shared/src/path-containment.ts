import { isAbsolute, relative } from "node:path";

/** True when candidate is root or a path under it. A sibling that only shares a prefix is not. */
export function pathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}
