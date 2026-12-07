// JSON API client. Every response is an envelope { ok, result } or { ok: false, error: { code, message } }.

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function buildUrl(path, params) {
  const url = new URL(path, location.origin);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.pathname + url.search;
}

async function parse(response) {
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError(response.status, "invalid_response", `服务返回了无法解析的内容（HTTP ${response.status}）。`);
  }
  if (!response.ok || payload.ok !== true) {
    const error = payload.error ?? {};
    throw new ApiError(response.status, error.code ?? "request_failed", error.message ?? `请求失败（HTTP ${response.status}）。`);
  }
  return payload.result;
}

/** GET /api/... and return the envelope's result. */
export async function get(path, params) {
  let response;
  try {
    response = await fetch(buildUrl(path, params), { headers: { Accept: "application/json", "X-MemStore-Dashboard": "1" } });
  } catch {
    throw new ApiError(0, "offline", "连不上 Dashboard 服务。确认它在运行：memstore dashboard status");
  }
  return parse(response);
}

/** POST JSON to /api/...; like get(), carries the header the server requires on every API request. */
export async function post(path, body) {
  let response;
  try {
    response = await fetch(buildUrl(path), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-MemStore-Dashboard": "1"
      },
      body: JSON.stringify(body ?? {})
    });
  } catch {
    throw new ApiError(0, "offline", "连不上 Dashboard 服务。确认它在运行：memstore dashboard status");
  }
  return parse(response);
}
