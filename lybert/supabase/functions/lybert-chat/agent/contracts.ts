export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type AgentToolDefinition = {
  name: string;
  description: string;
  risk: "read" | "simulated" | "write";
  inputSchema: Record<string, unknown>;
  timeoutMs: number;
  maxOutputChars: number;
};

export type AgentPlanStep = {
  id: string;
  tool: string;
  input: Record<string, JsonValue>;
  rationale: string;
};

export type AgentPlan = {
  version: 1;
  summary: string;
  steps: AgentPlanStep[];
};

export type AgentToolResult =
  | { status: "success"; output: JsonValue; durationMs: number }
  | { status: "error"; code: string; message: string; retryable: boolean; durationMs: number };

export type AgentApprovalRequest = {
  id: string;
  userId: string;
  tool: string;
  input: Record<string, JsonValue>;
  summary: string;
  status: "pending" | "approved" | "rejected" | "expired";
  expiresAt: string;
};

export type PlanValidation = { ok: true; plan: AgentPlan } | { ok: false; reason: string };

const MAX_STEPS = 6;
const MAX_SUMMARY = 500;
const MAX_RATIONALE = 300;
const MAX_INPUT_BYTES = 8_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesSchema(value: unknown, schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  const type = schema.type;
  if (type === "object") {
    if (!isRecord(value)) return false;
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (!required.every((key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(value, key))) return false;
    if (schema.additionalProperties === false && Object.keys(value).some((key) => !(key in properties))) return false;
    return Object.entries(value).every(([key, item]) =>
      key in properties ? matchesSchema(item, properties[key]) : schema.additionalProperties !== false
    );
  }
  if (type === "string") {
    if (typeof value !== "string") return false;
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
  } else if (type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
  } else if (type === "integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) return false;
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
  } else if (type === "boolean") {
    if (typeof value !== "boolean") return false;
  } else if (type === "array") {
    if (!Array.isArray(value)) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (schema.items !== undefined && !value.every((item) => matchesSchema(item, schema.items))) return false;
  } else if (type !== undefined) {
    return false;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => JSON.stringify(allowed) === JSON.stringify(value))) return false;
  return true;
}

function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > 8) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 100 && value.every((item) => isJsonValue(item, depth + 1));
  if (isRecord(value)) {
    const entries = Object.entries(value);
    return entries.length <= 100 && entries.every(([key, item]) =>
      key.length > 0 && key.length <= 100 && isJsonValue(item, depth + 1)
    );
  }
  return false;
}

/** Validate untrusted model output before any tool can be considered for execution. */
export function validateAgentPlan(
  raw: unknown,
  tools: readonly AgentToolDefinition[],
): PlanValidation {
  if (!isRecord(raw) || raw.version !== 1) return { ok: false, reason: "unsupported_plan_version" };
  if (typeof raw.summary !== "string" || raw.summary.trim().length === 0 || raw.summary.length > MAX_SUMMARY) {
    return { ok: false, reason: "invalid_summary" };
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > MAX_STEPS) {
    return { ok: false, reason: "invalid_step_count" };
  }

  const allowed = new Map(tools.map((tool) => [tool.name, tool]));
  const ids = new Set<string>();
  const steps: AgentPlanStep[] = [];

  for (const candidate of raw.steps) {
    if (!isRecord(candidate)) return { ok: false, reason: "invalid_step" };
    const { id, tool, input, rationale } = candidate;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,40}$/.test(id) || ids.has(id)) {
      return { ok: false, reason: "invalid_step_id" };
    }
    if (typeof tool !== "string" || !allowed.has(tool)) return { ok: false, reason: "unknown_tool" };
    if (!isRecord(input) || !isJsonValue(input) || new TextEncoder().encode(JSON.stringify(input)).length > MAX_INPUT_BYTES || !matchesSchema(input, allowed.get(tool)!.inputSchema)) {
      return { ok: false, reason: "invalid_tool_input" };
    }
    if (typeof rationale !== "string" || rationale.trim().length === 0 || rationale.length > MAX_RATIONALE) {
      return { ok: false, reason: "invalid_rationale" };
    }
    ids.add(id);
    steps.push({ id, tool, input: input as Record<string, JsonValue>, rationale });
  }

  return {
    ok: true,
    plan: { version: 1, summary: raw.summary.trim(), steps },
  };
}

/** Write-capable tools are never executable without an explicit approval record. */
export function requiresApproval(tool: AgentToolDefinition): boolean {
  return tool.risk === "write";
}
