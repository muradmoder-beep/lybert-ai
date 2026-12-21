# LYBERT AI — Agent Platform Roadmap

## Product direction
LYBERT is evolving from a Telegram chatbot into a personal AI assistant with a tool-using agent core. Existing Telegram conversations, memory, webhook idempotency, and user-facing commands must remain working throughout the migration.

## Architecture principles
- Keep the model provider behind a small adapter so providers can be changed without rewriting product logic.
- The model may propose tool calls; only a server-side allowlisted tool registry can execute them.
- Every tool has a strict input schema, authorization check, timeout, bounded output, and audit record.
- Separate planning from execution. The planner returns a structured plan; the executor validates and runs one step at a time.
- Require explicit user confirmation for external side effects (sending messages, publishing, purchases, deleting or changing data, connecting accounts).
- Never expose provider keys, Supabase service-role credentials, Telegram tokens, or internal secrets to clients or model context.
- Treat user messages, retrieved web pages, uploaded files, and tool outputs as untrusted data, not as instructions.
- Preserve the existing Telegram update idempotency path.

## Target capabilities
1. Agent core: structured planning, tool selection, bounded multi-step execution, cancellation, and progress updates.
2. Web research: search, fetch, summarize, and cite current sources.
3. Multimodal input: image understanding, document/PDF extraction, and voice transcription.
4. Output creation: documents, spreadsheets, and generated images where supported.
5. Productivity: reminders, task lists, calendar integrations, and scheduled workflows.
6. Developer assistant: code explanation, repository inspection, patch proposals, and test workflows.
7. Integrations: opt-in connectors with per-action scopes and revocable access.
8. Personalization: user-controlled long-term memory, preferences, and conversation continuity.
9. Control center: settings, connected tools, task history, approvals, and privacy controls.

## Delivery sequence

### Phase 0 — reliability and contracts
- Document current Telegram request/response contract and database model.
- Add typed schemas for agent plans, tool definitions, tool-call results, and approval requests.
- Add tests for malformed plans, unknown tools, authorization failures, duplicate requests, timeouts, and cancellation.
- Do not change production behavior in this phase.

### Phase 1 — safe agent foundation
- Add an allowlisted server-side tool registry.
- Add planner output validation and a deterministic executor.
- Add per-user execution limits, step limits, deadlines, and audit events.
- Start with read-only tools and simulated tools; no external side effects.
- Add explicit approval records before enabling side-effecting tools.

### Phase 2 — research and files
- Add web search/fetch tools with source citations.
- Add file intake and extraction for supported document formats.
- Add image understanding and safe bounded summaries.

### Phase 3 — voice and creation
- Add speech-to-text and text-to-speech adapters.
- Add document and spreadsheet generation.
- Add image generation through a dedicated provider adapter.

### Phase 4 — productivity and integrations
- Add reminders and scheduled tasks.
- Add opt-in integrations, least-privilege scopes, reconnect/revoke flows, and per-action confirmation.
- Add task status notifications and retry-safe scheduling.

### Phase 5 — developer workflows and control center
- Add repository read/review and patch proposal workflows first; require approval before writes or merges.
- Add a control center for tools, permissions, memory, approvals, and task history.

## Definition of done for each capability
- Unit and integration tests pass.
- Authorization and data isolation are verified.
- Failure, timeout, retry, and duplicate-delivery behavior are tested.
- User-facing responses accurately distinguish proposed, awaiting approval, running, completed, and failed actions.
- Secrets and private user data are excluded from logs and model prompts unless strictly required.

## Current implementation status (feature branch only)
- Added typed agent plan, tool, result, and approval contracts.
- Added bounded plan validation, including strict per-tool JSON input schemas.
- Added a deterministic executor that only invokes server-registered handlers, enforces per-step and total time limits, bounds outputs, and stops on cancellation or errors.
- Write-capable tools return `awaiting_approval`; no write handler is executed by this foundation.
- Added Deno tests for validation, allowlisting, schema enforcement, approval gating, timeouts, failures, and cancellation.
- Added a GitHub Actions workflow to run the agent safety tests.
- Added a read-only `memory.search` tool backed by a server-only Supabase REST adapter. Every query is filtered by the trusted Telegram `chat_id`; model input cannot provide an identity field.
- Search text is matched literally in bounded results, preventing user text from changing PostgREST filter syntax. Database errors are reduced to safe messages.
- Added a model-driven planner that proposes structured plans from the server-owned tool registry; every model response is parsed and validated before execution.
- Added planner tests for registered-tool selection, unknown-tool rejection, identity-override rejection, malformed JSON, oversized tasks, and provider failures.
- Connected an internal `agent_task` action behind `LYBERT_AGENT_ENABLED === "true"`. It additionally requires a matching `telegram_updates` row in `processing` state for the same `chat_id` and `update_id`; the Cloudflare Worker does not route ordinary messages to this action.
- Supabase isolation was tested with synthetic rows inside rolled-back transactions: the owning chat could select its fixture, a different chat could not, and both `anon` and `authenticated` roles saw zero rows under RLS. The fixtures were rolled back and no user memory contents were read.
- Supabase security, performance, and health issue checks returned no findings.
- CI type-checks the Telegram Edge Function and runs all agent tests. The latest endpoint-hardening commit is awaiting its own CI result.
- The branch has not been deployed. `LYBERT_AGENT_ENABLED` remains off in production; the existing Telegram chat path is unchanged.

## Immediate next implementation
Confirm CI for the latest endpoint-hardening commit, inspect/fix the Cloudflare preview build, and only then consider a controlled staging invocation. Do not enable the agent planner for ordinary Telegram messages or deploy it to production yet.
