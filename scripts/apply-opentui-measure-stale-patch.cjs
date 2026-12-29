// 应用 @opentui/core 「过期测量句柄」容错 patch（bun install 后自动运行）
//
// 背景（2026-12-29 排查）：opentui 0.9.17 的原生场景在帧步进（ot_scene_frame_step_with_geometry）
// 时会回调 JS 侧的测量回调（sceneSetMeasure 注册）。若原生侧持有的 slot/generation 与
// JS 侧 nodes 表对不上（节点销毁/重建、slot 复用的窗口期），回调直接
//   throw new Error("Native scene returned a stale measurement handle")
// 该异常经 invokeCallback → runMutation → sceneFrameStepWithMeasures → paint 抛到渲染循环，
// 渲染循环 emit render:error 后按帧重试（chunk-node-3ttxev57.js:23906 附近）。每帧都失败：
//   1. 该帧的绘制被中止（界面冻结）；
//   2. gyc-code 的 RenderHealthMonitor 在 60s 内累计 30 次即熔断降级退出
//      （gyccode.log 2026-12-29T09:01 / 09:06 两次 runtime-crash-degraded）。
// 这是 opentui 内部生命周期错位，gyc-code 侧无法在不触碰原生句柄的前提下消除触发源。
//
// 修复：过期句柄不再抛错，按上游「测量函数返回 undefined」的同一约定写出 NaN 尺寸后返回。
// 该节点本就是已销毁/已换代节点，NaN 尺寸只影响这个死节点；帧步进得以完成，渲染循环
// 不再逐帧抛错，界面恢复正常且不会触发熔断退出。
//
// 用法：bun install 后执行；幂等，已应用则跳过；未匹配原版则 exit(1)。
const fs = require("fs");
const path = require("path");

const coreDir = path.join(__dirname, "..", "node_modules", "@opentui", "core");

const THROW_ANCHOR = [
  "          const entry = nodes.get(slot);",
  "          if (!entry || entry.handle.contextId !== contextId || entry.handle.generation !== generation) {",
  '            throw new Error("Native scene returned a stale measurement handle");',
  "          }",
].join("\n");

const FALLBACK_CODE = [
  "          const entry = nodes.get(slot);",
  "          if (!entry || entry.handle.contextId !== contextId || entry.handle.generation !== generation) {",
  "            new Float32Array(toArrayBuffer(output, 0, 8)).set(new Float32Array([NaN, NaN]));",
  "            return;",
  "          }",
].join("\n");

if (!fs.existsSync(coreDir)) {
  console.log("[gyc-patch] 未找到 @opentui/core，跳过");
  process.exit(0);
}

// chunk 文件名随版本变化（node: chunk-node-*.js，bun: chunk-bun-*.js），
// 必须按内容动态定位并覆盖两种运行时变体，否则发布产物（Node 目标）会缺防护。
const candidates = fs
  .readdirSync(coreDir)
  .filter((f) => /^chunk-(node|bun)-.*\.js$/.test(f))
  .map((f) => path.join(coreDir, f));

const targets = candidates.filter((f) => {
  try {
    const src = fs.readFileSync(f, "utf8");
    return src.includes(THROW_ANCHOR) || src.includes(FALLBACK_CODE);
  } catch {
    return false;
  }
});

if (targets.length === 0) {
  console.error(
    "[gyc-patch] 未在 @opentui/core 的 chunk-*.js 中匹配到 stale measurement handle 锚点，" +
      "patch 失败（版本可能已变更或上游已自行修复）",
  );
  process.exit(1);
}

for (const target of targets) {
  let src = fs.readFileSync(target, "utf8");
  if (src.includes(FALLBACK_CODE)) {
    console.log(`[gyc-patch] stale measure 容错 patch 已生效（${path.basename(target)}），跳过`);
    continue;
  }
  if (!src.includes(THROW_ANCHOR)) {
    console.error(
      `[gyc-patch] ${path.basename(target)} 未匹配到原版抛出语句，patch 失败（版本可能升级）`,
    );
    process.exit(1);
  }
  src = src.replace(THROW_ANCHOR, FALLBACK_CODE);
  fs.writeFileSync(target, src);
  console.log(`[gyc-patch] @opentui/core stale measure 容错 patch 已应用（${path.basename(target)}）`);
}
