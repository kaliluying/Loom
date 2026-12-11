/** Manual zoom bounds for the transcript image lightbox (50% to 400%). */
export const LIGHTBOX_MIN_ZOOM = 0.5;
export const LIGHTBOX_MAX_ZOOM = 4;
export const LIGHTBOX_ZOOM_STEP = 1.25;

export type LightboxDimensions = {
  width: number;
  height: number;
};

/** Clamp manual lightbox zoom within the supported 50%–400% range. */
export function clampLightboxZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(LIGHTBOX_MAX_ZOOM, Math.max(LIGHTBOX_MIN_ZOOM, value));
}

/** Step lightbox zoom in or out while staying within the 50%–400% bounds. */
export function stepLightboxZoom(
  current: number,
  direction: "in" | "out",
): number {
  const safeCurrent = Number.isFinite(current) && current > 0 ? current : 1;
  const next =
    direction === "in"
      ? safeCurrent * LIGHTBOX_ZOOM_STEP
      : safeCurrent / LIGHTBOX_ZOOM_STEP;
  return clampLightboxZoom(next);
}

/** Compute the fit-to-viewport scale factor, never upscaling past 100%. */
export function computeFitZoom(
  natural: LightboxDimensions | null,
  viewport: LightboxDimensions,
): number {
  if (
    !natural ||
    natural.width <= 0 ||
    natural.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return 1;
  }
  return Math.min(
    1,
    viewport.width / natural.width,
    viewport.height / natural.height,
  );
}

/** Only allow anchor download attributes for local data/blob URLs. */
export function isSafeLightboxDownloadSrc(src: string): boolean {
  return /^(?:data:image\/|blob:)/i.test(src);
}
