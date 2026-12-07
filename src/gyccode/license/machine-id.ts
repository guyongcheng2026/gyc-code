// 跨平台机器指纹采集，用于 License 设备绑定。
// 采集 Node os 层硬件标识并取 SHA-256，降低虚拟机/容器下的碰撞概率。
// 来源：platform/arch/hostname/用户名/临时目录/网卡 MAC 地址。
// 后续可扩展为 Windows wmic / macOS system_profiler 的硬件序列号。
import { createHash } from "node:crypto"
import { homedir, hostname, networkInterfaces, userInfo, tmpdir } from "node:os"

export function machineId(): string {
  const parts: string[] = []

  const info = userInfo()
  parts.push("platform:" + process.platform)
  parts.push("arch:" + process.arch)
  parts.push("hostname:" + hostname())
  parts.push("username:" + (info.username ?? ""))
  parts.push("homedir:" + homedir())
  parts.push("tmpdir:" + tmpdir())

  // 网卡 MAC 地址
  for (const iface of Object.values(networkInterfaces())) {
    if (!iface) continue
    for (const addr of iface) {
      if (addr && addr.mac && addr.mac !== "00:00:00:00:00:00") {
        parts.push("mac:" + addr.mac)
      }
    }
  }

  return createHash("sha256").update(parts.join("|")).digest("hex")
}
