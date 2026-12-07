// 客户端内嵌 Ed25519 签名公钥，用于验证 License Key 签名。
// 私钥仅留在离线生成工具 scripts/gen-license.mjs，不入仓库，不随安装包分发。
// 本密钥为首版测试密钥，发布前应替换为正式生产密钥。
export const LICENSE_SIGN_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAe55/WVIN9poBMP+/ZDr3d47v/BfwJTcz7ah99wNsMUE=
-----END PUBLIC KEY-----`

// License 载荷 AES-256-GCM 内容加密密钥（32 字节，十六进制）。
// 客户端需持有此密钥以解密 License 载荷；与 gen-license.mjs 保持一致。
// 本密钥为首版测试密钥，发布前应替换为正式生产密钥。
export const LICENSE_CONTENT_KEY_HEX = "6cb437a6e9d96fa7d945f84b60aa54b7478e4a15a6aecb278b1ac379207c2593"
