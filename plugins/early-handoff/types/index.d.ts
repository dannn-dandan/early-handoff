export type Said = { text: string }
export type PlanItem = { content: string; status: string }
export type FileNote = { path: string; edits: number; isNew: boolean }
// The ledger: recorded entirely by the program, never through the model. said is what the user said, word for word; replies is the last few full replies to the user
export type Ledger = {
  isPartial: boolean // the conversation was already under way at install time; earlier messages were not recorded
  said: Said[]
  dropped: number
  replies: Said[]
  plan: PlanItem[]
  files: FileNote[]
  counted: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'early-handoff': { ledger: Ledger; last: string; alive: boolean }
  }
}
