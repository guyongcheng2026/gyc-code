import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260622202450_simplify_session_input",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(sql.raw(`DELETE FROM \`session_context_epoch\`;`))
      yield* tx.run(sql.raw(`DELETE FROM \`session_input\`;`))
      yield* tx.run(sql.raw(`DELETE FROM \`session_message\`;`))
      yield* tx.run(sql.raw(`DELETE FROM \`event\`;`))
      yield* tx.run(sql.raw(`DELETE FROM \`event_sequence\`;`))
      yield* tx.run(sql.raw(`UPDATE \`session\` SET \`workspace_id\` = NULL WHERE \`workspace_id\` IS NOT NULL;`))
      yield* tx.run(sql.raw(`DELETE FROM \`workspace\`;`))
    })
  },
} satisfies DatabaseMigration.Migration
