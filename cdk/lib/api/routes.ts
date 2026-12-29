import type { Construct } from 'constructs';
import { routes as allRoutes, type RouteConfig } from '../../../libs/utils/schemas/index.js';
import { ContextHelper } from '../utils/context-helper.js';

export type RoutesConfig = Record<string, RouteConfig>;

/**
 * The API routes deployed in this environment. Stag and prod leave out any
 * route marked disableRoute (SAR / DSAR until they are released there).
 */
export function routesFor(scope: Construct): RoutesConfig {
  if (!ContextHelper.get(scope, 'isStageOrProd')) {
    return allRoutes;
  }
  return Object.fromEntries(Object.entries(allRoutes).filter(([, route]) => !route?.disableRoute));
}
