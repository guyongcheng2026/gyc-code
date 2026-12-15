import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { DatabaseShape } from "@gyccode/core/database/database"
import { SessionTable } from "@gyccode/core/session/sql"
import { SessionID } from "./schema"

/**
 * 会话模型读取仓库接口。
 *
 * 将会话模型查询的 SQL 细节封装在仓库层，业务层（prompt.ts 的 runLoop）
 * 只依赖接口，便于单元测试 mock 数据库，并便于未来更换存储或增加读缓存。
 */
export interface SessionRepository {
  /** 根据会话 ID 查询当前模型；未找到返回 null。 */
  getSessionModel(sessionID: SessionID): Effect.Effect<{
    id: string
    providerID: string
    variant?: string
  } | null, never, never>
}

/** 基于 drizzle 的 SessionRepository 实现。 */
export function makeSessionRepository(db: DatabaseShape): SessionRepository {
  return {
    getSessionModel(sessionID: SessionID) {
      return db
        .select({ model: SessionTable.model })
        .from(SessionTable)
        .where(sql`${SessionTable.id} = ${sessionID}`)
        .get()
        .pipe(
          Effect.map((row) => {
            if (!row?.model) return null
            return {
              id: row.model.id,
              providerID: row.model.providerID,
              variant: row.model.variant ?? undefined,
            }
          }),
          Effect.orDie,
        )
    },
  }
}
