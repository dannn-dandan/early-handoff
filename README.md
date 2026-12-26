# early-handoff

A small plugin for Claude Code. When a conversation is nearly full, it writes the handoff summary in the background ahead of time and swaps it in when the compaction point is reached, so you wait less. What you said is also copied word for word by the program and carried over.

A personal project. Not official, and not affiliated with Anthropic. I made it for my own use. It has only been used on one Mac with Claude Code 2.1.355, and I do not promise to keep up with every update. For how to check and fix it after an update, see [If it stops working after an update](#if-it-stops-working-after-an-update).

中文说明：[README.zh-CN.md](README.zh-CN.md)

Note: this README and the code comments are in English, but the summary headings, the prompts that write the summary, and the plugin's debug log are in Chinese for now.

## How it works

It does not change Claude Code itself. Claude Code has a public entry point for plugins (the [mods interface](https://code.claude.com/docs/en/plugins/mods/overview)) and calls the plugin before each compaction. This plugin adds four steps there:

1. **Write early.** When about 30K tokens are left before the compaction point, it starts writing the summary in the background while you keep chatting. When that is done, it adds what just happened and what it missed.
2. **Not ready? Do not compact yet.** You keep chatting, it keeps writing, and it swaps once the summary is ready. After the point it goes at most 100K tokens further; only if the summary is still not ready does it stop and wait.
3. **Swap fast.** At the point, Claude Code still asks the model for a summary, as it normally does. One is already written, so the plugin asks for a one-line placeholder instead and replaces it with the prepared summary.
4. **Copy your words as they are.** What you said, the task list, the files changed with the edit tools, and the assistant's last two replies to you are copied by the program and placed next to the summary. This is the "ledger".

Picking what matters is left to the model. Keeping the exact words is left to the program.

## Who it is for

People who like to compact early (around 150K tokens, for example) and often have long conversations.

There are two cases where you should not set the compaction point this low: the important things exist only in the conversation and are not in files yet; or rules and tools already take up half the space at the start. Open a new conversation and type `/context` to see how much is used.

If your compaction point is high, first check whether Claude Code's built-in early writing is enough. The setting is [`precomputeCompactionEnabled`](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled), and it is on by default on many plans. On 2.1.354 and 2.1.355, I only saw it start early when the compaction window was 200000 or larger. With a compaction point of 250K or more, this plugin writes no summary and only attaches the ledger.

## Where it works

- **Local conversations in the terminal and the desktop app**: supported. They share one set of settings, so you install once and both have it. The terminal version needs 2.1.287 or later; the one bundled with the desktop app needs 2.1.286 or later.
- **Cloud conversations in the desktop app**: plugins installed on your computer are not carried over. For the cloud, plugins are added separately at [claude.ai/customize/plugins](https://claude.ai/customize/plugins). I have not tried this plugin there.

## Install

**1. Install the plugin.** Run these two lines in a terminal:

```bash
claude plugin marketplace add dannn-dandan/early-handoff
```

```bash
claude plugin install early-handoff@early-handoff
```

No terminal version? In the desktop app, click **+** next to the message box, then **Plugins → Add marketplace**, enter `dannn-dandan/early-handoff`, then install it from **Add plugin**. This follows Claude Code's own hints; I have not clicked through it myself.

**2. Set the compaction point.** Open Claude Code and type the line below. The compaction point is this number minus 33000, so this gives about 150K:

```text
/autocompact 183000
```

It applies only to the model in use, so type it again after you switch models. `/autocompact` with no number shows the current value.

Going below 178000 is not recommended: lower than that, the swap cannot be prepared ahead of time, and you wait about 3 seconds at every compaction.

To use one number for all models, put `"autoCompactWindow": 183000` in `~/.claude/settings.json`. If you set a value for one model with `/autocompact`, that model uses its own value.

**3. Open a new conversation.** To keep using a conversation from before the install, restart Claude Code and then open it, or type `/reload-plugins` in that conversation. Set the compaction point first, then restart: the other way round, an old conversation already past 150K may sit through one full wait first.

### How to tell it is working

After one compaction, ask it:

```text
你的交接摘要里有没有账本？
```

In English: "Does your handoff summary have a ledger?" The headings in the summary are in Chinese, and I have only tried the question in Chinese. If it says yes, the plugin is working. A ledger does not mean no waiting, though: for short waits, the compaction point has to be set as well.

To check before reaching 150K, chat for a couple of turns, type `/compact` to compact by hand, then ask. A manual compaction waits about ten seconds.

If it says no, check in a terminal whether the plugin is in the list and enabled:

```bash
claude plugin list
```

`disabled` means it is off; turn it on with the line below. If it is not in the list, run the two install lines again.

```bash
claude plugin enable early-handoff@early-handoff
```

### What else it needs

Two commands: `jq` and `sleep`. `sleep` is always there. `jq` comes with macOS 15 and later; on earlier versions you have to install it. The plugin works without `jq`, but if you install it partway through a conversation, it cannot recover what you said before that. Not tried on Windows.

## Turning it off

Three steps, in this order:

1. Disable the plugin. In a terminal:

   ```bash
   claude plugin disable early-handoff@early-handoff
   ```

2. Restart Claude Code. Until you restart, the plugin keeps running in conversations that are already open.
3. Type `/autocompact auto` to go back to the default. If you had your own value before, enter that number instead. If you wrote `autoCompactWindow` in the settings file, delete it or change it back.

Do not stop at step 1: the compaction point stays at 183000, and you wait at every compaction. Do not change the compaction point before restarting either: while the plugin is writing a summary in the background, the change is refused with the message `CLAUDE_CODE_AUTO_COMPACT_WINDOW is set and takes precedence`.

## If it stops working after an update

The plugin itself has not changed; what may have changed is the entry point it hooks into. When one part of a plugin fails, Claude Code [skips that part](https://code.claude.com/docs/en/plugins/mods/troubleshoot) and the conversation goes on as usual, so a break is not always visible. After each major update, check three things:

1. Download a copy from here and let Claude Code check it:

   ```bash
   claude plugin validate <downloaded folder>/plugins/early-handoff
   ```

   Look at the last line. `Validation passed` means nothing was found. With `Validation passed with warnings` or `Validation failed`, scroll up to see which line it reports. Notes about a missing README or icon only matter for listing in the plugin directory; ignore them.
2. Open a new conversation, wait for one compaction, and ask whether there is a ledger (use the question above).
3. See how long the conversation was when it compacted, and how long the wait was.

The first check only tells you the names still match. The other two tell you whether it is really working.

If it is broken, you can fix it yourself. Open Claude Code in the folder you just downloaded and give it three things: the errors from the check, the [changelog](https://code.claude.com/docs/en/changelog) for this update, and [the pages on the plugin interface](https://code.claude.com/docs/en/plugins/mods/overview) in the docs. Have it say first which entry point changed, then change only that.

When that is done, have Claude Code use your copy. This time give the outermost folder:

```bash
claude plugin marketplace add <downloaded folder>
```

If you had turned the plugin off, enable it again and set the compaction point back to 183000. Then open a new conversation and run the three checks again from the top.

This way of fixing it is my suggestion. I have not tried it on a real update, and it may not work. If it cannot be fixed, turn the plugin off; your conversations are all still there.

## How much faster it is

Counted on 2026-12-24 over 316 automatic compactions in my own use: about four in five took under 1 second, 58 took 1 second or more, 90% were within 3.2 seconds, and the longest took 16.9 seconds.

Before installing, 959 compactions at about the same size had a median wait of 66.4 seconds. The two groups come from different conversations, so this is only a rough comparison.

## Limits

- **Not exactly 150K.** It waits for the summary, so compaction comes a little later: of those 316, half were at 171K or less, 90% were at 205K or less, and the largest was 427K.
- **It does not remember everything.** At most 5,000 characters are kept from each of your messages, and about 16,000 in total. Over that, old long messages are shortened first, to as little as 100 or so characters from the beginning and end; only if they still do not fit are the earliest messages dropped. Every shortened or dropped place is marked. Things the summary did not write down can still be lost.
- **The full text is not kept forever.** It is in the session transcript on your computer, where the model can look it up. Desktop app conversations are kept indefinitely (Claude Code 2.1.248 and later). For terminal-only use, transcripts are [cleaned up after about 30 days](https://code.claude.com/docs/en/claude-directory#cleaned-up-automatically) by default; change `cleanupPeriodDays` to keep them longer.
- **The task list may be missing.** Only the desktop app's list and `TodoWrite` are recognized. The `TaskCreate` family in the terminal is not recognized yet.
- **It uses more of your quota.** The summary is written in the background by the model of your current conversation, plus one follow-up pass.
- **Sometimes you still wait.** That happens on a manual `/compact`, after 3 failed writes in a row, or when the conversation grows very fast in a short time.
- **With a model whose context limit is only 200K, compaction is never put off.** It compacts at the point, and you wait there if the summary is not ready.
- Near the point, the plugin first puts in a placeholder note and then swaps in the real text. If Claude Code restarts right then and the plugin does not load, the note stays in the conversation. It tells the model to read the full transcript before answering. In my four tries the model answered correctly each time, only 10-20 seconds slower.
- Files changed by commands are not in the "changed files" list.
- If you forked an old conversation first and installed the plugin afterwards, your earlier words cannot be recovered; only what the summary says about them remains.
- The summary headings and the prompts are in Chinese, so you will see Chinese headings even in an English conversation.
- Not tried together with other plugins that also handle compaction. Keep only one for now.

## Your data

The word-for-word record is stored in the conversation's own session transcript, and `/clear` empties it. The plugin connects to no other service. The summary is written by the Claude Code you are already using.

It temporarily changes one environment variable, [`CLAUDE_CODE_AUTO_COMPACT_WINDOW`](https://code.claude.com/docs/en/env-vars). This affects only the current process, and the value is put back after the swap. The original value is kept in the plugin's own `EARLY_HANDOFF_WINDOW`, which is cleared at the same time. While the value is changed, the usage limit shown in the interface goes up; that is normal. During those few minutes, a `claude` started from this conversation's Bash carries the temporary number; if it does not have this plugin, it may not compact until about 250K.

## Troubleshooting

Start with `claude --debug` and search the log for `early-handoff`. It shows when writing started, when the swap happened, and how many milliseconds the wait was. The plugin's log lines are in Chinese.

After changing the code, run the self-tests from the downloaded folder:

```bash
claude plugin test ./plugins/early-handoff
```

## License

[Apache License 2.0](LICENSE). Copyright 2026 Faintheimer. You can use and change it freely. If you share changed files, say that you changed them.
