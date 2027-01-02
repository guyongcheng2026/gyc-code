import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260611192811_lush_chimera",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(sql.raw(`DROP INDEX IF EXISTS \`credential_connector_active_idx\`;`))
      yield* tx.run(sql.raw(`DROP TABLE \`credential\`;`))
      yield* tx.run(sql.raw(`
        CREATE TABLE \`credential\` (
          \`id\` text PRIMARY KEY,
          \`integration_id\` text,
          \`label\` text NOT NULL,
          \`value\` text NOT NULL,
          \`connector_id\` text,
          \`method_id\` text,
          \`active\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `))
    })
  },
} satisfies DatabaseMigration.Migration
