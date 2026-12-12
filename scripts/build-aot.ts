// P3-1 AOT 二进制构建（对标 Claude Code 全平台 AOT 预编译）：
// 用 `bun build --compile` 生成单文件可执行，目标机无需安装 Bun/Node 运行时。
// 用法：bun run scripts/build-aot.ts [outfile]
const outfile = process.argv[2] ?? "dist/gyc-aot"

const proc = Bun.spawnSync({
  cmd: ["bun", "build", "./src/gyccode/index.ts", "--compile", `--outfile=${outfile}`],
  stdout: "inherit",
  stderr: "inherit",
  env: process.env,
})

if ((proc.exitCode ?? 1) !== 0) {
  console.error(`AOT 构建失败（exit ${proc.exitCode}）`)
  process.exit(proc.exitCode ?? 1)
}

console.log(`AOT 二进制已生成：${outfile}`)
console.log("分发说明：该文件可直接拷贝到同平台目标机运行，无需安装 Bun/Node。")
