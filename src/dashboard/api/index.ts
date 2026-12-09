import type { Route } from "../http.js";
import { coreRoutes } from "./core.js";
import { routes as dreamRoutes } from "./dreams.js";
import { routes as inboxRoutes } from "./inbox.js";
import { routes as injectionRoutes } from "./injections.js";
import { routes as mapRoutes } from "./map.js";
import { routes as memoryRoutes } from "./memories.js";
import { routes as overviewRoutes } from "./overview.js";
import { routes as projectRoutes } from "./projects.js";
import { routes as relationRoutes } from "./relations.js";
import { routes as searchRoutes } from "./search.js";
import { routes as systemRoutes } from "./system.js";

export const dashboardRoutes: readonly Route[] = [
  ...coreRoutes,
  ...overviewRoutes,
  ...memoryRoutes,
  ...searchRoutes,
  ...mapRoutes,
  ...relationRoutes,
  ...projectRoutes,
  ...injectionRoutes,
  ...dreamRoutes,
  ...inboxRoutes,
  ...systemRoutes
];
