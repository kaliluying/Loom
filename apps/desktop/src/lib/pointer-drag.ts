/** True once pointer travel passes a circular threshold. */
export function pointerDragShouldArm(dx: number, dy: number, thresholdPx: number): boolean {
  return dx * dx + dy * dy > thresholdPx * thresholdPx;
}
