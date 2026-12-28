// Calls to the backend's control endpoints. Every call resolves to {ok, message} instead of
// throwing, so the UI can show one line of feedback ("live cap reached", "Too many requests...").
export interface ApiResult {
  ok: boolean;
  status: number;
  message: string;
}

export interface GoalApiResult extends ApiResult {
  goalId?: string;
}

export interface Api {
  submitGoal(prompt: string): Promise<GoalApiResult>;
  submitPresetGoal(preset: string): Promise<GoalApiResult>;
  killWorker(workerId?: string, expectedJobId?: string): Promise<ApiResult>;
  startWorker(): Promise<ApiResult>;
  setFailureRate(rate: number): Promise<ApiResult>;
  flood(count: number): Promise<ApiResult>;
  replay(jobId: string): Promise<ApiResult>;
  approve(taskId: string): Promise<ApiResult>;
  reject(taskId: string): Promise<ApiResult>;
}

export function createApi(baseUrl: string, fetchFn: typeof fetch = fetch): Api {
  async function postJson(path: string, body?: unknown): Promise<{ result: ApiResult; body: unknown }> {
    try {
      const r = await fetchFn(baseUrl + path, {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let parsed: unknown = null;
      try {
        parsed = await r.json();
      } catch {
        /* not JSON */
      }
      if (r.ok) return { result: { ok: true, status: r.status, message: "" }, body: parsed };
      const detail = (parsed as { detail?: unknown } | null)?.detail;
      return {
        result: {
          ok: false,
          status: r.status,
          message: typeof detail === "string" && detail ? detail : `Request failed (${r.status})`,
        },
        body: parsed,
      };
    } catch (e) {
      if (e instanceof Error && e.name === "TimeoutError") {
        return { result: { ok: false, status: 0, message: "Request timed out. Check the event stream before retrying." }, body: null };
      }
      return { result: { ok: false, status: 0, message: "Cannot reach the backend." }, body: null };
    }
  }
  const post = (path: string, body?: unknown) => postJson(path, body).then((x) => x.result);
  async function submit(body: { prompt: string } | { preset: string }): Promise<GoalApiResult> {
    const response = await postJson("/goals", body);
    const id = (response.body as { id?: unknown } | null)?.id;
    if (!response.result.ok) return response.result;
    if (typeof id !== "string" || !id.trim()) {
      return { ok: false, status: response.result.status, message: "The backend did not return a goal ID." };
    }
    return { ...response.result, goalId: id };
  }
  return {
    submitGoal: (prompt) => submit({ prompt }),
    submitPresetGoal: (preset) => submit({ preset }),
    killWorker: (id, expectedJobId) => post("/chaos/kill", { worker_id: id, expected_job_id: expectedJobId }),
    startWorker: () => post("/chaos/start", {}),
    setFailureRate: (rate) => post("/chaos/mock", { failure_rate: rate }),
    flood: (count) => post("/chaos/flood", { count }),
    replay: (id) => post(`/dlq/${encodeURIComponent(id)}/replay`),
    approve: (id) => post(`/tasks/${encodeURIComponent(id)}/approve`),
    reject: (id) => post(`/tasks/${encodeURIComponent(id)}/reject`),
  };
}

/** What GET /config says. `planner` decides whether free-text goals are offered at all. */
export interface PublicConfig {
  planner: "fixed" | "gemini";
  presets: { preset: string; name: string }[];
  leaseSeconds?: number;
  floodMax?: number;
  embeddedWorkers: boolean;
}

/** Asks the backend which planner it runs. Anything unexpected counts as "fixed" (box stays hidden). */
export function parseConfig(body: unknown): PublicConfig {
  const data = (body ?? {}) as Record<string, unknown>;
  const presets = Array.isArray(data.presets) ? data.presets.filter(
    (p) => typeof p?.preset === "string" && p.preset && typeof p.name === "string" && p.name,
  ) : [];
  const positive = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
  return {
    planner: data.planner === "gemini" ? "gemini" : "fixed",
    presets,
    leaseSeconds: positive(data.lease_seconds),
    floodMax: Number.isSafeInteger(data.flood_max) ? positive(data.flood_max) : undefined,
    embeddedWorkers: data.embedded_workers !== false,
  };
}
