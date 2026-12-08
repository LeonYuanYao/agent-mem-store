import type { Route } from "../http.js";
import { listedCategories } from "./shared.js";

/** Liveness and the vocabularies the browser needs before any page renders. */
export const coreRoutes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/health",
    name: "health",
    handler: (_request, context) => Promise.resolve({
      ok: true,
      startedAt: context.startedAt,
      now: context.now(),
      pid: process.pid,
      runtimeRoot: context.runtimeRoot,
      vaultRoot: context.vaultRoot
    })
  },
  {
    method: "GET",
    pattern: "/api/meta",
    name: "meta",
    handler: async (_request, context) => {
      const [projects, records] = await Promise.all([context.store.projects(), context.store.all()]);
      const counts = new Map<string, number>();
      const usedCategories = new Set<string>();
      for (const record of records) {
        if (record.lifecycle !== "tombstone" && record.memory !== undefined) usedCategories.add(record.memory.primaryCategory);
        if (record.scope.projectId !== null && record.lifecycle === "active") {
          counts.set(record.scope.projectId, (counts.get(record.scope.projectId) ?? 0) + 1);
        }
      }
      return {
        vaultRoot: context.vaultRoot,
        vaultName: context.vaultRoot.split("/").filter(Boolean).at(-1) ?? "",
        /** The five knowledge categories, then any legacy category some Memory (archived included) still carries. */
        categories: listedCategories((category) => usedCategories.has(category)),
        /** Projects that hold at least one active Memory, most memories first, for pickers. */
        projects: [...projects.values()]
          .filter((project) => (counts.get(project.id) ?? 0) > 0)
          .map((project) => ({ id: project.id, name: project.name, activeCount: counts.get(project.id) ?? 0 }))
          .sort((left, right) => right.activeCount - left.activeCount || left.name.localeCompare(right.name)),
        /** Registered Projects without active memories, most recently used first, so pickers can still file into them. */
        otherProjects: [...projects.values()]
          .filter((project) => (counts.get(project.id) ?? 0) === 0)
          .map((project) => ({
            id: project.id,
            name: project.name,
            lastUsedAt: project.roots.reduce((latest, root) => (root.lastUsedAt > latest ? root.lastUsedAt : latest), project.lastUsedAt)
          }))
          .sort((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt))
          .map(({ id, name }) => ({ id, name }))
      };
    }
  }
];
