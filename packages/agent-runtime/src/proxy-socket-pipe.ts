import type { Socket } from "node:net";

/** Copy bytes both ways and close the other side when either socket ends. */
export function pipeSockets(left: Socket, right: Socket): void {
  const closeBoth = () => {
    left.destroy();
    right.destroy();
  };
  left.once("error", closeBoth);
  right.once("error", closeBoth);
  left.once("close", () => right.destroy());
  right.once("close", () => left.destroy());
  left.pipe(right);
  right.pipe(left);
}
