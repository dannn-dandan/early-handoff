import type { EngineInterface, Register, SessionCompactInput, SessionCompactResult, SessionMessage } from 'claude-code'
import type { Ledger } from '../types'
import { EMPTY, OLD_ROWS, TAIL, TITLES, addLost, addOld, addReply, addSaid, addTools, digest, lastDraftSize, ledgerText, saidInResult, withCount } from './text'

// Where a comment says what Claude Code "will do", it describes behavior seen on Claude Code 2.1.355. That behavior is not guaranteed and may change after an update.
// The numbers were measured on one Mac with the compaction point at about 150K

// Start writing the summary in the background when this many tokens are left before the compaction point. At 150K one summary takes 35-45 s; estimated from measurements, a 30K lead means about 85% of summaries are ready when the point is reached
const LEAD = 30_000
// Write one follow-up when only this many tokens are left. One pass takes 25-35 s; if it is not ready at the point, swap anyway and attach it when it is done
const MORE_LEAD = 10_000
// The compaction point is this much below the window: change the window, read autoCompactThreshold from the public interface, and the difference is always this number
const GAP = 33_000
// Claude Code prepares a summary ahead of time only when the window is 200K or more, starting at about 150K, and it looks at the window as it is right now. When the user's window is smaller (for example 183000, which compacts at 150K),
// raise the window temporarily to at least this size once the full summary is written, so that Claude Code starts preparing; then put the window back. On its next step the engine sees it is already past the line and swaps in the prepared one, with no wait
const LIFT = 200_000
const SPARE_FROM = 150_000
// This many steps past the compaction point and Claude Code still has not prepared anything: stop waiting and ask for a placeholder on the spot, about 3 s
const LAG = 3
// A placeholder takes 1-3 s to write; if there is no answer after this long, assume it is not coming
const ASK_MS = 20_000
// At the point but not written yet: do not compact. The conversation goes on, and the swap happens once the summary is ready
// Go at most this far past the point; in measurements, 90 s added at most 97K
const OVER = 100_000
// Do not put it off when the model's own limit is closer than this, or the next big step may not fit. So with a 200K-limit model, compaction always happens at the point and is never put off
const ROOM = 200_000
// From this compaction point up, the summary is left entirely to Claude Code; this plugin only attaches the ledger after it
const NATIVE_FROM = 250_000
// A background write that takes this long is treated as stuck: cancel and rewrite. Normal times are 35-64 s for a full summary and 25-35 s for a follow-up; nobody is waiting, so leave room for a slow network
const HUNG_MS = { job: 150_000, more: 120_000 } as const
// When it really has to wait on the spot (manual /compact, or too far past the point), wait at most until the write has run this long
const WAIT_MS = { job: 90_000, more: 30_000 } as const
// After this many failures in a row, stop writing and hand over to Claude Code
const TRIES = 3
// Claude Code's own summary is only a shell: have Claude Code write a placeholder, and replace that with the real text when the row is stored.
// When Claude Code prepares ahead of time, the placeholder is written then (the "spare"), and the swap at the point takes tens of milliseconds; with no spare, ask for a placeholder on the spot, about 3 s
const MARK = '【正文占位】'
// The spare is saved to disk. If the app restarts and this plugin does not load, Claude Code will use it as a real summary, so the placeholder itself must say what to do
const SPARE_MARK =
  '【正文占位。看到这句，说明交接摘要没换上，用户之前说过什么、做到哪一步，你现在都不知道。先用工具翻下面那份完整记录：找出用户说过的每句话，再读最后一段。翻完才能回答、才能动手】'
const HOLE = /【正文占位[^】]*】/
const hold = (mark: string): string => `真正的摘要由插件换上。整个回复只写 <summary>${mark}</summary>，不要分析，不要分小节。`
// With a spare, the answer normally comes back in 10 ms; if it takes this long, Claude Code did not accept the spare and is writing a full summary from scratch, which takes tens of seconds, so ask for a temporary placeholder instead
const SPARE_MS = 1_000
// Send this when handing back to Claude Code: with instructions it writes afresh and will not use the prepared placeholder as the summary
const FULL = '按平常的要求写一份完整的摘要。'
const HUMAN = new Set(['composer', 'bridge', 'sdk', 'unclassified'])
const LEDGER = { plugin: 'early-handoff', key: 'ledger' } as const
// One line on how the last compaction went, kept with the transcript: look here when compaction feels slow
const LAST = { plugin: 'early-handoff', key: 'last' } as const
// Not kept with the transcript: it survives a plugin hot reload and is gone when the process restarts, which is how the two are told apart
const ALIVE = { plugin: 'early-handoff', key: 'alive' } as const
const BOOT = new Date().toISOString()

// One background write. anchor: the last row it covers (that row's id); text: null while still writing
type Job = { anchor: string; size: number; startedAt: number; text: string | null; stop: AbortController }
type Slot = 'job' | 'more'
// room: the maximum number of characters to copy from the later steps
type Draft = { text: string; after: readonly SessionMessage[]; room: number }

const state = {
  job: null as Job | null, // the full summary
  more: null as Job | null, // the follow-up written close to the point: new progress and what was missed
  late: null as Job | null, // a follow-up still being written at swap time; appended to the conversation when done
  spare: undefined as string | undefined, // which row the conversation was at when Claude Code prepared the placeholder; undefined if none, or already used
  askedAt: 0, // when Claude Code started preparing; 0 if it is not
  lag: 0, // steps taken past the compaction point with nothing prepared yet
  window: null as number | null, // the size the window is temporarily raised to; null means the user's own value
  fails: 0, // writes failed in a row
  retryAt: 0, // after a failed write, retry only after this time
  threshold: 0, // the user's compaction point, not the raised one
  size: 0, // size of the latest request
  anchor: undefined as string | undefined, // the last row sent in the latest request
  dueSize: 0, // size when the compaction point was first passed; 0 if not passed yet
  puts: 0, // times put off since reaching the point
  isFilled: false, // whether recovering missed messages has been tried; once per process
  kept: null as Ledger | null, // the ledger as it was when this session opened
  // Text waiting to be written into the compaction row. isSwap: replace the placeholder with it; otherwise append it after Claude Code's summary
  pending: null as { text: string; isSwap: boolean } | null,
}

const PROMPT = `对话快到长度上限了，前面的内容马上会被清掉。现在写一份交接摘要给之后的你：那时你只看得到这份摘要、程序另附的账本（用户每句原话、任务清单、改过的文件、你最近两轮的回复）和最近几步，别的都看不到。

直接写正文：不调用工具，不写开场白，不带语气词和表情符号。账本里会有的不用整段重抄，你写的是要理解了才写得出来的部分。每一条都写具体：名字、完整路径、原样的数字、版本号和编号、能直接运行的命令、结论；不写“已优化”“相关文件”这类空话。没核实过的写明“没确认”。有多少写多少，不凑字数；全文最长 7000 字，装不下时先把已经做完、以后用不到细节的事压成一行（结果和东西在哪），约束、现行的决定和没做完的事不许压。按这个顺序：

## 1. 现在在做什么
要达到的结果、为什么做、怎样算完成；做到哪一步，正在处理的是哪一个、哪一条。
## 2. 仍然有效的决定和约束
用户定下的、不许做的、要先问的，逐条写，关键措辞照抄。选定了哪个方案、名字、版本，写最后定的那个；改过的写成“现在是 X（原来是 Y，已作废）”。
## 3. 查到的事实和做出的结果
还会用到的数字、路径、名称、接口、命令、结论，各自从哪来、验证过没有、怎么验证的。读过的文件和网页以后还能重新打开，不搬它的内容：一份写两三行，在哪、讲什么、看到哪，加上已经用到或马上要用的那几条。重开不了的（用户贴进来的、命令跑出来的）才把要用的内容写进来。
## 4. 走不通的路和出过的错
现象、原因、最后怎么解决的，三样写全，免得再试一遍。用户哪里没看懂、换成什么说法才懂，也写这里。
## 5. 还没做完的事
答应过用户的、排队的、搁置的，每件写清等谁、等什么、动手前要先做什么。
## 6. 紧接着的下一步
下一个动作具体是什么，做完怎么检查。

前面如果已经有一份交接摘要，它也会被清掉，而且这是你最后一次看到它：从头到尾逐条过一遍，仍然有效的每一条都搬过来，具体的名字、数字、路径、编号一个不丢；只有已经被推翻、或者确实再也用不上的才删。`

// Each summary carries over the previous one. If nothing is ever removed, it gets longer every time: slower to write, and less room to work in after compaction
const LONG = 6_000
const shrink = (size: number) => `\n\n程序量过，上一份交接摘要有 ${size} 字，偏长了。这次加上新内容，全文也要压回 7000 字以内：先压第 3 节，读过的资料每份只留两三行，早就做完的事一件一行；第 2、5 节照旧逐条搬，不压。`

// The plugin was installed in the middle of a conversation: the ledger has none of the earlier messages, so the summary has to cover them in full
const PARTIAL = '\n\n注意：账本是从对话中途才开始记的，更早的用户原话不在里面。用户更早提过的要求、回答和偏好，在第 2 节逐条写全，关键的话照抄。'

// More steps were taken after the full summary was written: add the new parts, and pick up what the first pass missed.
// In testing, most of what got lost was detail the first pass never wrote; the kinds to check below follow what was lost. Nobody is waiting, so give it enough room
const moreAfter = (draft: string) => `对话马上要到长度上限了。下面这份交接摘要是你刚才写的，压缩后会原样交给之后的你：

<交接摘要>
${draft}
</交接摘要>

现在只补它没有的，分两段写：

### 新进展
写完它以后你又往前走了一截：用户新提的要求、改了的决定；新做完的事和验证结果；新查到的事实（数字、路径、名称、编号照抄；读过的资料只写在哪、看到哪、用上了哪几条）；新的失败（现象、原因、怎么解决的）；新答应的事；现在的下一步。和摘要说法不一样的写成“改成了 X（摘要里写的是 Y）”。没有就写“没有新变化”。
### 漏写的
把整段对话从头到尾过一遍，每一件事都拿去和摘要对一次。它没写、以后又可能用得上或被问到的，都补上：
- 搁置、暂缓、否掉的事：定到了哪一步，为什么停，卡在哪，真要做得先做什么、额外搭什么；提议过、用户还没接的事。
- 答应过用户的做法：具体怎么做，万一不成怎么办。
- 结论是凭什么得出的（哪份资料、哪条命令，还是推断），实测过没有。
- 写好的东西在哪个文件的哪一节；最后改定的写法和名字；检查过、删掉或停掉的东西现在是什么状态。
- 试过没用的办法，换过的说法也算；约好的时间、地点、检查点。
每条一句，具体的名字和数字照抄。会自动重新加载的规矩和偏好、有哪些工具能用、重新打开就能看到的资料内容，都不算漏。没有就写“没有漏”。

直接写条目：不调用工具，不写开场白，不带语气词和表情符号。“新进展”最长 1500 字，“漏写的”最长 2500 字。`

const log = ($: EngineInterface, text: string): void => $.ui.log(text, { to: 'debug' })

// Compacted, cleared, or rewound: everything written before no longer counts. late: the follow-up still being written at swap time is kept
function forget(late: Job | null = null): void {
  for (const j of [state.job, state.more, state.late]) if (j !== late) j?.stop.abort()
  Object.assign(state, { job: null, more: null, late, spare: undefined, askedAt: 0, lag: 0, fails: 0, retryAt: 0, size: 0, anchor: undefined, dueSize: 0, puts: 0 })
}

// If the conversation already has turns, or was already compacted, when the ledger first starts, the plugin was installed midway; the few rows left by /clear do not count
async function blank($: EngineInterface): Promise<Ledger> {
  const rows = await $.session.messages()
  return { ...EMPTY, isPartial: Array.isArray(rows) && rows.some(m => m.role === 'assistant' || m.text.includes(TAIL)) }
}

async function remember($: EngineInterface, change: (l: Ledger) => Ledger): Promise<Ledger> {
  for (;;) {
    const { value, version } = await $.state.get(LEDGER)
    const old = value ?? (await blank($))
    state.kept ??= old
    const next = change(old)
    if (next === old) return old
    const { isSet } = await $.state.set(LEDGER, next, { ifVersion: version, lasts: 'transcript' })
    if (isSet) return next
  }
}

// The ledger may be missing things. Each time a conversation opens, fill it in once from the transcript file in the background; a large transcript can take a few seconds. Two cases:
// the plugin was installed midway, so the earlier messages are missing; or the app closed before a turn finished, so that turn was not saved (the engine saves the ledger at the end of each turn)
async function fillOld($: EngineInterface): Promise<void> {
  const isReload = (await $.state.get(ALIVE)).value === true
  await $.state.set(ALIVE, true)
  const before = await remember($, l => l)
  if (!before.isPartial && isReload) return
  const { transcriptPath } = await $.session.info()
  const r = await $.process.run(['jq', '-ncR', '--arg', 'boot', before.isPartial ? '' : BOOT, OLD_ROWS, transcriptPath], { timeoutMs: 60_000 })
  if (r.exitCode !== 0 || r.isStdoutTruncated) return log($, `漏记的原话没捡回来：${r.stderr.slice(0, 120)}`)
  let isLost = false
  const l = await remember($, l => {
    const next = before.isPartial ? addOld(l, r.stdout) : addLost(l, state.kept ?? l, r.stdout)
    isLost = next !== l
    return next
  })
  if (before.isPartial) log($, `更早的原话捡回来了：现在 ${l.said.length} 条，另有 ${l.dropped} 条太早没放`)
  else if (isLost) log($, `上次没存上的一轮补回来了：原话 ${l.said.length} 条，清单 ${l.plan.length} 项，文件 ${l.files.length} 个`)
}

// A tool result's body is sometimes a string and sometimes a list of parts
const plain = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => (x as { text?: string }).text ?? '').join('\n') : '')

// Change the compaction window to size temporarily; null puts the original back. Only this process's own environment variable changes; the settings file is not touched, and it is gone when the process ends.
// The original value is kept in another environment variable (empty = not set before) that lives and dies with the raised window, so after a plugin hot reload, or in a claude started from this conversation, it can still be put back
async function setWindow($: EngineInterface, size: number | null): Promise<void> {
  const base = await $.env.get('EARLY_HANDOFF_WINDOW')
  if (size === null) {
    if (base === undefined) return
    await $.env.set('CLAUDE_CODE_AUTO_COMPACT_WINDOW', base || undefined)
    await $.env.set('EARLY_HANDOFF_WINDOW', undefined)
    return
  }
  if (base === undefined) await $.env.set('EARLY_HANDOFF_WINDOW', (await $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW')) ?? '')
  await $.env.set('CLAUDE_CODE_AUTO_COMPACT_WINDOW', String(size))
}

const isNear = (): boolean => state.dueSize > 0 || state.threshold - state.size <= LEAD
// Claude Code cannot be counted on to prepare ahead: the compaction point is too small, or it has not started after several steps
const isSpareLost = (): boolean => state.threshold < SPARE_FROM - 5_000 || state.lag >= LAG

// How large a window the engine should see right now; null means the user's own value
function wanted(): number | null {
  if (state.threshold === 0 || state.threshold >= NATIVE_FROM || state.fails >= TRIES || !isNear()) return null
  // No row to write the summary up to yet (just restarted, or reading the usage failed): do not raise. Let the engine ask again on its next step; otherwise it runs all the way to the raised line before compacting
  if (state.anchor === undefined) return null
  // The full summary is not ready: raise the window and hold off. Also keep Claude Code from preparing now: if it prepares too early, every later step is kept as is in the compacted conversation
  if (!state.job?.text) return Math.max(state.threshold, state.dueSize) + OVER + GAP
  // The placeholder is ready too, or Claude Code cannot be counted on: put the window back and compact on the next step
  if (state.spare || isSpareLost()) return null
  // Only the placeholder is missing: Claude Code starts preparing at about 90% of the compaction point, so raise the window until the current size is about 93% of it. Claude Code then starts preparing on the next step but does not compact yet
  return Math.max(LIFT, state.threshold + GAP, Math.round(Math.max(state.size, state.dueSize) / 0.93) + GAP)
}

// Window changes are queued, one after another
let queue: Promise<void> = Promise.resolve()
function aim($: EngineInterface): Promise<void> {
  const size = wanted()
  if (size !== state.window) {
    state.window = size
    log($, `窗口${size === null ? '放回原来的' : `临时抬到 ${size}`}：当前 ${state.size}，压缩点 ${state.threshold}`)
    queue = queue.then(() => setWindow($, size)).catch(err => log($, `窗口没改成：${String(err).slice(0, 120)}`))
  }
  return queue
}

// Measure the user's compaction point. While the window is raised the reading is not the user's value, so skip
async function measure($: EngineInterface): Promise<void> {
  await queue
  if (state.window !== null) return
  await setWindow($, null) // put back a value raised before a hot reload, or carried in from a parent claude
  state.threshold = (await $.session.usage({ breakdown: 'summary' })).context.breakdown?.autoCompactThreshold ?? 0
}

// Messages after a given row; null if that row is no longer in the conversation (rewound or cleared)
async function rowsAfter($: EngineInterface, rows: readonly SessionMessage[], anchor: string | undefined): Promise<readonly SessionMessage[] | null> {
  const rest = anchor ? await $.session.messages({ after: anchor }) : null
  return Array.isArray(rest) ? rows.slice(rows.length - rest.length) : null
}

async function fullPrompt($: EngineInterface): Promise<string> {
  const { value } = await $.state.get(LEDGER)
  const rows = await $.session.messages()
  const size = Array.isArray(rows) ? lastDraftSize(rows) : 0
  return PROMPT + (size > LONG ? shrink(size) : '') + (value?.isPartial === false ? '' : PARTIAL)
}

// Ask once for the summary on the same conversation, so the cache is used.
// It has to be a streaming call: until calls like model.fork or process.run return, the engine does not handle the user's next message (in testing, the user waited ten-odd seconds after the answer with nothing happening); streaming calls are not affected
async function ask($: EngineInterface, draft: string | null, signal: AbortSignal): Promise<string | null> {
  const t0 = Date.now()
  const what = draft === null ? '摘要' : '新进展'
  let why = ''
  try {
    const prompt = draft === null ? await fullPrompt($) : moreAfter(draft)
    const s = $.model.stream({ from: {}, prompt, effort: 'medium' }, { signal })
    for await (const _ of s); // the result is available only after reading to the end
    const r = await s.result
    if (r.isAnswered && r.text.trim().length > (draft === null ? 200 : 3)) {
      log($, `${what}写好：${r.text.trim().length} 字，${Date.now() - t0} ms，输出 ${r.usage.output_tokens} 个，读缓存 ${r.usage.cache_read_input_tokens}，写缓存 ${r.usage.cache_creation_input_tokens}`)
      return r.text.trim()
    }
    why = r.isAnswered ? '内容太短' : r.reason
  } catch (err) {
    why = String(err).slice(0, 120)
  }
  log($, `${what}没写成：${why}，${Date.now() - t0} ms`)
  return null
}

function fail(slot: Slot, waitMs: number): void {
  state[slot] = null
  state.fails++
  state.retryAt = Date.now() + waitMs
}

const MORE_TITLE = '## 7. 后来补的（和前面不一样的，以这里为准）'

// The follow-up is still being written at swap time: do not wait for it. When done, append it to the conversation; it goes out with the next request. The user does not see this row; the model does
async function addLate($: EngineInterface, text: string): Promise<void> {
  // In the tens of seconds it takes to finish, the user may have cleared or rewound the conversation; if that summary is gone, the old text must not be appended
  const rows = await $.session.messages()
  if (!Array.isArray(rows) || !rows.some(m => m.role === 'user' && m.text.includes(TITLES.draft))) return log($, '补写晚到，但那份摘要已经不在对话里，不接了')
  log($, `补写晚到，接到对话后面：${text.length} 字`)
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: `前面那份交接摘要还有一节，刚写好，不用回应：\n\n${MORE_TITLE}\n${text}` }] } })
}

// Run from a timer: if the user presses Esc to stop the turn, the background summary is not stopped with it
function start($: EngineInterface, slot: Slot, anchor: string, draft: string | null): void {
  const j: Job = { anchor, size: state.size, startedAt: Date.now(), text: null, stop: new AbortController() }
  state[slot] = j
  log($, `开始在后台写${slot === 'job' ? '摘要' : '新进展'}：当前 ${state.size}，压缩点 ${state.threshold}`)
  $.clock.after(1, async () => {
    const text = await ask($, draft, j.stop.signal)
    if (state.late === j) {
      state.late = null
      if (text) await addLate($, text)
      return
    }
    if (state[slot] !== j) return // stuck too long and already replaced, or the conversation was cleared
    if (text === null) fail(slot, 10_000 * (state.fails + 1))
    else {
      j.text = text
      state.fails = 0
    }
    void push($)
  })
}

const age = (j: Job): number => Date.now() - j.startedAt
const isWriting = (j: Job | null, max: number): boolean => j?.text === null && age(j) < max

// Start whatever is due in the background: the full summary when close to the point, then one follow-up when closer still, to bring it up to date
function work($: EngineInterface): void {
  if (!state.anchor || state.threshold === 0 || state.threshold >= NATIVE_FROM) return
  for (const slot of ['job', 'more'] as const) {
    const j = state[slot]
    if (j?.text !== null || age(j) < HUNG_MS[slot]) continue
    log($, `${slot === 'job' ? '摘要' : '新进展'}写了 ${Math.round(age(j) / 1000)} 秒还没好，掐掉重写`)
    j.stop.abort()
    fail(slot, 0)
  }
  if (state.fails >= TRIES || Date.now() < state.retryAt) return
  if (!state.job) {
    if (isNear()) start($, 'job', state.anchor, null)
  } else if (state.job.text && !state.more && (state.dueSize || state.threshold - state.size <= MORE_LEAD)) start($, 'more', state.anchor, state.job.text)
}

// At the end of every step, each time the point is reached, after each write, and when Claude Code has a placeholder ready, take a look: start what should be written, and raise or restore the window as needed
function push($: EngineInterface): Promise<void> {
  work($)
  return aim($)
}

// Use what is written; null if the row it covers is no longer in the conversation (rewound)
async function take($: EngineInterface, rows: readonly SessionMessage[]): Promise<Draft | null> {
  const draft = state.job?.text
  if (!draft) return null
  const m = state.more?.text ? await rowsAfter($, rows, state.more.anchor) : null
  if (m) return { text: `${draft}\n\n${MORE_TITLE}\n${state.more!.text}`, after: m, room: 9_000 }
  const after = await rowsAfter($, rows, state.job!.anchor)
  return after && { text: draft, after, room: 14_000 }
}

// At the point, can compaction be put off: still far from the model's limit, not too far past the size at the point, and the background has not kept failing.
// On the first ask after a restart there is no row to write the summary up to, so wait for one successful request; if that request fails, do not put off again
async function canWait($: EngineInterface): Promise<boolean> {
  const { tokens = 0, window } = (await $.session.usage()).context
  state.dueSize ||= tokens || 1
  return window - tokens > ROOM && tokens - state.dueSize < OVER && state.fails < TRIES && (state.anchor !== undefined || state.puts === 0)
}

// When it cannot be put off (manual /compact, or put off as far as allowed): wait if a write is running, write on the spot if none has started. null means use Claude Code's own flow.
// After an error, neither wait nor write again: use the full summary if it is ready, otherwise go straight to Claude Code's flow, rather than wait and end up there anyway
async function draftNow($: EngineInterface, rows: readonly SessionMessage[], signal: AbortSignal): Promise<Draft | null> {
  const more = state.more // the follow-up: wait for it only if it was already being written when this was called. The full summary is enough, so never wait longer for it
  // A hook's own waiting has a time limit, and time spent in an external command does not count, so use sleep to wait
  while (state.fails === 0 && (isWriting(state.job, WAIT_MS.job) || isWriting(more, WAIT_MS.more)) && !signal.aborted) await $.process.run(['sleep', '0.3'])
  const ready = await take($, rows)
  if (ready || state.fails > 0 || state.job?.text === null) return ready
  log($, state.job ? '提前写的用不上，当场重写' : '还没开始写，当场写')
  const after = await rowsAfter($, rows, state.anchor)
  const text = after && (await ask($, null, signal))
  return text ? { text, after: after!, room: 14_000 } : null
}

// The text that is swapped in, without the ledger
const written = (draft: string, steps = ''): string =>
  `${TITLES.draft}\n${draft}${steps ? `\n\n${TITLES.steps}（程序照抄，长结果截短过；和上面的摘要对不上时，以这里为准）\n${steps}` : ''}`

type Compact = (e: SessionCompactInput) => Promise<SessionCompactResult>

// Claude Code's flow runs as usual, except its summary is a placeholder: it still keeps the last few steps and re-adds the tool list, skill bodies, language and environment settings.
// Messages must be passed back unchanged. With made-up ones it would not know which settings were announced before, and would only re-add them when the user next speaks
async function shell($: EngineInterface, e: SessionCompactInput, next: Compact, hasSpare: boolean): Promise<{ r: SessionCompactResult; isSpare: boolean }> {
  if (hasSpare) {
    // With instructions, Claude Code does not use the spare, so pass the input unchanged
    const r = await Promise.race([next(e).catch(() => undefined), $.clock.sleep(SPARE_MS)])
    if (r) return { r, isSpare: true }
    log($, '官方没认提前备好的那份，改要临时占位')
  }
  return { r: await next({ ...e, instructions: hold(MARK) }), isSpare: false }
}

const isNative = (e: SessionCompactInput): boolean => state.threshold >= NATIVE_FROM || Boolean(e.instructions)

export const register: Register = on => {
  // Messages sent while idle and messages sent while a turn is running both come through here; scheduled tasks, other sessions and background notices do not count as said by the user
  on('prompt.submit', async ($, e, next) => {
    if (HUMAN.has(e.origin.kind) && !e.isMeta) await remember($, l => addSaid(l, withCount(e.text, e.attachments?.length ?? 0)))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    if (e.agentId === undefined && e.origin.kind === 'tool') {
      for (const b of e.message.content) {
        if (b.type !== 'tool_result') continue
        const said = saidInResult(e.origin.tool, plain(b.content), b.is_error === true)
        if (said) await remember($, l => addSaid(l, said))
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && e.answer) await remember($, l => addReply(l, e.answer))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    // Normally the compaction row is already swapped when it is stored. If the swap did not happen, append the real text, so the model is not left with only the placeholder. If compaction did not finish (the user interrupted), there is nothing to append
    if (state.pending?.isSwap) {
      const { text } = state.pending
      state.pending = null
      const rows = await $.session.messages()
      if (Array.isArray(rows) && rows.some(m => m.role === 'user' && m.text.includes(TAIL) && HOLE.test(m.text))) {
        log($, '占位没被换掉，补一条正文')
        await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: `压缩前的交接摘要：\n\n${text}` }] } })
      }
    }
    if (e.index === 0 || state.threshold === 0) await measure($)
    if (!state.isFilled) {
      state.isFilled = true
      $.clock.after(1, () => fillOld($).catch(err => log($, `漏记的原话没捡回来：${String(err).slice(0, 120)}`)))
    }
    // Before sending the request, note "the last row already sent": the summary covers at least up to it, so nothing is missed
    const last = await $.session.messages({ last: 1 })
    const r = yield* next(e)
    const u = r.usage
    if (!u) return r
    const size = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
    // The context suddenly got smaller: the conversation was cleared or rewound, and what was written before no longer counts
    if (size < state.size - 5_000) forget()
    state.anchor = Array.isArray(last) ? last[0]?.uuid : undefined
    state.size = size
    if (size >= state.threshold) state.dueSize ||= size
    if (state.job?.text && size >= state.threshold + 3_000 && !state.spare && Date.now() - state.askedAt > ASK_MS) state.lag++
    void push($)
    return r
  })

  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const t0 = Date.now()
    if (state.threshold === 0) await measure($)
    // Two cases where the summary is left to Claude Code: a large window, and /compact with a focus. Only attach the ledger
    const isOfficial = isNative(e)
    if (e.trigger === 'precompute') {
      if (isOfficial) return next(e)
      const last = await $.session.messages({ last: 1 })
      state.askedAt = t0
      try {
        const r = await next({ ...e, instructions: hold(SPARE_MARK) })
        // If the conversation was cleared or rewound during the second or two of preparing, this spare does not count
        if (r.skip === undefined && Array.isArray(last) && state.askedAt === t0) {
          state.spare = last[0]?.uuid
          state.lag = 0
          log($, `官方备好了占位：${Date.now() - t0} ms`)
        }
        return r
      } finally {
        if (state.askedAt === t0) state.askedAt = 0
        await push($)
      }
    }
    const { spare } = state
    state.spare = undefined // Claude Code takes the spare out before calling this hook; if it is not used now, it will not be there next time
    // From here to the swap takes only tens of milliseconds. If the user presses Esc right then, the engine drops this hook and stores the placeholder as is, so set aside what is on hand first; the swap at storing time still works
    state.pending = spare && state.job?.text ? { text: written(state.job.text), isSwap: true } : null
    let draft: Draft | null = null
    let isQuick = false
    if (!isOfficial && spare && state.job?.text && (await rowsAfter($, e.messages, spare))) {
      draft = await take($, e.messages)
      isQuick = draft !== null
      if (!draft) state.job = state.more = null // the row it covers was rewound away; rewrite
    }
    if (!isOfficial && !draft && e.trigger === 'auto' && (await canWait($))) {
      // Written, but the placeholder is not ready: if Claude Code is going to prepare one, one or two more steps are enough, so do not wait on the spot; only if it is not, ask for one on the spot
      if (state.job?.text && isSpareLost()) {
        draft = await take($, e.messages)
        if (!draft) state.job = state.more = null
      }
      if (!draft) {
        await push($)
        state.puts++
        state.pending = null
        return { skip: '摘要还在后台写，写好就自动换上' }
      }
    }
    if (!isOfficial && !draft) draft = await draftNow($, e.messages, next.signal)
    // Save only if compaction succeeded: if not, these steps are still there and will be recorded again next time
    const withTools = (l: Ledger): Ledger => addTools(l, e.messages.flatMap(m => m.toolUses))
    const ledger = withTools(await remember($, l => l))
    const notes = `${TITLES.ledger}（程序从头逐条记的，不是回忆出来的）\n${ledgerText(ledger)}`
    const done = async (how: string, late: Job | null = null): Promise<void> => {
      const line = `${how}：推迟 ${state.puts} 回，压缩点 ${state.threshold}，到点时 ${state.dueSize || state.size}，换上时 ${state.size}，等了 ${Date.now() - t0} ms`
      forget(late)
      void aim($)
      log($, line)
      try {
        await remember($, withTools)
        await $.state.set(LAST, line, { lasts: 'transcript' })
      } catch (err) {
        // Already compacted; if saving fails, just log it. Compaction must not run again
        log($, `账本没存上：${String(err).slice(0, 120)}`)
      }
    }
    if (draft) {
      try {
        const { text, after, room } = draft
        state.pending = { text: `${notes}\n\n${written(text, digest(after, ledger.said, room))}`, isSwap: true }
        const { r, isSpare } = await shell($, e, next, isQuick)
        if (r.skip === undefined) {
          // Claude Code's answer decides which rows were kept as is; copy in the rest, leaving no gap
          const kept = new Set(r.messages.map(m => m.handle))
          const steps = digest(after.filter(m => !kept.has(m.handle)), ledger.said, room)
          state.pending = { text: `${notes}\n\n${written(text, steps)}`, isSwap: true }
          const late = state.more?.text === null ? state.more : null
          await done(`换好了${isSpare ? '（用官方备好的）' : ''}，照抄 ${steps.length} 字${late ? '，补写还在写' : ''}`, late)
          return r
        }
        log($, `小流程被跳过：${r.skip}，改走完整官方`)
      } catch (err) {
        // The user pressed Esc to cancel compaction: keep the written summary for the next time the point is reached
        if (next.signal.aborted) throw err
        log($, `小流程失败：${String(err).slice(0, 120)}，改走完整官方`)
      }
    }
    state.pending = { text: notes, isSwap: false }
    try {
      const r = await next(isOfficial ? e : { ...e, instructions: FULL })
      if (r.skip === undefined) await done(isOfficial ? '官方写的，附了账本' : '自己没写成，走了官方')
      else state.pending = null
      return r
    } catch (err) {
      state.pending = null
      throw err
    }
  }).catch(($, e, next) => next(e.agentId !== undefined || e.trigger === 'precompute' || isNative(e) ? e : { ...e, instructions: FULL }))

  // Cleared, closed, switched to another conversation, or the plugin was disabled: put the window back before leaving. Otherwise the raised value carries over into the new conversation,
  // and a claude started there from Bash inherits it and compacts later than it should
  on('session.end', async ($, e, next) => {
    forget()
    await aim($)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.append', { door: 'compaction' }, ($, e, next) => {
    const p = state.pending
    if (e.agentId !== undefined || e.message.type !== 'user' || !p) return next(e)
    const old = e.message.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
    // Claude Code's summary ends with a closing passage that says where to look up details and to continue directly; the text goes before it
    const tail = old.search(new RegExp(`\\n+${TAIL}`))
    const text =
      p.isSwap && HOLE.test(old)
        ? old.replace(HOLE, () => p.text)
        : tail >= 0
          ? `${old.slice(0, tail)}\n\n${p.text}${old.slice(tail)}`
          : `${old}\n\n${p.text}`
    state.pending = null
    return next({ ...e, message: { ...e.message, content: [{ type: 'text', text }] } })
  }).catch(($, e, next) => next(e))
}
