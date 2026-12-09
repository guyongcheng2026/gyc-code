// License 授权守卫：程序入口处调用 check()，决定是否放行核心功能。
// 验证顺序：Ed25519 验签 -> AES-GCM 解密 -> 设备绑定 -> 过期检查。
// 任何环节失败均写入审计日志并返回非 valid 状态，绝不静默放行。
import { verify } from "node:crypto"
import { LICENSE_SIGN_PUBLIC_KEY_PEM } from "./public-key"
import { machineId } from "./machine-id"
import { readLicense, decrypt } from "./license-store"
import { activatedSuperuser } from "./superuser"
import { auditLicenseEvent } from "./license-audit"

export interface LicensePayload {
  readonly ver: number
  readonly keyId: string
  readonly deviceId: string
  readonly expiresAt: number // Unix 毫秒，0 表示永久
  readonly features: number // 功能权限位掩码
  readonly issuedAt: number
}

export interface LicenseState {
  readonly status: "valid" | "expired" | "invalid" | "missing"
  readonly features: number
  readonly payload?: LicensePayload
}

// 功能权限位掩码（与 gen-license.mjs 保持一致）
export const FEATURE_BASE = 0b0001 // 基础功能（CLI 命令、对话）
export const FEATURE_MODEL_SNAPSHOT = 0b0010 // 模型快照刷新
export const FEATURE_CROSS_TERMINAL = 0b0100 // 跨终端同步
export const FEATURE_WORKFLOW_AUTO_COMMIT = 0b1000 // 工作流自动提交

export const EXIT_CODE_LICENSE_REQUIRED = 10

/**
 * 检查当前 License 状态。
 * - missing: 未安装许可文件
 * - invalid: 签名失败/解密失败/设备不匹配/载荷非法
 * - expired: 许可已过期
 *   valid: 许可有效，携带 features 掩码
 */
export function check(): LicenseState {
  // 超级用户手册号激活优先：命中则直接放行全部权限（与签名 License 并行）。
  const superuser = activatedSuperuser()
  if (superuser) {
    auditLicenseEvent("valid")
    return {
      status: "valid",
      features: superuser.features,
      payload: {
        ver: 1,
        keyId: "superuser",
        deviceId: machineId(),
        expiresAt: superuser.expiresAt,
        features: superuser.features,
        issuedAt: 0,
      },
    }
  }

  const blob = readLicense()
  if (!blob) {
    auditLicenseEvent("missing")
    return { status: "missing", features: 0 }
  }

  // 1. Ed25519 验签：签署 iv || ciphertext || authTag
  const signedData = Buffer.concat([blob.iv, blob.ciphertext, blob.authTag])
  let validSignature = false
  try {
    validSignature = verify(
      null,
      signedData,
      { key: LICENSE_SIGN_PUBLIC_KEY_PEM },
      blob.signature,
    )
  } catch {
    validSignature = false
  }
  if (!validSignature) {
    auditLicenseEvent("invalid_signature")
    return { status: "invalid", features: 0 }
  }

  // 2. AES-GCM 解密载荷
  let payload: LicensePayload
  try {
    const plaintext = decrypt(blob.iv, blob.ciphertext, blob.authTag)
    payload = JSON.parse(plaintext) as LicensePayload
  } catch {
    auditLicenseEvent("decrypt_failed")
    return { status: "invalid", features: 0 }
  }

  // 载荷字段合法性校验
  if (
    payload.ver !== 1 ||
    typeof payload.keyId !== "string" ||
    typeof payload.deviceId !== "string" ||
    typeof payload.expiresAt !== "number" ||
    typeof payload.features !== "number" ||
    typeof payload.issuedAt !== "number"
  ) {
    auditLicenseEvent("invalid_payload")
    return { status: "invalid", features: 0 }
  }

  // 3. 设备绑定校验
  const currentDeviceId = machineId()
  if (payload.deviceId !== currentDeviceId) {
    auditLicenseEvent("device_mismatch")
    return { status: "invalid", features: 0 }
  }

  // 4. 过期检查
  const now = Date.now()
  if (payload.expiresAt !== 0 && now > payload.expiresAt) {
    auditLicenseEvent("expired")
    return { status: "expired", features: payload.features }
  }

  auditLicenseEvent("valid")
  return { status: "valid", features: payload.features, payload }
}

/** 要求指定功能权限，未通过则打印提示并退出（码 EXIT_CODE_LICENSE_REQUIRED）。 */
export function requireFeature(feature: number): void {
  const state = check()
  if (state.status !== "valid" || !(state.features & feature)) {
    const msg = state.status === "missing"
      ? "未安装 License，请联系管理员获取 License Key 并执行 `gyc license activate <KEY>`"
      : state.status === "expired"
        ? "License 已过期，请联系管理员续期"
        : state.status === "invalid"
          ? "License 无效，请联系管理员重新获取"
          : "未授权此功能，请联系管理员获取 License Key"
    process.stderr.write(msg + "\n")
    process.exit(EXIT_CODE_LICENSE_REQUIRED)
  }
}

/** 判断是否具备基础功能权限（所有命令的最小守卫）。 */
export function requireBase(): void {
  requireFeature(FEATURE_BASE)
}
