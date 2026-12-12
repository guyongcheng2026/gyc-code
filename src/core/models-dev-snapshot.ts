/**
 * models-dev-snapshot.ts — 内置模型快照（自动生成，勿手改）
 *
 * 来源：scripts/gen-models-snapshot.mjs（由 models-mirror/api.json 筛选主流供应商生成）
 * 作用：无网络兜底（fallback 链 disk → snapshot → fetch），网络可用时 fetch 镜像更新
 * 规模：30 供应商 / 1402 模型
 */

import snapshot from "./models-dev-snapshot.json"

/** 内置模型快照（JSON 资源，见 scripts/gen-models-snapshot.mjs）。 */
export const MODELS_DEV_SNAPSHOT = snapshot as Record<string, unknown>
