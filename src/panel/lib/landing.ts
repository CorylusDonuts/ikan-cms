// Pure landing resolver and route capability helpers (no runes, no DOM).
// See PLUGIN_SYSTEM.md §8.3.
import type { PanelPluginManifest, SessionInfo } from '../../types.ts';
import { canViewRoles, canViewUsers, visibleNav } from './capabilities.ts';
import type { PanelRouteName } from './router.ts';

/** True when the session can load the plugin manifest (panel + non-empty user). */
export function canLoadPlugins(session: SessionInfo | null | undefined): boolean {
  return (
    session !== null &&
    session !== undefined &&
    session.panel === true &&
    typeof session.username === 'string' &&
    session.username !== ''
  );
}

/**
 * True when landing destination selection depends on the plugin manifest
 * because the session has no core nav destination (plugin-only user).
 */
export function landingNeedsPlugins(session: SessionInfo | null | undefined): boolean {
  if (!canLoadPlugins(session)) return false;
  return visibleNav(session).length === 0;
}

/**
 * Choose the post-login / root landing path for a panel session.
 *
 * Priority:
 *   1. /tables when the session can see tables
 *   2. /files when the session can see files
 *   3. /rbac/roles when roles are viewable, else /rbac/users when viewable
 *   4. first plugin manifest route when plugins are available
 *   5. /tables fallback
 *
 * Returns null for sessions without panel access.
 */
export function resolveLandingPath(
  session: SessionInfo | null | undefined,
  plugins: readonly PanelPluginManifest[] | null | undefined = [],
): string | null {
  if (session === null || session === undefined || session.panel !== true) return null;
  const nav = visibleNav(session);
  if (nav.includes('tables')) return '/tables';
  if (nav.includes('files')) return '/files';
  if (canViewRoles(session.permissions)) return '/rbac/roles';
  if (canViewUsers(session.permissions)) return '/rbac/users';
  if (Array.isArray(plugins) && plugins.length > 0) {
    const first = plugins[0];
    if (first !== undefined && typeof first.route === 'string' && first.route !== '') {
      return first.route;
    }
  }
  return '/tables';
}

/**
 * When a plugin-only session is sitting on the fallback /tables landing (for
 * example after a manifest load error) and manifests become ready with at
 * least one plugin, return the plugin landing path to redirect to; otherwise
 * return null. Prevents plugin-only sessions from being stuck on a gated
 * /tables page after Retry succeeds.
 */
export function resolveFallbackTablesRedirect(
  session: SessionInfo | null | undefined,
  plugins: readonly PanelPluginManifest[] | null | undefined,
  routeName: PanelRouteName,
): string | null {
  if (routeName !== 'tables') return null;
  if (!landingNeedsPlugins(session)) return null;
  if (!Array.isArray(plugins) || plugins.length === 0) return null;
  const landing = resolveLandingPath(session, plugins);
  if (landing === null || landing === '/tables') return null;
  return landing;
}

/**
 * Capability gating for core panel screens. Plugin routes are gated by manifest
 * membership inside PluginScreen; auth routes are handled by App.
 */
export function canRenderRoute(
  routeName: PanelRouteName,
  session: SessionInfo | null | undefined,
): boolean {
  if (session === null || session === undefined || session.panel !== true) return false;
  switch (routeName) {
    case 'tables':
    case 'tableRows':
    case 'tableEdit':
      return visibleNav(session).includes('tables');
    case 'files':
      return visibleNav(session).includes('files');
    case 'rbacRoles':
    case 'rbacRole':
      return canViewRoles(session.permissions);
    case 'rbacUsers':
      return canViewUsers(session.permissions);
    case 'plugin':
    case 'root':
    case 'login':
    case 'notFound':
      return true;
    default:
      return false;
  }
}
