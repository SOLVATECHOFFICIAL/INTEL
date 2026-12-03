import type { ComponentType } from 'react';
import { SingleFlightRegistry } from './cacheSync';
import type { ActiveRoute } from '../types/platform';

export type LazyPreloadableRoute =
  | 'login'
  | 'register'
  | 'account'
  | 'admin'
  | 'profile'
  | 'notifications'
  | 'search';

type LazyComponentModule = { default: ComponentType<never> };

const routeChunkFlight = new SingleFlightRegistry();
const loadedRouteChunks = new Set<LazyPreloadableRoute>();

export const routeModuleLoaders = {
  login: () =>
    import('../components/auth/LoginPage').then((m) => ({
      default: m.LoginPage,
    })),
  register: () =>
    import('../components/auth/RegisterPage').then((m) => ({
      default: m.RegisterPage,
    })),
  account: () =>
    import('../components/pages/AccountPage').then((m) => ({
      default: m.AccountPage,
    })),
  admin: () =>
    import('../components/pages/AdminGuardPage').then((m) => ({
      default: m.AdminGuardPage,
    })),
  profile: () =>
    import('../components/pages/MemberProfilePage').then((m) => ({
      default: m.MemberProfilePage,
    })),
  notifications: () =>
    import('../components/pages/NotificationsPage').then((m) => ({
      default: m.NotificationsPage,
    })),
  search: () =>
    import('../components/pages/SearchPage').then((m) => ({
      default: m.SearchPage,
    })),
} as const;

export function isLazyPreloadableRoute(
  route: ActiveRoute
): route is LazyPreloadableRoute {
  return route in routeModuleLoaders;
}

export async function preloadRouteModule(
  route: LazyPreloadableRoute
): Promise<void> {
  if (loadedRouteChunks.has(route)) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }
  await routeChunkFlight.run(`route:${route}`, async () => {
    try {
      const loader = routeModuleLoaders[route] as () => Promise<LazyComponentModule>;
      await loader();
      loadedRouteChunks.add(route);
    } catch {
      // Best-effort JS chunk warm-up; route suspense handles fallback on navigate
    }
  });
}

export function preloadAdjacentRouteModules(
  routes: readonly LazyPreloadableRoute[]
): void {
  for (const route of routes) {
    void preloadRouteModule(route);
  }
}
