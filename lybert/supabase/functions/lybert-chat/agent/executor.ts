import {
  requiresApproval,
  validateAgentPlan,
  type AgentPlan,
  type AgentToolDefinition,
  type AgentToolResult,
  type JsonValue,
} from "./contracts.ts";

export type AgentExecutionContext = {
  userId: string;
  requestId: string;
  signal?: AbortSignal;
};

export type AgentToolHandler = (
  input: Record<string, JsonValue>,
  context: AgentExecutionContext,
) => Promise<JsonValue>;

export type AgentToolRegistration = {
  definition: AgentToolDefinition;
  handler: AgentToolHandler;
};

export type AgentStepExecution =
  | { stepId: string; status: "success"; output: JsonValue; durationMs: number }
  | { stepId: string; status: "error"; code: string; message: string; retryable: boolean; durationMs: number }
  | { stepId: string; status: "awaiting_approval"; tool: string };

export type AgentExecutionResult = {
  status: "completed" | "partial" | "awaiting_approval" | "failed";
  summary: string;
  steps: AgentStepExecution[];
};

const MAX_TOTAL_MS = 12_000;
const MAX_OUTPUT_BYTES = 16_000;

function boundedOutput(value: JsonValue, maxChars: number): JsonValue {
  const serialized = JSON.stringify(value);
  if (serialized.length <= maxChars) return value;
  return { truncated: true, preview: serialized.slice(0, Math.max(0, maxChars - 80)) };
}

/** Executes only server-registered handlers. Model output can never supply code or a handler. */
export async function executeAgentPlan(
  rawPlan: unknown,
  registrations: readonly AgentToolRegistration[],
  context: AgentExecutionContext,
): Promise<AgentExecutionResult> {
  const definitions = registrations.map((registration) => registration.definition);
  const validation = validateAgentPlan(rawPlan, definitions);
  if (!validation.ok) {
    return { status: "failed", summary: "План отклонён проверкой безопасности.", steps: [{
      stepId: "validation",
      status: "error",
      code: validation.reason,
      message: "План содержит недопустимые или неизвестные действия.",
      retryable: false,
      durationMs: 0,
    }] };
  }

  const handlers = new Map(registrations.map((registration) => [registration.definition.name, registration]));
  const startedAt = Date.now();
  const results: AgentStepExecution[] = [];

  for (const step of validation.plan.steps) {
    if (context.signal?.aborted || Date.now() - startedAt >= MAX_TOTAL_MS) {
      results.push({
        stepId: step.id, status: "error", code: "execution_limit",
        message: "Достигнут лимит времени выполнения.", retryable: true, durationMs: 0,
      });
      break;
    }

    const registration = handlers.get(step.tool);
    if (!registration) {
      results.push({
        stepId: step.id, status: "error", code: "tool_unavailable",
        message: "Инструмент сейчас недоступен.", retryable: false, durationMs: 0,
      });
      break;
    }
    if (requiresApproval(registration.definition)) {
      results.push({ stepId: step.id, status: "awaiting_approval", tool: step.tool });
      break;
    }

    let attempts = 0;
    while (true) {
      const remaining = MAX_TOTAL_MS - (Date.now() - startedAt);
      const timeoutMs = Math.max(1, Math.min(registration.definition.timeoutMs, remaining));
      const stepStarted = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("AGENT_TOOL_TIMEOUT")), timeoutMs);
        });
        const output = await Promise.race([
          registration.handler(step.input, context),
          timeout,
        ]);
        const safeOutput = boundedOutput(output, Math.min(registration.definition.maxOutputChars, MAX_OUTPUT_BYTES));
        results.push({ stepId: step.id, status: "success", output: safeOutput, durationMs: Date.now() - stepStarted });
        break;
      } catch (error) {
        const timedOut = error instanceof Error && error.message === "AGENT_TOOL_TIMEOUT";
        // Retry only a timed-out read-only tool, once. Never repeat writes or
        // arbitrary failures because their side effects may be ambiguous.
        if (timedOut && registration.definition.risk === "read" && attempts === 0 &&
            Date.now() - startedAt < MAX_TOTAL_MS - 100) {
          attempts++;
          continue;
        }
        results.push({
          stepId: step.id,
          status: "error",
          code: timedOut ? "timeout" : "tool_failed",
          message: timedOut ? "Инструмент не уложился в лимит времени." : "Инструмент завершился с ошибкой.",
          retryable: timedOut,
          durationMs: Date.now() - stepStarted,
        });
        break;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (results.at(-1)?.status === "error") break;
  }

  const awaiting = results.some((result) => result.status === "awaiting_approval");
  const failed = results.some((result) => result.status === "error");
  const allDone = results.length === validation.plan.steps.length && !awaiting && !failed;
  return {
    status: awaiting ? "awaiting_approval" : allDone ? "completed" : failed ? (results.some((r) => r.status === "success") ? "partial" : "failed") : "partial",
    summary: validation.plan.summary,
    steps: results,
  };
}

export function makeReadOnlyTool(
  name: string,
  description: string,
  handler: AgentToolHandler,
  options: { timeoutMs?: number; maxOutputChars?: number } = {},
): AgentToolRegistration {
  return {
    definition: {
      name,
      description,
      risk: "read",
      inputSchema: {},
      timeoutMs: options.timeoutMs ?? 3000,
      maxOutputChars: options.maxOutputChars ?? 2000,
    },
    handler,
  };
}
