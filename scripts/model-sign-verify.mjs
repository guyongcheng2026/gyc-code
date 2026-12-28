// 模型文件数字签名校验（7.4-P1）
//
// 用法:
//   bun scripts/model-sign-verify.mjs <model-file> <signature-file> <public-key-file>
//
// 对模型文件进行数字签名校验，确保模型来源可信、未被篡改。
// 禁止使用未签名或签名验证失败的模型文件。
import { readFileSync, existsSync } from "fs"
import { createPublicKey, verify } from "node:crypto"

function main() {
  const [modelFile, sigFile, pubKeyFile] = process.argv.slice(2)
  if (!modelFile || !sigFile || !pubKeyFile) {
    console.error("用法: bun scripts/model-sign-verify.mjs <model-file> <signature-file> <public-key-file>")
    process.exit(1)
  }

  if (!existsSync(modelFile)) {
    console.error(`[model-sign-verify] 模型文件不存在：${modelFile}`)
    process.exit(1)
  }
  if (!existsSync(sigFile)) {
    console.error(`[model-sign-verify] 签名文件不存在：${sigFile}`)
    process.exit(1)
  }
  if (!existsSync(pubKeyFile)) {
    console.error(`[model-sign-verify] 公钥文件不存在：${pubKeyFile}`)
    process.exit(1)
  }

  const modelData = readFileSync(modelFile)
  const signature = readFileSync(sigFile)
  const publicKeyPem = readFileSync(pubKeyFile, "utf8")

  try {
    const publicKey = createPublicKey(publicKeyPem)
    // Ed25519 不能指定摘要算法（verify 算法参数必须传 null），RSA/ECDSA 用 sha256
    const algorithm = publicKey.asymmetricKeyType === "ed25519" ? null : "sha256"
    const valid = verify(algorithm, modelData, publicKey, signature)

    if (valid) {
      console.log(`[model-sign-verify] 模型文件签名验证通过：${modelFile}`)
      process.exit(0)
    } else {
      console.error(`[model-sign-verify] 模型文件签名验证失败：${modelFile}`)
      process.exit(1)
    }
  } catch (err) {
    console.error(`[model-sign-verify] 验证失败：${err.message}`)
    process.exit(1)
  }
}

main()
