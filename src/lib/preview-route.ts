/**
 * Shared preview URL construction. The route picker and both preview frames
 * must resolve a selected route to the same URL, so this is the one place that
 * appends a project route to a preview base.
 */

export function appendPreviewRoute(base: string | null | undefined, route: string | undefined): string | null {
  const cleanBase = (base || "").replace(/\/$/, "");
  if (!cleanBase) return null;
  const path = route && route !== "/" ? (route.startsWith("/") ? route : `/${route}`) : "/";
  /**
   * The root keeps its trailing slash. Without it, a relative `style.css`
   * resolves to `/api/preview/style.css` instead of `/api/preview/{id}/style.css`.
   */
  return `${cleanBase}${path}`;
}
