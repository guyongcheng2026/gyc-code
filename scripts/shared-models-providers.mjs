// 共享提供商列表常量，供 sync-models.mjs（DENYLIST）与
// gen-models-snapshot.mjs（WHITELIST）复用，避免两套独立逻辑分歧
// 导致模型目录不一致。

// 从镜像中排除的提供商（用户要求删除 alibaba 及对应 LLM，避免重新 sync 时回归）。
export const DENYLIST = new Set([
  "alibaba",
  "alibaba-cn",
  "alibaba-token-plan",
  "alibaba-token-plan-cn",
  "alibaba-coding-plan",
  "alibaba-coding-plan-cn",
])

// 主流供应商白名单（国内生态 + 国际通用），覆盖 95% 以上实际使用场景。
export const WHITELIST = [
  // 国内
  "zhipuai", "deepseek", "moonshotai", "moonshotai-cn",
  "minimax", "minimax-cn", "stepfun", "siliconflow", "siliconflow-cn", "modelscope", "qiniu-ai",
  "xiaomi", "volcengine", "tencent-tokenhub", "sensenova",
  // 国际
  "anthropic", "openai", "google", "meta", "mistral", "cohere", "nvidia", "xai",
  "groq", "openrouter", "huggingface", "togetherai", "amazon-bedrock", "azure",
  "cloudflare-ai-gateway", "fireworks-ai", "deepinfra", "cerebras", "perplexity",
  // 自有网关与带内置集成的供应商：opencode 即 gyccode 网关的上游品牌，
  // 免费模型（deepseek-v4.1-flash-free 等）只在该键下，无网络兜底时必须有。
  "opencode", "github-copilot",
]
