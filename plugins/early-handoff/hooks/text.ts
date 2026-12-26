// Plain text handling: no engine calls, so it can be tested on its own
import type { SessionMessage } from 'claude-code'
import type { Ledger, PlanItem, Said } from '../types'

export const EMPTY: Ledger = { isPartial: false, said: [], dropped: 0, replies: [], plan: [], files: [], counted: [] }

// The start of the closing passage in Claude Code's summary (it says where to look up details and to continue directly)
export const TAIL = 'If you need specific details from before compaction'

const SAID_ONE = 5_000 // keep at most this many characters of one user message; beyond that, keep the head and tail. Long task briefs can run to several thousand characters
const SAID_ALL = 16_000 // cap for all user messages together; over it, shorten old long messages first
const REPLY_ONE = 2_400

// An emoji takes two code units; cut in the middle it becomes a broken character, and the API rejects it
const whole = (t: string) => t.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')

export function clip(text: string, max: number, headShare = 0.6): string {
  if (text.length <= max) return whole(text)
  const head = Math.floor(max * headShare)
  return whole(`${text.slice(0, head)}\n…（中间省了 ${text.length - max} 字，全文在会话记录里）…\n${text.slice(head - max)}`)
}

const CUT = /…（中间省了 (\d+) 字，全文在会话记录里）…/

// Shorten an already shortened message one more level. Count the omitted characters from the original, not from the shortened text. Otherwise the marker would say only some 20 characters were omitted, and the model would not bother to check the transcript
function shrink(text: string, max: number, headShare: number): string {
  if (text.length <= max + 40) return text // the marker itself takes nearly 30 characters, so shortening further saves nothing; text already at this level is also returned unchanged here
  const cut = CUT.exec(text)
  if (!cut) return clip(text, max, headShare)
  const full = text.length - cut[0].length - 2 + Number(cut[1])
  return clip(text, max, headShare).replace(CUT, `…（中间省了 ${full - max} 字，全文在会话记录里）…`)
}

// Reminders put in by the app or the engine are not the user's words
export function cleanSaid(raw: string): string {
  const text = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
    .trim()
  return /^(<(ci-monitor-event|side-sessions-event|task-notification|command-name|local-command-stdout)\b|\[Request interrupted)/.test(text) ? '' : text
}

export function addSaid(l: Ledger, raw: string): Ledger {
  const text = cleanSaid(raw)
  if (!text) return l
  const said = [...l.said, { text: clip(text, SAID_ONE) }]
  let dropped = l.dropped
  const total = () => said.reduce((n, s) => n + s.text.length, 0)
  // Shorten long messages first, oldest first; if still too much, shorten one more level; drop the oldest only at the end. The latest 10 are never cut below the 1600 level.
  // The 130 level exists so that nothing is dropped: with only head and tail left you can still tell this was said, and the details can be found in the transcript; drop the whole message and nobody knows it was ever said.
  // Keep 65 at each end, no less: key below uses the first and last 60 characters to tell that two texts are the same message
  for (const [max, spare, headShare] of [[1_600, 1, 0.6], [240, 10, 0.6], [130, 10, 0.5]] as const) for (let i = 0; i < said.length - spare && total() > SAID_ALL; i++) said[i] = { text: shrink(said[i]!.text, max, headShare) }
  while (total() > SAID_ALL && said.length > 10) { said.shift(); dropped++ }
  return { ...l, said, dropped }
}

export function addReply(l: Ledger, text: string): Ledger {
  return text.trim() ? { ...l, replies: [...l.replies, { text: clip(text.trim(), REPLY_ONE) }].slice(-2) } : l
}

// Answers to multiple-choice questions, and what the user writes when rejecting a step, are the user's own words too, only wrapped in a tool result
export function saidInResult(tool: string, text: string, isError: boolean): string {
  if (tool === 'AskUserQuestion' && !isError) return `（回答我的选择题）${text.replace(/\.? (You can now continue with|Read the answers carefully)[\s\S]*$/, '')}`
  const why = isError && text.startsWith("The user doesn't want to proceed") ? /the user said:\s*([\s\S]+)/.exec(text)?.[1] : undefined
  return why ? `（拒绝了我的一步 ${tool}，说）${why}` : ''
}

// The jq program that picks things out of the transcript file, one item per line. Which rows count as said by the user follows the same rules as the live recording above.
// $boot empty: the user's words from the whole transcript. Not empty: only those after the last ledger save before that time, with a {saved} line first.
// On a compaction in the middle of a turn, the engine copies the ledger saved in the previous turn once more as is; an unchanged copy does not count as a save.
// The task list and files are recorded only at compaction: we need the calls between "the last compaction with a saved ledger" and "the last compaction"; later ones get recorded at the next compaction anyway
export const OLD_ROWS = `def rows: inputs | fromjson? | select(.isSidechain | not)
| if .pluginRow.plugin == "early-handoff" and .pluginRow.data.key == "ledger" then (if .timestamp < $boot then {ledger: .pluginRow.data.value} else empty end)
  elif .subtype == "compact_boundary" then {cut: true}
  elif .type == "assistant" and $boot != "" then
    .message.content | arrays | .[] | select(.type == "tool_use") | (.name | IN("Edit", "Write", "MultiEdit", "NotebookEdit")) as $edits
    | select($edits or .name == "TodoWrite" or (.name | endswith("__update_plan")))
    | {id, use: .name, input: (if $edits then {file_path: (.input.file_path // .input.notebook_path)} else .input end)}
  else
    (if .type == "user" and $boot != "" then .message.content | arrays | .[] | select(.type == "tool_result" and .is_error == true) | {bad: .tool_use_id} else empty end),
    (if .type == "user" and ((.isMeta or .isCompactSummary) | not) then [.message.content, .origin.kind, .toolUseResult]
     elif .type == "attachment" and .attachment.type == "queued_command" and .attachment.commandMode != "task-notification" then [.attachment.prompt, .attachment.origin.kind, null]
     else empty end
    | .[2] as $r | select((.[1] // "human") == "human")
    | .[0] | if type == "string" then [{type: "text", text: .}] else . end
    | (map(select(.type == "tool_result")) | first) as $t
    | if $t then
        {tool: (if ($r | type) == "object" and ($r | has("answers")) then "AskUserQuestion" elif $r == "User rejected tool use" then "工具" else empty end),
         isError: ($t.is_error == true), text: ($t.content | if type == "string" then . else map(.text // "") | join("\\n") end)}
      else {text: (map(select(.type == "text").text) | join("\\n")), others: (map(select(.type != "text")) | length)} end)
  end;
reduce rows as $r ({ledger: null, said: [], old: [], new: []};
  if $r.ledger then (if $r.ledger == .ledger then . else .ledger = $r.ledger | .said = [] | .old = [] end)
  elif $r.cut then .old += .new | .new = []
  elif $r.use or $r.bad then .new += [$r]
  else .said += [$r] end)
| (if .ledger then {saved: true} else empty end), .said[], .old[]`

type OldRow = { saved?: true; text?: string; others?: number; tool?: string; isError?: boolean; id?: string; use?: string; input?: Record<string, unknown>; bad?: string }
const oldRows = (jsonl: string): OldRow[] => jsonl.split('\n').filter(Boolean).map(x => JSON.parse(x) as OldRow)
const saidIn = (rows: readonly OldRow[]): string[] =>
  rows.map(r => (r.text === undefined ? '' : cleanSaid(r.tool ? saidInResult(r.tool, r.text, r.isError === true) : withCount(r.text, r.others ?? 0)))).filter(Boolean)

export const withCount = (text: string, n: number): string => (n ? `${text}（附了 ${n} 个图片或文件）` : text)

// To tell whether two texts are the same message, compare the head and the tail. The middle may have been shortened, and the attachment count and rejected tool name are written differently in the live record and in the transcript; quoting the same passage to ask something else gives the same head
const key = (raw: string): string => {
  const text = raw.replace(/（附了 \d+ 个图片或文件）$/, '').replace(/^（拒绝了我的一步 \S+，说）/, '')
  return `${text.slice(0, 60)}|${text.slice(-60)}`
}

// Append to l: first what is in the transcript file, then what was just said and is not in the file yet
function addBoth(l: Ledger, inFile: readonly string[], fresh: readonly Said[]): Ledger {
  const known = new Set(inFile.map(key))
  return [...inFile, ...fresh.map(s => s.text).filter(t => !known.has(key(t)))].reduce(addSaid, l)
}

// Installed midway: record the recovered messages again in order
export const addOld = (l: Ledger, jsonl: string): Ledger => addBoth({ ...l, isPartial: false, said: [], dropped: 0 }, saidIn(oldRows(jsonl)), l.said)

// The ledger is saved to the transcript only at the end of a turn. If the app is closed in the middle of a turn, that turn's words are not saved; if there was a compaction in that turn, its task list and changed files are not saved either.
// kept is the ledger as it was on opening. Starting from it, record again in transcript order, then append what was said after this opening
export function addLost(l: Ledger, kept: Ledger, jsonl: string): Ledger {
  const rows = oldRows(jsonl)
  const n = kept.dropped + kept.said.length
  if (n > 0 && !rows[0]?.saved) return l // no trace in the transcript of the last save, so there is no telling where to start filling from
  const keys = (x: Ledger) => new Set(x.said.map(s => key(s.text)))
  const [had, has] = [keys(kept), keys(l)]
  const inFile = saidIn(rows).filter(t => !had.has(key(t)))
  const bad = new Set(rows.map(r => r.bad))
  const uses = rows.flatMap(r => (r.use && r.id && !bad.has(r.id) ? [{ tool_use_id: r.id, tool: r.use, input: r.input ?? {}, text: '' }] : []))
  const isSaidLost = inFile.some(t => !has.has(key(t)))
  // Compacted again since opening: the task list has moved on, and the old one must not overwrite it
  const areUsesLost = uses.length > 0 && l.counted.at(-1) === kept.counted.at(-1)
  if (!isSaidLost && !areUsesLost) return l
  const { said, dropped } = isSaidLost ? addBoth({ ...l, said: kept.said, dropped: kept.dropped }, inFile, l.said.slice(Math.max(0, n - l.dropped))) : l
  const { plan, files, counted } = areUsesLost ? addTools(kept, uses) : l
  return { ...l, said, dropped, plan, files, counted }
}

const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

function applyPlan(plan: PlanItem[], tool: string, input: Record<string, unknown>): PlanItem[] {
  const list = (v: unknown): PlanItem[] | null =>
    Array.isArray(v) ? v.map(x => ({ content: String((x as PlanItem).content ?? ''), status: String((x as PlanItem).status ?? 'pending') })) : null
  if (tool === 'TodoWrite') return list(input.todos) ?? plan
  let p = list(input.items) ?? plan.map(x => ({ ...x }))
  for (const n of Array.isArray(input.done) ? input.done : []) if (p[Number(n) - 1]) p[Number(n) - 1]!.status = 'completed'
  if (typeof input.start === 'number' && p[input.start - 1]) p[input.start - 1]!.status = 'in_progress'
  if (input.advance === true) {
    const at = p.findIndex(x => x.status === 'in_progress')
    if (at >= 0) p[at]!.status = 'completed'
    const next = p.find(x => x.status === 'pending')
    if (next) next.status = 'in_progress'
  }
  return p
}

// Before compaction, record this stretch's tool calls in the ledger; the step kept as is at the last compaction is de-duplicated by counted
type ToolUse = Pick<SessionMessage['toolUses'][number], 'tool_use_id' | 'tool' | 'input' | 'text' | 'isError'>

export function addTools(l: Ledger, uses: readonly ToolUse[]): Ledger {
  let { plan } = l
  const files = l.files.map(f => ({ ...f }))
  const seen = new Set(l.counted)
  for (const u of uses) {
    if (u.isError || u.text === undefined || seen.has(u.tool_use_id)) continue
    seen.add(u.tool_use_id)
    if (EDITS.has(u.tool)) {
      const path = String(u.input.file_path ?? u.input.notebook_path ?? '')
      if (!path) continue
      const at = files.findIndex(f => f.path === path)
      const old = at >= 0 ? files.splice(at, 1)[0]! : { path, edits: 0, isNew: u.tool === 'Write' }
      files.push({ ...old, edits: old.edits + 1 })
    } else if (u.tool === 'TodoWrite' || u.tool.endsWith('__update_plan')) plan = applyPlan(plan, u.tool, u.input)
  }
  return { ...l, plan, files: files.slice(-60), counted: [...seen].slice(-200) }
}

// Headings of the three blocks in the message after compaction. They mark the boundaries when measuring how long the last summary was
export const TITLES = { ledger: '# 账本', draft: '# 交接摘要', steps: '# 写完摘要后又走的几步' } as const

// How many characters the last summary had, including one written by Claude Code; 0 if never compacted
export function lastDraftSize(rows: readonly SessionMessage[]): number {
  const text = rows.findLast(m => m.role === 'user' && m.text.includes(TAIL))?.text ?? ''
  const body = text.slice(Math.max(0, text.indexOf(`\n${TITLES.draft}\n`)))
  const ends = [TITLES.steps, TITLES.ledger, TAIL].map(x => body.indexOf(`\n${x}`)).filter(i => i >= 0)
  return Math.min(body.length, ...ends)
}

const MARKS: Record<string, string> = { completed: '已完成', in_progress: '进行中', pending: '未开始' }
const quote = (t: string) => t.split('\n').map(x => `> ${x}`).join('\n')

export function ledgerText(l: Ledger): string {
  const out: string[] = []
  if (l.said.length)
    out.push(
      `## 用户说过的话（程序逐字记录，按先后排；前后不一致时以后面的为准${l.isPartial ? '；从对话中途才开始记，更早的不在这里' : ''}${l.dropped ? `；还有 ${l.dropped} 条更早的在会话记录里` : ''}）`,
      ...l.said.map((s, i) => `${l.dropped + i + 1}.\n${quote(s.text)}`),
    )
  if (l.plan.length) out.push('## 任务清单（最后一次更新）', ...l.plan.map((p, i) => `${i + 1}. [${MARKS[p.status] ?? p.status}] ${p.content}`))
  if (l.files.length) out.push('## 用编辑工具改过的文件（最近改的在最后；用命令改的不在这里）', ...l.files.map(f => `- ${f.path}（${f.isNew ? '新建，' : ''}改了 ${f.edits} 次）`))
  if (l.replies.length) out.push('## 我最近两轮对用户的完整回复', ...l.replies.map((r, i) => `（${i === l.replies.length - 1 ? '最近一轮' : '再上一轮'}）\n${quote(r.text)}`))
  return out.join('\n')
}

function inputText(tool: string, input: Record<string, unknown>, max: number): string {
  if (tool === 'Bash') return clip(String(input.command ?? ''), max)
  const file = input.file_path ?? input.notebook_path
  const rest = Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'file_path' && k !== 'notebook_path'))
  const body = Object.keys(rest).length ? clip(JSON.stringify(rest), max) : ''
  return file ? `${String(file)} ${body}` : body
}

// How many characters to keep of each thing when copying: [tool input, tool result, the assistant's own words]. If it does not fit, move to the next level; shorten tool text first and the assistant's words last
const SIZES = [[500, 1_000, 3_000], [400, 600, 3_000], [300, 350, 2_400], [200, 200, 1_800], [120, 80, 1_200]] as const

// The steps taken after the summary was written, copied out as text
export function digest(rows: readonly SessionMessage[], saidSoFar: readonly Said[], room: number): string {
  // The user side of the conversation also has things put in by the system; only what is in the ledger is marked as said by the user
  const mine = new Set(saidSoFar.map(s => s.text.slice(0, 60)))
  for (const [input, max, words] of SIZES) {
    const text = rows
      .flatMap(m => {
        if (m.role === 'user') {
          const text = cleanSaid(m.text)
          return text && mine.has(text.slice(0, 60)) ? [`【用户说】${clip(text, 600)}`] : []
        }
        const said = m.text.trim() ? [`【我说】${clip(m.text.trim(), words)}`] : []
        return [
          ...said,
          ...m.toolUses.map(u => {
            // A file that was read is still on disk and can be read again, so keep less of it; keep more of an error
            const keep = u.isError ? max * 2 : u.tool === 'Read' ? Math.min(max, 300) : max
            return `【调用 ${u.tool}】${inputText(u.tool, u.input, input)}\n【${u.isError ? '报错' : '结果'}】${u.text === undefined ? '还没返回' : clip(u.text, keep, 0.4)}`
          }),
        ]
      })
      .join('\n')
    if (text.length <= room || max === 80) return clip(text, room, 0.2)
  }
  return ''
}
