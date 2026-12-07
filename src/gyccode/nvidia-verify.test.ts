import { test, expect } from "bun:test"
import { runCLI, assert } from "./test-harness"

// 依赖外网（NVIDIA NIM API），默认跳过以免主测试超时；设 GYCCODE_TEST_NETWORK=1 才真执行。
const runNetwork = process.env.GYCCODE_TEST_NETWORK === "1"
const netTest = runNetwork ? test : test.skip

netTest("nvidia verified model responds", async () => {
  const result = await runCLI([
    "--model", "nvidia/nvidia/nemotron-3-ultra-550b-a55b",
    "--prompt", "ping"
  ], 60000)
  assert.exitCode(result, 0)
  assert.contains(result, "pong", "stdout")
}, 90000)