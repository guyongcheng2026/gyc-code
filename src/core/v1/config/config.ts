export * as ConfigV1 from "./config"

import { Schema } from "effect"
import { NonNegativeInt, PositiveInt, type DeepMutable } from "../../schema"
import { ConfigExperimental } from "../../config/experimental"
import { ConfigReference } from "../../config/reference"
import { ConfigAgentV1 } from "./agent"
import { ConfigAttachmentV1 } from "./attachment"
import { ConfigCommandV1 } from "./command"
import { ConfigFormatterV1 } from "./formatter"
import { ConfigHookV1 } from "./hook"
import { ConfigLayoutV1 } from "./layout"
import { ConfigLSPV1 } from "./lsp"
import { ConfigMCPV1 } from "./mcp"
import { ConfigPermissionV1 } from "./permission"
import { ConfigPluginV1 } from "./plugin"
import { ConfigProviderV1 } from "./provider"
import { ConfigServerV1 } from "./server"
import { ConfigSkillsV1 } from "./skills"

export type Layout = ConfigLayoutV1.Layout

export const WellKnown = Schema.Struct({
  config: Schema.optional(Schema.Json),
  remote_config: Schema.optional(Schema.Json),
})

const LogLevelRef = Schema.Literals(["DEBUG", "INFO", "WARN", "ERROR"]).annotate({
  identifier: "LogLevel",
  description: "Log level",
})

export const Info = Schema.Struct({
  $schema: Schema.optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.optional(Schema.String).annotate({ description: "Default shell to use for terminal and bash tool" }),
  logLevel: Schema.optional(LogLevelRef).annotate({ description: "Log level" }),
  server: Schema.optional(ConfigServerV1.Server).annotate({
    description: "Server configuration for gyccode serve and web commands",
  }),
  command: Schema.optional(Schema.Record(Schema.String, ConfigCommandV1.Info)).annotate({
    description: "Command configuration, see gyccode docs",
  }),
  skills: Schema.optional(ConfigSkillsV1.Info).annotate({ description: "Additional skill folder paths" }),
  references: Schema.optional(ConfigReference.Info).annotate({
    description: "Named git or local directory references",
  }),
  reference: Schema.optional(ConfigReference.Info).annotate({
    description: "@deprecated Use 'references' field instead. Named git or local directory references",
  }),
  watcher: Schema.optional(Schema.Struct({ ignore: Schema.optional(Schema.mutable(Schema.Array(Schema.String))) })),
  snapshot: Schema.optional(Schema.Boolean).annotate({
    description:
      "Enable or disable snapshot tracking. When false, filesystem snapshots are not recorded and undoing or reverting will not undo/redo file changes. Defaults to true.",
  }),
  plugin: Schema.optional(Schema.mutable(Schema.Array(ConfigPluginV1.Spec))),
  share: Schema.optional(Schema.Literals(["manual", "auto", "disabled"])).annotate({
    description:
      "Control sharing behavior:'manual' allows manual sharing via commands, 'auto' enables automatic sharing, 'disabled' disables all sharing",
  }),
  autoshare: Schema.optional(Schema.Boolean).annotate({
    description: "@deprecated Use 'share' field instead. Share newly created sessions automatically",
  }),
  autoupdate: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal("notify")])).annotate({
    description:
      "Automatically update to the latest version. Set to true to auto-update, false to disable, or 'notify' to show update notifications",
  }),
  disabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Disable providers that are loaded automatically",
  }),
  enabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "When set, ONLY these providers will be enabled. All other providers will be ignored",
  }),
  model: Schema.optional(Schema.String).annotate({
    description: "Model to use in the format of provider/model, eg anthropic/claude-2",
  }),
  small_model: Schema.optional(Schema.String).annotate({
    description: "Small model to use for tasks like title generation in the format of provider/model",
  }),
  small_model_heuristic: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean).annotate({
        description: "Enable automatic small model selection heuristic for simple tasks (default: true)",
      }),
      max_age_months: Schema.optional(NonNegativeInt).annotate({
        description: "Maximum model age in months for small model candidates (default: 18)",
      }),
      cost_weight: Schema.optional(Schema.Finite).annotate({
        description: "Weight for cost in small model scoring (0-1, default: 0.8). Higher = prefer cheaper models.",
      }),
      age_weight: Schema.optional(Schema.Finite).annotate({
        description: "Weight for recency in small model scoring (0-1, default: 0.2). Higher = prefer newer models.",
      }),
    }),
  ).annotate({
    description: "Small model auto-selection heuristic. When enabled, simple tasks (title generation, etc.) automatically use cheaper, smaller models to reduce cost.",
  }),
  default_agent: Schema.optional(Schema.String).annotate({
    description:
      "Default agent to use when none is specified. Must be a primary agent. Falls back to 'build' if not set or if the specified agent is invalid.",
  }),
  subagent_depth: Schema.optional(NonNegativeInt).annotate({
    description: "Maximum subagent nesting depth. Defaults to 1, which prevents subagents from launching subagents.",
  }),
  username: Schema.optional(Schema.String).annotate({
    description: "Custom username to display in conversations instead of system username",
  }),
  language: Schema.optional(Schema.String).annotate({
    description: "Default response language of the AI assistant, e.g. zh-CN for Simplified Chinese",
  }),
  mode: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({ build: Schema.optional(ConfigAgentV1.Info), plan: Schema.optional(ConfigAgentV1.Info) }),
      [Schema.Record(Schema.String, ConfigAgentV1.Info)],
    ),
  ).annotate({ description: "@deprecated Use `agent` field instead." }),
  agent: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        plan: Schema.optional(ConfigAgentV1.Info),
        build: Schema.optional(ConfigAgentV1.Info),
        general: Schema.optional(ConfigAgentV1.Info),
        explore: Schema.optional(ConfigAgentV1.Info),
        title: Schema.optional(ConfigAgentV1.Info),
        summary: Schema.optional(ConfigAgentV1.Info),
        compaction: Schema.optional(ConfigAgentV1.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgentV1.Info)],
    ),
  ).annotate({ description: "Agent configuration, see gyccode docs" }),
  provider: Schema.optional(Schema.Record(Schema.String, ConfigProviderV1.Info)).annotate({
    description: "Custom provider configurations and model overrides",
  }),
  mcp: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([ConfigMCPV1.Info, Schema.Struct({ enabled: Schema.Boolean })])),
  ).annotate({ description: "MCP (Model Context Protocol) server configurations" }),
  formatter: Schema.optional(ConfigFormatterV1.Info).annotate({
    description:
      "Enable or configure formatters. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  lsp: Schema.optional(ConfigLSPV1.Info).annotate({
    description:
      "Enable or configure LSP servers. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  instructions: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Additional instruction files or patterns to include",
  }),
  layout: Schema.optional(ConfigLayoutV1.Layout).annotate({ description: "@deprecated Always uses stretch layout." }),
  permission: Schema.optional(ConfigPermissionV1.Info),
  hooks: Schema.optional(ConfigHookV1.Info).annotate({
    description:
      "Hooks to run on lifecycle events (PreToolUse / PostToolUse / SessionStart, etc). Each hook declares an event, a shell command, an optional tool-name matcher, and an optional timeout.",
  }),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  attachment: Schema.optional(ConfigAttachmentV1.Info).annotate({
    description: "Attachment processing configuration, including image size limits and resizing behavior",
  }),
  enterprise: Schema.optional(
    Schema.Struct({ url: Schema.optional(Schema.String).annotate({ description: "Enterprise URL" }) }),
  ),
  tool_output: Schema.optional(
    Schema.Struct({
      max_lines: Schema.optional(PositiveInt).annotate({
        description: "Maximum lines of tool output before it is truncated and saved to disk (default: 2000)",
      }),
      max_bytes: Schema.optional(PositiveInt).annotate({
        description: "Maximum bytes of tool output before it is truncated and saved to disk (default: 51200)",
      }),
      structured_caps: Schema.optional(Schema.Record(Schema.String, PositiveInt)).annotate({
        description:
          "Per-tool-character cap applied when serializing tool output into the model context, keyed by tool name. Caps evidence-bearing tools (read/grep/glob) harder than the generic budget: at the historical 2000 these tools saw only ~40 lines of a 3000-line file, and the model then asserted whole-file facts from the fragment. Raise to trade tokens for fewer fabrications; the full text always remains on disk via tool_output.max_lines/max_bytes. 0/unset entries fall back to the generic budget.",
      }),
    }),
  ).annotate({
    description:
      "Thresholds for truncating tool output. When output exceeds either limit, the full text is written to the truncation directory and a preview is returned.",
  }),
  compaction: Schema.optional(
    Schema.Struct({
      auto: Schema.optional(Schema.Boolean).annotate({
        description: "Enable automatic compaction when context is full (default: true)",
      }),
      prune: Schema.optional(Schema.Boolean).annotate({
        description: "Enable pruning of old tool outputs (default: false)",
      }),
      microcompact: Schema.optional(Schema.Boolean).annotate({
        description: "Enable micro-compaction of middle tool outputs at high context usage (default: true)",
      }),
      tail_turns: Schema.optional(NonNegativeInt).annotate({
        description:
          "Number of recent user turns, including their following assistant/tool responses, to keep verbatim during compaction (default: 2)",
      }),
      preserve_recent_tokens: Schema.optional(NonNegativeInt).annotate({
        description: "Maximum number of tokens from recent turns to preserve verbatim after compaction",
      }),
      reserved: Schema.optional(NonNegativeInt).annotate({
        description: "Token buffer for compaction. Leaves enough window to avoid overflow during compaction.",
      }),
      time_based_microcompact: Schema.optional(
        Schema.Struct({
          enabled: Schema.optional(Schema.Boolean).annotate({
            description:
              "Enable time-based micro-compaction when a long idle gap expires the prompt cache (default: true; set false to opt out)",
          }),
          gap_minutes: Schema.optional(NonNegativeInt).annotate({
            description: "Idle gap in minutes that triggers time-based micro-compaction (default: 60)",
          }),
          keep_recent: Schema.optional(NonNegativeInt).annotate({
            description: "Most recent tool results to keep when time-based micro-compaction fires (default: 5)",
          }),
        }),
      ),
      session_memory_compaction: Schema.optional(Schema.Boolean).annotate({
        description:
          "Try a fast compaction path using maintained session memories before falling back to a full LLM summary call (default: true)",
      }),
      api_context_management: Schema.optional(
        Schema.Struct({
          enabled: Schema.optional(Schema.Boolean).annotate({
            description: "Enable Anthropic API-native context management (context-management beta) (default: false)",
          }),
          trigger_threshold: Schema.optional(NonNegativeInt).annotate({
            description: "Input token threshold that triggers API-side clearing (default: 180000)",
          }),
          keep_target: Schema.optional(NonNegativeInt).annotate({
            description: "Target input tokens to keep after API-side clearing (default: 40000)",
          }),
          clear_thinking: Schema.optional(Schema.Boolean).annotate({
            description: "Clear old thinking blocks via API (default: true)",
          }),
          clear_tool_uses: Schema.optional(Schema.Boolean).annotate({
            description: "Clear old tool uses via API (default: false)",
          }),
          thinking_turns: Schema.optional(NonNegativeInt).annotate({
            description: "Thinking turns to keep when clearing thinking blocks (default: 1)",
          }),
        }),
      ),
      checkpoint_budgets: Schema.optional(
        Schema.Struct({
          system_memory_tokens: Schema.optional(NonNegativeInt).annotate({
            description: "Maximum tokens for system MEMORY.md context (default: 2000). Prevents context bloat from large memory files.",
          }),
          session_checkpoint_tokens: Schema.optional(NonNegativeInt).annotate({
            description: "Maximum tokens for session checkpoint.md (default: 4000). Limits checkpoint size to avoid exponential cost growth.",
          }),
          context_overview_tokens: Schema.optional(NonNegativeInt).annotate({
            description: "Maximum tokens for context overview (default: 3000). Bounds the context summary size.",
          }),
        }),
      ).annotate({
        description: "Per-section token budgets for checkpoint and context files. Prevents context bloat that causes exponential cost growth in long sessions.",
      }),
    }),
  ),
  token_counting: Schema.optional(
    Schema.Struct({
      mode: Schema.optional(Schema.Literals(["local", "api", "auto"])).annotate({
        description: "Token counting mode: local (default, zero-cost), api (Anthropic countTokens), auto (api with local fallback)",
      }),
      api_model: Schema.optional(Schema.String).annotate({
        description: "Model id used for API token counting, e.g. anthropic/claude-haiku-4-5 (default: the model's own id)",
      }),
    }),
  ),
  token_budget: Schema.optional(
    Schema.Struct({
      session_cost_usd: Schema.optional(Schema.Finite).annotate({
        description: "Maximum cost per session in USD (default: unlimited). Triggers warning when exceeded.",
      }),
      session_tokens_total: Schema.optional(NonNegativeInt).annotate({
        description: "Maximum total tokens per session (input+output+reasoning). Triggers warning when exceeded.",
      }),
      step_output_tokens: Schema.optional(NonNegativeInt).annotate({
        description: "Maximum output tokens per LLM step (default: model limit). Triggers forced stop when exceeded.",
      }),
      alert_threshold: Schema.optional(Schema.Finite).annotate({
        description: "Cost threshold (0-1) that triggers a warning event (default: 0.8 = 80% of budget).",
      }),
      webhook_url: Schema.optional(Schema.String).annotate({
        description: "Webhook URL for cost/token budget alerts. POST JSON payload when threshold exceeded.",
      }),
      webhook_headers: Schema.optional(Schema.Record(Schema.String, Schema.String)).annotate({
        description: "Custom headers for cost alert webhook requests (e.g. Authorization).",
      }),
    }),
  ).annotate({
    description: "Token budget and cost limits per session. Helps prevent runaway costs and token consumption.",
  }),
  llm: Schema.optional(
    Schema.Struct({
      output_token_max: Schema.optional(PositiveInt).annotate({
        description: "Maximum output tokens per request (default: 32000)",
      }),
      escalate_output_token_max: Schema.optional(PositiveInt).annotate({
        description: "Output token cap after a finish=length escalation (default: 64000)",
      }),
      first_token_timeout_ms: Schema.optional(PositiveInt).annotate({
        description:
          "First-event timeout (ms) for LLM streams - fails fast when the provider sends nothing after the stream starts, instead of blocking the run loop for the full idle window (default: 180000)",
      }),
      stream_idle_timeout_ms: Schema.optional(PositiveInt).annotate({
        description:
          "Idle timeout (ms) for LLM streaming responses — resets on each token. Increase for deep-reasoning models like DeepSeek (default: 600000)",
      }),
      max_concurrent_streams: Schema.optional(PositiveInt).annotate({
        description:
          "Maximum concurrent LLM streams across all sessions (default: 6). Extra streams (e.g. parallel subagents) wait for a slot, preventing provider rate-limit timeouts and CPU spikes",
      }),
      thinking_budget_tokens: Schema.optional(PositiveInt).annotate({
        description: "Thinking token budget for adaptive reasoning models (overrides provider default)",
      }),
      max_consecutive_tool_only_steps: Schema.optional(NonNegativeInt).annotate({
        description:
          "Consecutive stalled tool-only turns (no visible text + tool failure/repeat) before the loop fails fast. 0 disables the guard (default: 10)",
      }),
      max_steps: Schema.optional(NonNegativeInt).annotate({
        description:
          "Hard cap on loop steps for the primary agent, 0 = unlimited (default: 200). The primary agent previously had no cap at all (Infinity), so a drifting loop could run unbounded and burn tokens with no termination. Subagents are capped separately at 20 via agent.steps.",
      }),
      tool_concurrency: Schema.optional(PositiveInt).annotate({
        description:
          "全局工具并发闸：同一时刻最多几个 teammate 直打 provider（默认 4，上限 16）。此前 swarm 以 unbounded 并发起 teammate，20 个 teammate 就是 20 路并发，长会话极易触发 429 且没有任何总量约束",
      }),
    }),
  ),
  memory: Schema.optional(
    Schema.Struct({
      extraction: Schema.optional(
        Schema.Struct({
          enabled: Schema.optional(Schema.Boolean).annotate({
            description: "Enable automatic cross-session memory extraction (default: true)",
          }),
          min_turns: Schema.optional(NonNegativeInt).annotate({
            description: "Extract memories every N turns (default: 8)",
          }),
          model: Schema.optional(Schema.String).annotate({
            description: "Model to use for extraction, e.g. deepseek/deepseek-chat (default: provider small model)",
          }),
          max_memories: Schema.optional(NonNegativeInt).annotate({
            description: "Maximum memories to persist per extraction (default: 5)",
          }),
        }),
      ),
    }),
  ).annotate({
    description: "Cross-session memory configuration",
  }),
  learning: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean).annotate({
        description: "启用会话尾部技能沉淀闭环（默认 true）",
      }),
      nudge_interval: Schema.optional(NonNegativeInt).annotate({
        description: "累计工具迭代数达到该值时触发一次沉淀（默认 10）",
      }),
      max_actions: Schema.optional(NonNegativeInt).annotate({
        description: "单次沉淀最多落盘的动作数（默认 5）",
      }),
      model: Schema.optional(Schema.String).annotate({
        description: "沉淀用的模型，如 deepseek/deepseek-chat（默认 provider 小模型）",
      }),
      stale_after_days: Schema.optional(NonNegativeInt).annotate({
        description: "多久未使用标记为 stale（默认 30）",
      }),
      archive_after_days: Schema.optional(NonNegativeInt).annotate({
        description: "多久未使用归档（默认 90）",
      }),
    }),
  ).annotate({ description: "技能沉淀闭环配置" }),
  cache: Schema.optional(
    Schema.Struct({
      warming: Schema.optional(Schema.Literals(["off", "streaming", "idle"])).annotate({
        description: "缓存预热模式（默认 off）：streaming=流式期预热，idle=空闲期预热",
      }),
      retention: Schema.optional(Schema.Literals(["none", "short", "long"])).annotate({
        description: "缓存保留档位（默认跟随服务商）：none=不自动放置断点，short=5 分钟档，long=1 小时档",
      }),
    }),
  ).annotate({ description: "prompt 缓存预热与保留档位配置" }),
  verify: Schema.optional(
    Schema.Struct({
      on_stop: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal("auto")])).annotate({
        description:
          '收尾守卫：改完代码但本轮无新鲜 typecheck/test 证据时给一次有界追问（true 总开 / false 关 / "auto" 仅主会话开，默认 auto）',
      }),
    }),
  ).annotate({ description: "验证证据账本与收尾守卫配置" }),
  experimental: Schema.optional(
    Schema.Struct({
      disable_paste_summary: Schema.optional(Schema.Boolean),
      batch_tool: Schema.optional(Schema.Boolean).annotate({ description: "Enable the batch tool" }),
      openTelemetry: Schema.optional(Schema.Boolean).annotate({
        description: "Enable OpenTelemetry spans for AI SDK calls (using the 'experimental_telemetry' flag)",
      }),
      primary_tools: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
        description: "Tools that should only be available to primary agents.",
      }),
      continue_loop_on_deny: Schema.optional(Schema.Boolean).annotate({
        description: "Continue the agent loop when a tool call is denied",
      }),
      mcp_timeout: Schema.optional(PositiveInt).annotate({
        description: "Timeout in milliseconds for model context protocol (MCP) requests",
      }),
      sandbox: Schema.optional(Schema.Boolean).annotate({
        description: "Enable sandboxed execution for bash/tool commands (Job Object on win32, passthrough otherwise)",
      }),
      requireApproval: Schema.optional(Schema.Boolean).annotate({
        description: "开启后，dangerous/blocked 级权限即使在 bypassPermissions 模式下也需人工显式确认，并审计",
      }),
      policies: Schema.optional(Schema.mutable(Schema.Array(ConfigExperimental.Policy))).annotate({
        description: "Policy statements applied to supported resources, such as provider access",
      }),
    }),
  ),
}).annotate({ identifier: "Config" })

export type Info = DeepMutable<Schema.Schema.Type<typeof Info>>
