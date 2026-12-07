// Hash router: #/path/segments?query. Routes map a pattern like "/memory/:ref" to a page loader.

export function parseHash(hash) {
  const raw = (hash || "").replace(/^#/, "") || "/overview";
  const [pathPart, queryPart = ""] = raw.split("?");
  const path = pathPart.startsWith("/") ? pathPart : `/${pathPart}`;
  return { path, query: new URLSearchParams(queryPart) };
}

export function matchRoute(routes, path) {
  for (const route of routes) {
    const keys = [];
    const pattern = route.pattern
      .split("/")
      .map((segment) => {
        if (segment.startsWith(":")) {
          keys.push(segment.slice(1));
          return "([^/]+)";
        }
        return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("/");
    const found = new RegExp(`^${pattern}$`).exec(path);
    if (!found) continue;
    const params = {};
    keys.forEach((key, index) => {
      try {
        params[key] = decodeURIComponent(found[index + 1]);
      } catch {
        params[key] = found[index + 1];
      }
    });
    return { route, params };
  }
  return undefined;
}

/** Builds "#/path?query" from a path and a plain object of query values (empty values dropped). */
export function href(path, query) {
  const params = new URLSearchParams();
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "" || value === false) continue;
      params.set(key, String(value));
    }
  }
  const search = params.toString();
  return `#${path}${search ? `?${search}` : ""}`;
}

export function navigate(target, { replace = false } = {}) {
  if (replace) {
    history.replaceState(null, "", target);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  } else {
    location.hash = target.replace(/^#/, "");
  }
}
