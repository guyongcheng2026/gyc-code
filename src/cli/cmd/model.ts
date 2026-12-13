// gyc model：列出或切换当前会话使用的模型（等价 /model 斜杠命令）。
import { effectCmd, fail } from "../effect-cmd"
import { Effect } from "effect"
import { ProviderV2 } from "@gyccode/core/provider"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"

export const ModelCommand = effectCmd({
  command: "model [provider/model]",
  describe: "列出可用模型，或切换当前会话的模型",
  builder: (yargs) =>
    yargs
      .positional("provider/model", {
        describe: "目标模型，格式为 provider/model（如 deepseek/deepseek-chat）",
        type: "string",
      })
      .option("session", {
        type: "string",
        describe: "目标会话 ID（缺省当前会话）",
      }),
  handler: Effect.fn("Cli.model")(function* (args) {
    const { Provider } = yield* Effect.promise(() => import("@/provider/provider"))
    const provider = yield* Provider.Service
    const providers = yield* provider.list()
    const target = args["provider/model"] as string | undefined

    if (!target) {
      // 列出全部模型
      for (const [providerID, p] of Object.entries(providers)) {
        for (const modelID of Object.keys(p.models)) {
          process.stdout.write(`${providerID}/${modelID}\n`)
        }
      }
      return
    }

    const [providerID, modelID] = target.split("/")
    if (!providerID || !modelID) {
      return yield* fail(`模型格式非法：${target}，应为 provider/model`)
    }
    const p = providers[providerID as ProviderV2.ID]
    if (!p || !p.models[modelID]) {
      return yield* fail(`未找到模型：${target}`)
    }
    const model = p.models[modelID]

    const sessionID = args.session ? SessionID.make(args.session) : undefined
    if (sessionID) {
      yield* Session.Service.use((svc) =>
        svc.setAgentModel({
          sessionID,
          agent: providerID,
          model: ({ providerID, modelID } as unknown) as NonNullable<Session.Info["model"]>,
          time: Date.now(),
        }),
      )
      process.stdout.write(`已切换会话 ${sessionID.slice(0, 8)} 模型：${target}\n`)
    } else {
      process.stdout.write(
        JSON.stringify(
          {
            providerID,
            modelID,
            priced: model.priced,
            cost: model.cost,
            contextWindow: (model as { contextWindow?: number }).contextWindow,
          },
          null,
          2,
        ) + "\n",
      )
    }
  }),
})
