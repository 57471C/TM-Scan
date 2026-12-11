/**
 * Opening zoom for the preview pane.
 * Portrait pages fit the pane width. Landscape pages with highlights open at 125%.
 * @param {boolean} portrait
 * @param {boolean} hasMatches
 */
export function initialPreviewZoom(portrait, hasMatches) {
  if (portrait) return 1;
  return hasMatches ? 1.25 : 1;
}
