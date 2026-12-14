import { LayerNode } from "@gyccode/core/effect/layer-node"
import { Cause, Duration, Effect, Layer, Schedule, Schema, Semaphore, Context } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { formatPatch, structuredPatch } from "diff"
import path from "path"
import { AppProcess } from "@gyccode/core/process"
import { InstanceState } from "@/effect/instance-state"
import { FSUtil } from "@gyccode/core/fs-util"
import { Hash } from "@gyccode/core/util/hash"
import { EffectFlock } from "@gyccode/core/util/effect-flock"
import { Config } from "@/config/config"
import { Global } from "@gyccode/core/global"
import { Info } from "@gyccode/schema/file-diff"

export const Patch = Schema.Struct({
  hash: Schema.String,
  files: Schema.mutable(Schema.Array(Schema.String)),
})
export type Patch = typeof Patch.Type

export const FileDiff = Info
export type FileDiff = typeof FileDiff.Type

const prune = "7.days"
const limit = 2 * 1024 * 1024
const core = ["-c", "core.longpaths=true", "-c", "core.symlinks=true"]
const cfg = ["-c", "core.autocrlf=false", ...core]
const quote = [...cfg, "-c", "core.quotepath=false"]
interface GitResult {
  readonly code: ChildProcessSpawner.ExitCode
  readonly text: string
  readonly stderr: string
  /** 子进程启动/执行层面的错误（如 git 不存在、权限不足）。为 undefined 表示 git 正常退出。 */
  readonly error?: string
}

type State = Omit<Interface, "init">

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly cleanup: () => Effect.Effect<void>
  readonly track: () => Effect.Effect<string | undefined>
  readonly patch: (hash: string) => Effect.Effect<Patch>
  readonly restore: (snapshot: string) => Effect.Effect<void>
  readonly revert: (patches: Patch[]) => Effect.Effect<void>
  readonly diff: (hash: string) => Effect.Effect<string>
  readonly diffFull: (from: string, to: string) => Effect.Effect<FileDiff[]>
  /**
   * P0-2（对标指标 8）：把当前索引固化成一条**真正的 commit**，返回其 hash。
   *
   * 此前 track() 只 `write-tree`——存的是裸 tree 对象，没有 commit、没有
   * 父子关系、也没有 message。tree 能支撑「本轮改了什么」的 diff，但撑不起
   * 「一整轮任务」这个粒度的回退：用户/模型拿到一串互不相关的 tree hash，
   * 不知道哪几个属于同一轮，也无法整体回到某轮之前。
   *
   * 建 commit 后，影子仓库就有了历史，`revertToCommit` 能按轮次回退。
   * 刻意不碰 HEAD、不动分支指针：影子仓库是 gyc 的私产，保持 detach 状态
   * 才能避免和用户真实仓库的提交历史互相污染。
   *
   * 无变更时返回 undefined（不制造空提交）。
   */
  readonly commit: (message: string) => Effect.Effect<string | undefined>
  /** 列出影子仓库的 commit 历史（时间序，旧→新），供 UI/工具展示可回退的轮次。 */
  readonly history: (limit: number) => Effect.Effect<{ hash: string; message: string; time: number }[]>
  /** 回退到指定 commit 的内容（不影响用户真实仓库）。 */
  readonly revertToCommit: (hash: string) => Effect.Effect<void>
  /**
   * 任务收尾时自动固化一轮快照（对标 P0-2 的「每任务自动 commit」接线点）。
   *
   * 与 `commit` 同语义，单独命名是为了让调用方的意图自解释：无变更或 message 为空
   * 时同样返回 undefined，调用方据此静默跳过即可。
   */
  readonly commitTaskEnd: (message: string) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/Snapshot") {}

/**
 * P0-2：gyc 私有的任务历史 ref。
 *
 * 刻意不用 HEAD/分支：影子仓库与用户真实仓库共享 objects（`alternates`），
 * 在这里动分支指针会连带影响用户仓库。用独立 ref 存放每轮任务的 commit，
 * 既能按轮回退，又与用户历史彻底隔离。
 */
const TASK_REF = "refs/gyc/task"

/** history 输出用 unit separator 分隔三段，避免 message 里含分隔符时解析错位。 */
const FIELD_SEP = "\u001f"

// 快照目录级别的 git 互斥锁。放在模块作用域而不是 layer 内部：同一进程内多个
// layer 实例（多项目/多 worktree 并发）必须共用同一把锁，否则各自的 Map 互不可见，
// 同一 gitdir 上的 add/rm 会并发写 index 导致快照错乱。
// 用 refs 引用计数回收：锁一旦没人用就从表里删掉，避免长进程里按项目数无限增长。
type LockEntry = { sem: Semaphore.Semaphore; refs: number }
const locks = new Map<string, LockEntry>()

const lock = (key: string) => {
  const hit = locks.get(key)
  if (hit) {
    hit.refs++
    return hit.sem
  }
  const next: LockEntry = { sem: Semaphore.makeUnsafe(1), refs: 1 }
  locks.set(key, next)
  return next.sem
}

/** 归还一次引用；归零时移出表，下次按需重建。 */
const releaseLock = (key: string) => {
  const entry = locks.get(key)
  if (!entry) return
  entry.refs--
  if (entry.refs <= 0) locks.delete(key)
}

const layer: Layer.Layer<Service, never, FSUtil.Service | AppProcess.Service | Config.Service | EffectFlock.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const appProcess = yield* AppProcess.Service
    const config = yield* Config.Service
    const flock = yield* EffectFlock.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("Snapshot.state")(function* (ctx) {
        const state = {
          directory: ctx.directory,
          worktree: ctx.worktree,
          gitdir: path.join(Global.Path.data, "snapshot", ctx.project.id, Hash.fast(ctx.worktree)),
          vcs: ctx.project.vcs,
        }

        const args = (cmd: string[]) => ["--git-dir", state.gitdir, "--work-tree", state.worktree, ...cmd]

        const encodeNulTerminatedPaths = (files: string[]) => files.join("\0") + "\0"
        const encodeTopLevelLiteralPathspecs = (files: string[]) =>
          encodeNulTerminatedPaths(files.map((file) => `:(top,literal)${file}`))

        const git = Effect.fnUntraced(
          function* (cmd: string[], opts?: { cwd?: string; env?: Record<string, string>; stdin?: string }) {
            const result = yield* appProcess.run(
              ChildProcess.make("git", cmd, { cwd: opts?.cwd, env: opts?.env, extendEnv: true }),
              { stdin: opts?.stdin },
            )
            return {
              code: ChildProcessSpawner.ExitCode(result.exitCode),
              text: result.stdout.toString("utf8"),
              stderr: result.stderr.toString("utf8"),
            } satisfies GitResult
          },
          Effect.catch((err) =>
            Effect.succeed({
              code: ChildProcessSpawner.ExitCode(-1),
              text: "",
              stderr: err instanceof Error ? err.message : String(err),
              error: err instanceof Error ? err.message : String(err),
            }),
          ),
        )

        const ignore = Effect.fnUntraced(function* (files: string[]) {
          if (!files.length) return new Set<string>()
          // check-ignore treats a leading colon as pathspec magic but accepts and echoes a protective ./ prefix.
          const checkIgnorePaths = files.map((item) => (item.startsWith(":") ? `./${item}` : item))
          const check = yield* git(
            [
              ...quote,
              "--git-dir",
              path.join(state.worktree, ".git"),
              "--work-tree",
              state.worktree,
              "check-ignore",
              "--no-index",
              "--stdin",
              "-z",
            ],
            {
              cwd: state.worktree,
              stdin: encodeNulTerminatedPaths(checkIgnorePaths),
            },
          )
          if (check.code !== 0 && check.code !== 1) return new Set<string>()
          return new Set(
            check.text
              .split("\0")
              .filter(Boolean)
              .map((item) => (item.startsWith("./:") ? item.slice(2) : item)),
          )
        })

        const drop = Effect.fnUntraced(function* (files: string[]) {
          if (!files.length) return
          const result = yield* git(
            [
              ...cfg,
              ...args(["rm", "--cached", "-f", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"]),
            ],
            {
              cwd: state.worktree,
              stdin: encodeTopLevelLiteralPathspecs(files),
            },
          )
          if (result.code !== 0) {
            yield* Effect.logWarning("failed to drop snapshot files", {
              exitCode: result.code,
              stderr: result.stderr,
              count: files.length,
            })
          }
        })

        const stage = Effect.fnUntraced(function* (files: string[]) {
          if (!files.length) return
          const result = yield* git(
            [...cfg, ...args(["add", "--all", "--sparse", "--pathspec-from-file=-", "--pathspec-file-nul"])],
            {
              cwd: state.worktree,
              stdin: encodeTopLevelLiteralPathspecs(files),
            },
          )
          if (result.code === 0) return
          yield* Effect.logWarning("failed to add snapshot files", {
            exitCode: result.code,
            stderr: result.stderr,
          })
        })

        const exists = (file: string) => fs.exists(file).pipe(Effect.orDie)
        const read = (file: string) => fs.readFileString(file).pipe(Effect.catch(() => Effect.succeed("")))
        const remove = (file: string) => fs.remove(file).pipe(Effect.catch(() => Effect.void))
        const locked = <A, E, R>(fx: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            return yield* flock.withLock(state.gitdir)(
              lock(state.gitdir).withPermits(1)(fx),
            )
          }).pipe(Effect.orDie, Effect.ensuring(Effect.sync(() => releaseLock(state.gitdir))))
        // 缓存最近一次 write-tree 结果：add() 返回 false（无变更）时直接复用，
        // 避免每次 step-finish 都启动 git write-tree 进程（磁盘 I/O 热点）。
        let lastTreeHash: string | undefined

        const enabled = Effect.fnUntraced(function* () {
          if (state.vcs !== "git") return false
          return (yield* config.get()).snapshot !== false
        })

        const excludes = Effect.fnUntraced(function* () {
          const result = yield* git(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
            cwd: state.worktree,
          })
          const file = result.text.trim()
          if (!file) return
          if (!(yield* exists(file))) return
          return file
        })

        const sync = Effect.fnUntraced(function* (list: string[] = []) {
          const file = yield* excludes()
          const target = path.join(state.gitdir, "info", "exclude")
          const text = [
            file ? (yield* read(file)).trimEnd() : "",
            ...list.map((item) => `/${item.replaceAll("\\", "/")}`),
          ]
            .filter(Boolean)
            .join("\n")
          yield* fs.ensureDir(path.join(state.gitdir, "info")).pipe(Effect.orDie)
          yield* fs.writeFileString(target, text ? `${text}\n` : "").pipe(Effect.orDie)
        })

        // Reuse the hashes for the git storage between the original repo and snapshot
        // on huge repos like chromium checkout the git add --all rebuilding the
        // hashes can take minutes. By doing this we eliminating this at all
        const seed = Effect.fnUntraced(function* () {
          if (state.vcs !== "git") return

          const commonDir = yield* git(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
            cwd: state.worktree,
          })

          if (commonDir.code !== 0) return
          const source = commonDir.text.trim()
          if (!source || !(yield* exists(source))) return

          // Share the source object database (and the source's own alternates,
          // skipping any that no longer exist) so seeded blobs resolve.
          const sourceObjects = path.join(source, "objects")
          const chained = (yield* read(path.join(sourceObjects, "info", "alternates")))
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
          const alternates: string[] = []
          for (const candidate of [sourceObjects, ...chained]) {
            if (yield* exists(candidate)) alternates.push(candidate)
          }
          if (!alternates.length) return

          yield* fs.ensureDir(path.join(state.gitdir, "objects", "info")).pipe(Effect.orDie)
          yield* fs
            .writeFileString(path.join(state.gitdir, "objects", "info", "alternates"), alternates.join("\n") + "\n")
            .pipe(Effect.orDie)

          // Seed the index from the source repo so already-hashed entries are reused.
          // Best-effort: a missing/incompatible index just falls back to a full add.
          const sourceIndex = path.join(source, "index")
          if (yield* exists(sourceIndex)) {
            yield* fs.copyFile(sourceIndex, path.join(state.gitdir, "index")).pipe(Effect.catch(() => Effect.void))
          }
        })

        const add = Effect.fnUntraced(function* () {
          yield* sync()
          const [diff, other] = yield* Effect.all(
            [
              git([...quote, ...args(["diff-files", "--name-only", "-z", "--", "."])], {
                cwd: state.directory,
              }),
              git([...quote, ...args(["ls-files", "--full-name", "--others", "--exclude-standard", "-z", "--", "."])], {
                cwd: state.directory,
              }),
            ],
            { concurrency: 2 },
          )
          if (diff.code !== 0 || other.code !== 0) {
            yield* Effect.logWarning("failed to list snapshot files", {
              diffCode: diff.code,
              diffStderr: diff.stderr,
              otherCode: other.code,
              otherStderr: other.stderr,
            })
            return false
          }

          const tracked = diff.text.split("\0").filter(Boolean)
          const untracked = other.text.split("\0").filter(Boolean)
          const all = Array.from(new Set([...tracked, ...untracked]))
          if (!all.length) return false

          // Resolve source-repo ignore rules against the exact candidate set.
          // --no-index keeps this pattern-based even when a path is already tracked.
          const ignored = yield* ignore(all)

          // Remove newly-ignored files from snapshot index to prevent re-adding
          if (ignored.size > 0) {
            const ignoredFiles = Array.from(ignored)
            yield* Effect.logDebug("removing gitignored files from snapshot", { count: ignoredFiles.length })
            yield* drop(ignoredFiles)
          }

          const allow = all.filter((item) => !ignored.has(item))
          // 全部被 ignore：若 drop() 移除过索引条目则索引已变，需 write-tree
          if (!allow.length) return ignored.size > 0

          // 仅对未跟踪且未被 ignore 的候选做 stat：large 集合只被 untracked
          // 侧消费（block），对已跟踪文件 stat 是纯浪费——每次 step-finish
          // 的候选全量 stat 是 HDD 上的磁头寻道热点。
          const candidates = untracked.filter((item) => !ignored.has(item))
          const large = new Set(
            (yield* Effect.all(
              candidates.map((item) =>
                fs
                  .stat(path.join(state.worktree, item))
                  .pipe(Effect.catch(() => Effect.void))
                  .pipe(
                    Effect.map((stat) => {
                      if (!stat || stat.type !== "File") return
                      const size = typeof stat.size === "bigint" ? Number(stat.size) : stat.size
                      return size > limit ? item : undefined
                    }),
                  ),
              ),
              { concurrency: 8 },
            )).filter((item): item is string => Boolean(item)),
          )
          const block = new Set(candidates.filter((item) => large.has(item)))
          yield* sync(Array.from(block))
          // Stage only the allowed candidate paths so snapshot updates stay scoped.
          yield* stage(allow.filter((item) => !block.has(item)))
          return true
        })

        const cleanup = Effect.fnUntraced(function* () {
          return yield* locked(
            Effect.gen(function* () {
              if (!(yield* enabled())) return
              if (!(yield* exists(state.gitdir))) return
              // --auto：仅当 loose 对象数超过 gc.auto 阈值时才真正 repack，
              // 否则近乎 no-op。避免每小时无条件全量 gc 重写对象库（磁盘发热/噪音主因，
              // 24h 持续运行下尤为明显）。需要 prune 时由真正触发的 gc 一并完成。
              const result = yield* git(args(["gc", "--auto", `--prune=${prune}`]), { cwd: state.directory })
              if (result.code !== 0) {
                yield* Effect.logWarning("cleanup failed", {
                  exitCode: result.code,
                  stderr: result.stderr,
                })
                return
              }
              yield* Effect.logDebug("cleanup", { prune })
            }),
          )
        })

        const track = Effect.fnUntraced(function* () {
          return yield* locked(
            Effect.gen(function* () {
              if (!(yield* enabled())) return undefined
              const existed = yield* exists(state.gitdir)
              const head = path.join(state.gitdir, "HEAD")
              const isValidRepo = existed && (yield* exists(head))
              if (!isValidRepo) {
                // gitdir 不存在或上一次初始化未成功留下空目录（仅含 info/ 等，无 HEAD）：
                // 必须重新执行 git init，否则后续 write-tree 会 `fatal: not a git repository`。
                yield* fs.ensureDir(path.dirname(state.gitdir)).pipe(Effect.orDie)
                yield* fs.ensureDir(state.gitdir).pipe(Effect.orDie)
                const initResult = yield* git(["init"], {
                  env: { GIT_DIR: state.gitdir, GIT_WORK_TREE: state.worktree },
                })
                if (initResult.code !== 0) {
                  yield* Effect.logError("snapshot init failed", {
                    gitdir: state.gitdir,
                    stderr: initResult.stderr,
                  })
                  return undefined
                }
                yield* git(["--git-dir", state.gitdir, "config", "core.autocrlf", "false"])
                yield* git(["--git-dir", state.gitdir, "config", "core.longpaths", "true"])
                yield* git(["--git-dir", state.gitdir, "config", "core.symlinks", "true"])
                yield* git(["--git-dir", state.gitdir, "config", "core.fsmonitor", "false"])
                // Tuning for very large worktrees so the first add stays bounded.
                yield* git(["--git-dir", state.gitdir, "config", "feature.manyFiles", "true"])
                yield* git(["--git-dir", state.gitdir, "config", "index.version", "4"])
                yield* git(["--git-dir", state.gitdir, "config", "index.threads", "true"])
                yield* git(["--git-dir", state.gitdir, "config", "core.untrackedCache", "true"])
                yield* seed()
                yield* Effect.logDebug("initialized")
              }
              const changed = yield* add()
              // 无变更且索引未被 restore/revert 外部改写时，复用上次 write-tree 结果，
              // 避免每个 step-finish 都重复启动 git write-tree 进程（磁盘 I/O 热点）。
              if (!changed && lastTreeHash) {
                yield* Effect.logDebug("tracking (unchanged)", { hash: lastTreeHash })
                return lastTreeHash
              }
              const result = yield* git(args(["write-tree"]), { cwd: state.directory })
              const hash = result.text.trim()
              lastTreeHash = hash
              yield* Effect.logDebug("tracking", { hash, cwd: state.directory, git: state.gitdir })
              return hash
            }),
          )
        })

        const patch = Effect.fnUntraced(function* (hash: string) {
          return yield* locked(
            Effect.gen(function* () {
              yield* add()
              // add() 会把工作区改动写进 git 索引，缓存的 tree hash 随之失效；
              // 不置空的话，下次 track() 在 add() 报告无变更时会返回改动前的旧哈希。
              lastTreeHash = undefined
              const result = yield* git(
                [...quote, ...args(["diff", "--cached", "--no-ext-diff", "--name-only", hash, "--", "."])],
                {
                  cwd: state.directory,
                },
              )
              if (result.code !== 0) {
                yield* Effect.logWarning("failed to get diff", { hash, exitCode: result.code })
                return { hash, files: [] }
              }
              const files = result.text
                .trim()
                .split("\n")
                .map((x) => x.trim())
                .filter(Boolean)

              // Hide ignored-file removals from the user-facing patch output.
              const ignored = yield* ignore(files)

              return {
                hash,
                files: files
                  .filter((item) => !ignored.has(item))
                  .map((x) => path.join(state.worktree, x).replaceAll("\\", "/")),
              }
            }),
          )
        })

        const restore = Effect.fnUntraced(function* (snapshot: string) {
          return yield* locked(
            Effect.gen(function* () {
              yield* Effect.logDebug("restore", { commit: snapshot })
              // read-tree/checkout-index 会改写 git 索引，缓存的 tree hash 失效
              lastTreeHash = undefined
              const result = yield* git([...core, ...args(["read-tree", snapshot])], { cwd: state.worktree })
              if (result.code === 0) {
                const checkout = yield* git([...core, ...args(["checkout-index", "-a", "-f"])], {
                  cwd: state.worktree,
                })
                if (checkout.code === 0) return
                yield* Effect.logError("failed to restore snapshot", {
                  snapshot,
                  exitCode: checkout.code,
                  stderr: checkout.stderr,
                })
                return
              }
              yield* Effect.logError("failed to restore snapshot", {
                snapshot,
                exitCode: result.code,
                stderr: result.stderr,
              })
            }),
          )
        })

        const revert = Effect.fnUntraced(function* (patches: Patch[]) {
          return yield* locked(
            Effect.gen(function* () {
              // checkout-index/checkout 会改写 git 索引，缓存的 tree hash 失效
              lastTreeHash = undefined
              const ops: { hash: string; file: string; rel: string }[] = []
              const seen = new Set<string>()
              for (const item of patches) {
                for (const file of item.files) {
                  if (seen.has(file)) continue
                  seen.add(file)
                  ops.push({
                    hash: item.hash,
                    file,
                    rel: path.relative(state.worktree, file).replaceAll("\\", "/"),
                  })
                }
              }

              const single = Effect.fnUntraced(function* (op: (typeof ops)[number]) {
                yield* Effect.logDebug("reverting", { file: op.file, hash: op.hash })
                const result = yield* git([...core, ...args(["checkout", op.hash, "--", op.file])], {
                  cwd: state.worktree,
                })
                if (result.code === 0) return
                const tree = yield* git([...core, ...args(["ls-tree", op.hash, "--", op.rel])], {
                  cwd: state.worktree,
                })
                if (tree.code === 0 && tree.text.trim()) {
                  yield* Effect.logWarning("file existed in snapshot but checkout failed, keeping", {
                    file: op.file,
                    hash: op.hash,
                  })
                  return
                }
                yield* Effect.logDebug("file did not exist in snapshot, deleting", { file: op.file, hash: op.hash })
                yield* remove(op.file)
              })

              const clash = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

              for (let i = 0; i < ops.length; ) {
                const first = ops[i]!
                const run = [first]
                let j = i + 1
                // Only batch adjacent files when their paths cannot affect each other.
                while (j < ops.length && run.length < 100) {
                  const next = ops[j]!
                  if (next.hash !== first.hash) break
                  if (run.some((item) => clash(item.rel, next.rel))) break
                  run.push(next)
                  j += 1
                }

                if (run.length === 1) {
                  yield* single(first)
                  i = j
                  continue
                }

                const tree = yield* git(
                  [...core, ...args(["ls-tree", "--name-only", first.hash, "--", ...run.map((item) => item.rel)])],
                  {
                    cwd: state.worktree,
                  },
                )

                if (tree.code !== 0) {
                  yield* Effect.logDebug("batched ls-tree failed, falling back to single-file revert", {
                    hash: first.hash,
                    files: run.length,
                  })
                  for (const op of run) {
                    yield* single(op)
                  }
                  i = j
                  continue
                }

                const have = new Set(
                  tree.text
                    .trim()
                    .split("\n")
                    .map((item) => item.trim())
                    .filter(Boolean),
                )
                const list = run.filter((item) => have.has(item.rel))
                if (list.length) {
                  yield* Effect.logDebug("reverting", { hash: first.hash, files: list.length })
                  const result = yield* git(
                    [...core, ...args(["checkout", first.hash, "--", ...list.map((item) => item.file)])],
                    {
                      cwd: state.worktree,
                    },
                  )
                  if (result.code !== 0) {
                    yield* Effect.logDebug("batched checkout failed, falling back to single-file revert", {
                      hash: first.hash,
                      files: list.length,
                    })
                    for (const op of run) {
                      yield* single(op)
                    }
                    i = j
                    continue
                  }
                }

                for (const op of run) {
                  if (have.has(op.rel)) continue
                  yield* Effect.logDebug("file did not exist in snapshot, deleting", { file: op.file, hash: op.hash })
                  yield* remove(op.file)
                }

                i = j
              }
            }),
          )
        })

        const diff = Effect.fnUntraced(function* (hash: string) {
          return yield* locked(
            Effect.gen(function* () {
              yield* add()
              const result = yield* git([...quote, ...args(["diff", "--cached", "--no-ext-diff", hash, "--", "."])], {
                cwd: state.worktree,
              })
              if (result.code !== 0) {
                yield* Effect.logWarning("failed to get diff", {
                  hash,
                  exitCode: result.code,
                  stderr: result.stderr,
                })
                return ""
              }
              return result.text.trim()
            }),
          )
        })

        /**
         * P0-2：把当前索引固化成 commit。
         *
         * 关键点是**不碰 HEAD、不动分支指针**——影子仓库与用户真实仓库共享
         * objects（`alternates`），若在这里 checkout/move 分支，用户仓库的
         * 状态会被污染。用 `commit-tree` 直接构造 commit 对象，HEAD 保持不动，
         * 历史只存在于 gyc 自己的 ref（refs/gyc/task）下。
         */
        const commit = Effect.fnUntraced(function* (message: string) {
          return yield* locked(
            Effect.gen(function* () {
              const text = message.trim()
              if (!text) {
                yield* Effect.logWarning("commit message 为空，跳过")
                return undefined
              }
              const changed = yield* add()
              if (!changed) {
                yield* Effect.logDebug("commit skipped (no changes)")
                return undefined
              }
              const tree = yield* git(args(["write-tree"]), { cwd: state.worktree })
              if (tree.code !== 0) {
                yield* Effect.logWarning("write-tree 失败，无法建 commit", { stderr: tree.stderr })
                return undefined
              }
              const treeHash = tree.text.trim()
              // 父提交取该 ref 当前指向；首次则无父，形成一条独立历史。
              const head = yield* git(args(["rev-parse", "--verify", "--quiet", TASK_REF]), {
                cwd: state.worktree,
              })
              const parent = head.code === 0 ? head.text.trim() : undefined
              const created = yield* git(args(["commit-tree", treeHash]), {
                cwd: state.worktree,
                stdin: text,
              })
              if (created.code !== 0) {
                yield* Effect.logWarning("commit-tree 失败", { stderr: created.stderr })
                return undefined
              }
              const commitHash = created.text.trim()
              // 推进 gyc 私有 ref，形成可回退的历史
              const update = yield* git(args(["update-ref", TASK_REF, commitHash, ...(parent ? [parent] : [])]), {
                cwd: state.worktree,
              })
              if (update.code !== 0) {
                // CAS（compare-and-swap）失败说明并发下 ref 已被别人推进，
                // 此处返回 commitHash 就是一个「游离 commit」——对象存在但不在任何
                // 历史链上：history 看不到它，revertToCommit 之外的路径也引用不到，
                // 而调用方会当成「快照成功」继续往下走。必须当作失败。
                yield* Effect.logWarning("update-ref 失败，历史未推进", {
                  stderr: update.stderr,
                  hash: commitHash,
                })
                return undefined
              }
              yield* Effect.logDebug("committed", { hash: commitHash, parent, tree: treeHash })
              return commitHash
            }),
          )
        })

        const history = Effect.fnUntraced(function* (limit: number) {
          return yield* locked(
            Effect.gen(function* () {
              const n = Math.min(Math.max(1, Math.floor(limit)), 200)
              // 分隔符用 %x1f（unit separator），与下方 split 的 FIELD_SEP 同一个字符；
              // message 里若含换行会被按行切开，故用 --pretty 的定长字段而非自由文本。
              const result = yield* git(
                args(["log", `-${n}`, "--reverse", `--pretty=format:%H%x1f%s%x1f%ct`, TASK_REF]),
                { cwd: state.worktree },
              )
              // ref 还不存在（尚未 commit 过）不是错误，返回空历史即可
              if (result.code !== 0) return []
              return result.text
                .split("\n")
                .filter(Boolean)
                .map((line) => {
                  const [hash, msg, time] = line.split(FIELD_SEP)
                  return { hash: hash ?? "", message: msg ?? "", time: Number(time ?? 0) * 1000 }
                })
                .filter((row) => row.hash !== "")
            }),
          )
        })

        const revertToCommit = Effect.fnUntraced(function* (hash: string) {
          yield* locked(
            Effect.gen(function* () {
              const verify = yield* git(args(["cat-file", "-e", `${hash}^{commit}`]), { cwd: state.worktree })
              if (verify.code !== 0) {
                yield* Effect.logWarning("目标 commit 不存在", { hash, stderr: verify.stderr })
                return
              }
              const changed = yield* add()
              if (!changed) {
                yield* Effect.logDebug("无需回退（工作区无改动）")
                return
              }
              // 只改工作区与索引，不动 HEAD、不动任何分支指针
              const checkout = yield* git(args(["checkout", hash, "--", "."]), { cwd: state.worktree })
              if (checkout.code !== 0) {
                yield* Effect.logWarning("回退失败", { hash, stderr: checkout.stderr })
              }
            }),
          )
        })

        const diffFull = Effect.fnUntraced(function* (from: string, to: string) {
          return yield* locked(
            Effect.gen(function* () {
              type Row = {
                file: string
                status: "added" | "deleted" | "modified"
                binary: boolean
                additions: number
                deletions: number
              }

              type Ref = {
                file: string
                side: "before" | "after"
                ref: string
              }

              const show = Effect.fnUntraced(function* (row: Row) {
                if (row.binary) return ["", ""]
                if (row.status === "added") {
                  return [
                    "",
                    yield* git([...cfg, ...args(["show", `${to}:${row.file}`])]).pipe(Effect.map((item) => item.text)),
                  ]
                }
                if (row.status === "deleted") {
                  return [
                    yield* git([...cfg, ...args(["show", `${from}:${row.file}`])]).pipe(
                      Effect.map((item) => item.text),
                    ),
                    "",
                  ]
                }
                return yield* Effect.all(
                  [
                    git([...cfg, ...args(["show", `${from}:${row.file}`])]).pipe(Effect.map((item) => item.text)),
                    git([...cfg, ...args(["show", `${to}:${row.file}`])]).pipe(Effect.map((item) => item.text)),
                  ],
                  { concurrency: 2 },
                )
              })

              const load = Effect.fnUntraced(
                function* (rows: Row[]) {
                  const refs = rows.flatMap((row) => {
                    if (row.binary) return []
                    if (row.status === "added")
                      return [{ file: row.file, side: "after", ref: `${to}:${row.file}` } satisfies Ref]
                    if (row.status === "deleted") {
                      return [{ file: row.file, side: "before", ref: `${from}:${row.file}` } satisfies Ref]
                    }
                    return [
                      { file: row.file, side: "before", ref: `${from}:${row.file}` } satisfies Ref,
                      { file: row.file, side: "after", ref: `${to}:${row.file}` } satisfies Ref,
                    ]
                  })
                  if (!refs.length) return new Map<string, { before: string; after: string }>()

                  const batch = yield* appProcess.run(
                    ChildProcess.make("git", [...cfg, ...args(["cat-file", "--batch"])], {
                      cwd: state.directory,
                      extendEnv: true,
                    }),
                    { stdin: refs.map((item) => item.ref).join("\n") + "\n" },
                  )
                  if (batch.exitCode !== 0) {
                    yield* Effect.logWarning(
                      "git cat-file --batch failed during snapshot diff, falling back to per-file git show",
                      {
                        stderr: batch.stderr.toString("utf8"),
                        refs: refs.length,
                      },
                    )
                    return
                  }
                  const out = batch.stdout

                  // 降级到逐文件 git show 前记录原因：大 repo 上该路径
                  // 触发频率与性能劣化程度需要可观测，静默降级无法排查。
                  const fail = Effect.fnUntraced(function* (msg: string, extra?: Record<string, string>) {
                    yield* Effect.logWarning(msg, extra ?? {})
                    return undefined
                  })

                  const map = new Map<string, { before: string; after: string }>()
                  const dec = new TextDecoder()
                  let i = 0
                  for (const ref of refs) {
                    let end = i
                    while (end < out.length && out[end] !== 10) end += 1
                    if (end >= out.length) {
                      return yield* fail(
                        "git cat-file --batch returned a truncated header during snapshot diff, falling back to per-file git show",
                      )
                    }

                    const head = dec.decode(out.slice(i, end))
                    i = end + 1
                    const hit = map.get(ref.file) ?? { before: "", after: "" }
                    if (head.endsWith(" missing")) {
                      map.set(ref.file, hit)
                      continue
                    }

                    const match = head.match(/^[0-9a-f]+ blob (\d+)$/)
                    if (!match) {
                      return yield* fail(
                        "git cat-file --batch returned an unexpected header during snapshot diff, falling back to per-file git show",
                        { head },
                      )
                    }

                    const size = Number(match[1])
                    if (!Number.isInteger(size) || size < 0 || i + size >= out.length || out[i + size] !== 10) {
                      return yield* fail(
                        "git cat-file --batch returned truncated content during snapshot diff, falling back to per-file git show",
                        { head },
                      )
                    }

                    const text = dec.decode(out.slice(i, i + size))
                    if (ref.side === "before") hit.before = text
                    if (ref.side === "after") hit.after = text
                    map.set(ref.file, hit)
                    i += size + 1
                  }

                  if (i !== out.length) {
                    return yield* fail(
                      "git cat-file --batch returned trailing data during snapshot diff, falling back to per-file git show",
                    )
                  }

                  return map
                },
                Effect.scoped,
                Effect.catch(() =>
                  Effect.succeed<Map<string, { before: string; after: string }> | undefined>(undefined),
                ),
              )

              const result: FileDiff[] = []
              const status = new Map<string, "added" | "deleted" | "modified">()

              const statuses = yield* git(
                [...quote, ...args(["diff", "--no-ext-diff", "--name-status", "--no-renames", from, to, "--", "."])],
                { cwd: state.directory },
              )

              for (const line of statuses.text.trim().split("\n")) {
                if (!line) continue
                const [code, file] = line.split("\t")
                if (!code || !file) continue
                status.set(file, code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified")
              }

              const numstat = yield* git(
                [...quote, ...args(["diff", "--no-ext-diff", "--no-renames", "--numstat", from, to, "--", "."])],
                {
                  cwd: state.directory,
                },
              )

              const rows = numstat.text
                .trim()
                .split("\n")
                .filter(Boolean)
                .flatMap((line) => {
                  const [adds, dels, file] = line.split("\t")
                  if (!file) return []
                  const binary = adds === "-" && dels === "-"
                  // adds/dels 缺失时原本经 Number.isFinite 归为 0，此处保持同一语义
                  const additions = binary || adds === undefined ? 0 : parseInt(adds)
                  const deletions = binary || dels === undefined ? 0 : parseInt(dels)
                  return [
                    {
                      file,
                      status: status.get(file) ?? "modified",
                      binary,
                      additions: Number.isFinite(additions) ? additions : 0,
                      deletions: Number.isFinite(deletions) ? deletions : 0,
                    } satisfies Row,
                  ]
                })

              // Hide ignored-file removals from the user-facing diff output.
              const ignored = yield* ignore(rows.map((r) => r.file))
              if (ignored.size > 0) {
                const filtered = rows.filter((r) => !ignored.has(r.file))
                rows.length = 0
                rows.push(...filtered)
              }

              const step = 100
              const patch = (file: string, before: string, after: string) =>
                formatPatch(structuredPatch(file, file, before, after, "", "", { context: Number.MAX_SAFE_INTEGER }))

              for (let i = 0; i < rows.length; i += step) {
                const run = rows.slice(i, i + step)
                const text = yield* load(run)

                for (const row of run) {
                  const hit = text?.get(row.file) ?? { before: "", after: "" }
                  const [before, after] = row.binary
                    ? (["", ""] as const)
                    : text
                      ? ([hit.before, hit.after] as const)
                      : yield* show(row)
                  result.push({
                    file: row.file,
                    // show() 与命中值均为字符串数组，解构在类型上含 undefined；
                    // 缺失时与上方 hit 兜底一致取空串，快照 diff 语义不变
                    patch: row.binary ? "" : patch(row.file, before ?? "", after ?? ""),
                    additions: row.additions,
                    deletions: row.deletions,
                    status: row.status,
                  })
                }
              }

              return result
            }),
          )
        })

        yield* cleanup().pipe(
          Effect.catchCause((cause) => Effect.logError("cleanup loop failed", { cause: Cause.pretty(cause) })),
          Effect.repeat(Schedule.spaced(Duration.hours(1))),
          Effect.delay(Duration.minutes(1)),
          Effect.forkScoped,
        )

        return {
          cleanup,
          track,
          patch,
          restore,
          revert,
          diff,
          diffFull,
          commit,
          commitTaskEnd: commit,
          history,
          revertToCommit,
        }
      }),
    )

    return Service.of({
      init: Effect.fn("Snapshot.init")(function* () {
        yield* InstanceState.get(state)
      }),
      cleanup: Effect.fn("Snapshot.cleanup")(function* () {
        return yield* InstanceState.useEffect(state, (s) => s.cleanup())
      }),
      track: Effect.fn("Snapshot.track")(function* () {
        return yield* InstanceState.useEffect(state, (s) => s.track())
      }),
      patch: Effect.fn("Snapshot.patch")(function* (hash: string) {
        return yield* InstanceState.useEffect(state, (s) => s.patch(hash))
      }),
      restore: Effect.fn("Snapshot.restore")(function* (snapshot: string) {
        return yield* InstanceState.useEffect(state, (s) => s.restore(snapshot))
      }),
      revert: Effect.fn("Snapshot.revert")(function* (patches: Patch[]) {
        return yield* InstanceState.useEffect(state, (s) => s.revert(patches))
      }),
      diff: Effect.fn("Snapshot.diff")(function* (hash: string) {
        return yield* InstanceState.useEffect(state, (s) => s.diff(hash))
      }),
      diffFull: Effect.fn("Snapshot.diffFull")(function* (from: string, to: string) {
        return yield* InstanceState.useEffect(state, (s) => s.diffFull(from, to))
      }),
      commit: Effect.fn("Snapshot.commit")(function* (message: string) {
        return yield* InstanceState.useEffect(state, (s) => s.commit(message))
      }),
      /**
       * 任务结束自动快照的薄封装：直接复用 commit 的完整语义
       * （空 message 或工作区无变更时返回 undefined，不产生空快照）。
       */
      commitTaskEnd: Effect.fn("Snapshot.commitTaskEnd")(function* (message: string) {
        return yield* InstanceState.useEffect(state, (s) => s.commit(message))
      }),
      history: Effect.fn("Snapshot.history")(function* (limit: number) {
        return yield* InstanceState.useEffect(state, (s) => s.history(limit))
      }),
      revertToCommit: Effect.fn("Snapshot.revertToCommit")(function* (hash: string) {
        return yield* InstanceState.useEffect(state, (s) => s.revertToCommit(hash))
      }),
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [FSUtil.node, AppProcess.node, Config.node, EffectFlock.node],
})

export * as Snapshot from "."
