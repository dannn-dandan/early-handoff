# early-handoff

English: [README.md](README.md)

Claude Code 的一个小插件：对话快满时，先在后台把交接摘要写好，到点直接换上，少等一会儿；你说过的话，也由程序逐字抄下来带过去。

个人自制，非官方，与 Anthropic 无关。做来自己用的，只在一台 Mac、Claude Code 2.1.355 上用过，不保证每次更新都跟着改。更新后不灵了怎么查、怎么修，见[更新以后不灵了](#更新以后不灵了)。

## 它怎么工作

它没有改 Claude Code 本身。Claude Code 给插件留了公开的入口（[mods 接口](https://code.claude.com/docs/en/plugins/mods/overview)），每次压缩之前会先叫插件一声。它在这里加了四步：

1. **提前写。** 离压缩点还有约 3 万 tokens 时，就在后台写摘要，你照常聊。写完再补上刚刚发生的，和漏掉的。
2. **没写完，先不压。** 你接着聊，它接着写，写好了再换。到点以后最多再走 10 万 tokens，还没写好，才停下来等。
3. **换得快。** 到了点，Claude Code 还是会照流程让模型写一份摘要。手里已经有了，就请它只写一句“正文稍后贴上”，再换成写好的那份。
4. **原话照抄。** 你说过的话、任务清单、用编辑工具改过的文件，还有它最近两次给你的回复，由程序抄下来，放在摘要旁边，叫“账本”。

挑重点，交给模型；留原话，交给程序。

## 适合谁

喜欢早点压缩（比如 15 万 tokens 左右）、又经常聊得很长的人。

有两种情况，别设这么低：要紧的东西只在对话里，还没写进文件；或者一开场，规则和工具就占掉了一半。新开一个对话，敲 `/context`，能看到占了多少。

压缩点设得高的话，先看看 Claude Code 自带的提前写够不够用：设置里叫 [`precomputeCompactionEnabled`](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled)，不少套餐默认就开着。在 2.1.354 和 2.1.355 上，我看到它在压缩窗口到 200000 以后才开始提前写。压缩点在 25 万以上时，这个插件不写摘要，只附上账本。

## 在哪能用

- **终端版和桌面版的本机对话**：能用，共用一份设置，装一次两边都有。终端版要 2.1.287 以上，桌面版自带的要 2.1.286 以上。
- **桌面版的云端对话**：不会带上你电脑里装的插件。云端要在 [claude.ai/customize/plugins](https://claude.ai/customize/plugins) 里另外添加，这个插件我没在那里试过。

## 安装

**1. 装插件。** 在终端里输入这两行：

```bash
claude plugin marketplace add dannn-dandan/early-handoff
```

```bash
claude plugin install early-handoff@early-handoff
```

没装终端版的，在桌面版里点输入框旁边的 **+ → Plugins → Add marketplace**，填 `dannn-dandan/early-handoff`，再从 **Add plugin** 里装。这条是照 Claude Code 自己的提示写的，我还没亲手点过。

**2. 定压缩点。** 打开 Claude Code，敲这一条。压缩点等于这个数减 33000，下面这样就是约 15 万：

```text
/autocompact 183000
```

它只管当前用的模型，换了模型要再敲一次。敲 `/autocompact`，后面不带数字，能看到现在用的是多少。

不建议低于 178000：再低，换上的那一步就没法提前备好，每次要当场等约 3 秒。

想让所有模型都用同一个数，就在 `~/.claude/settings.json` 里写 `"autoCompactWindow": 183000`。用 `/autocompact` 给某个模型单独设过的话，那个模型以单独设的为准。

**3. 新开一个对话。** 想接着用装插件之前的旧对话，就先重开 Claude Code，再打开它；或者在那个对话里敲 `/reload-plugins`。先定压缩点，再重开：反过来的话，已经过了 15 万的旧对话，可能会先干等一次。

### 怎么知道接上了

压缩过一次以后，问它：“你的交接摘要里有没有账本？”它说有，就是接上了。不过，有账本不等于不用等；想少等，压缩点也得设好。

不想等到 15 万，可以先聊两句，敲 `/compact` 手动压一次，再问。手动压要等十秒左右。

它说没有，就在终端里看看插件在不在名单里、是不是开着的：

```bash
claude plugin list
```

写着 `disabled` 是关着，用下面这条开回来。名单里没有它，就把安装的那两行再输一遍。

```bash
claude plugin enable early-handoff@early-handoff
```

### 还需要什么

`jq` 和 `sleep` 两个命令。`sleep` 本来就有；`jq` 从 macOS 15 起自带，更早的要自己装。没有 `jq` 也能用，只是中途才装插件的旧对话，捡不回更早的原话。Windows 没试过。

## 停用

三步，按这个先后：

1. 关掉插件，在终端里输入：

   ```bash
   claude plugin disable early-handoff@early-handoff
   ```

2. 重开 Claude Code。不重开，开着的对话里它还会接着干活。
3. 敲 `/autocompact auto`，回到默认；以前自己设过，就填回那个数。在设置文件里写过 `autoCompactWindow` 的，也删掉或改回去。

别只做第 1 步：压缩点还留在 183000，每次压缩都要当场等。也别先调压缩点、后重开：插件正在后台写摘要的时候，这一步会被拒绝，提示 `CLAUDE_CODE_AUTO_COMPACT_WINDOW is set and takes precedence`。

## 更新以后不灵了

插件自己没变，变的可能是它接的那个入口。插件有一处出错，Claude Code 会[跳过这一处](https://code.claude.com/docs/en/plugins/mods/troubleshoot)，对话照常往下走，所以坏了不一定看得出来。每次大更新以后，查三件事：

1. 从这里下载一份，让 Claude Code 检查一遍：

   ```bash
   claude plugin validate <下载的文件夹>/plugins/early-handoff
   ```

   看最后一行。`Validation passed` 是没查出问题；`Validation passed with warnings` 或 `Validation failed`，就往上翻它报的是哪一行。中间说缺 README、缺图标的，是上架插件目录的要求，不用管。
2. 开一个新对话，等它压过一次，问它有没有账本。
3. 看看聊到多长才压的，等了多久。

第 1 件只能查出名字对不对，后两件才知道它是不是真的在干活。

查出坏了，可以自己修。在刚才下载的文件夹里打开 Claude Code，把三样东西交给它：检查的时候报了什么错、这次的[更新日志](https://code.claude.com/docs/en/changelog)、说明文档里[讲插件接口的那几页](https://code.claude.com/docs/en/plugins/mods/overview)。让它先说是哪个入口变了，再只改那一处。

改完，让 Claude Code 改用你手里这一份。这次填最外层的文件夹：

```bash
claude plugin marketplace add <下载的文件夹>
```

停用过的，先把插件开回来，压缩点也重新设成 183000。再新开一个对话，把上面三件事从头查一遍。

这套修法是我的建议，还没真拿一次更新试过，不保证能修好。修不好就停用，你的对话都还在。

## 实际快了多少

2026-12-24 统计，我自己用的 316 次自动压缩：大约五次里有四次不到 1 秒，58 次等了 1 秒以上，九成在 3.2 秒以内，最久的一次 16.9 秒。

装之前，在差不多的大小压缩过 959 次，等待的中位数是 66.4 秒。两组不是同一批对话，只能看个大概。

## 做不到什么

- **不是正好 15 万。** 要等摘要写好，所以会晚一点：那 316 次里一半不超过 17.1 万，九成不超过 20.5 万，最大一次 42.7 万。
- **不是什么都记得。** 你的原话单条最多留 5000 字，合计约 1.6 万字。超了先把旧的长消息缩短，最短只留头尾一百来字；还放不下，才丢最早的几句。缩过、丢过的地方都会标出来。摘要没写到的事，仍然可能丢。
- **全文不是一直都在。** 全文在本机的会话记录里，模型可以去翻。桌面版的对话会一直留着（Claude Code 2.1.248 以上）；只在终端里用的，默认约 [30 天后清掉](https://code.claude.com/docs/en/claude-directory#cleaned-up-automatically)，想留久一点就改 `cleanupPeriodDays`。
- **任务清单不一定有。** 只认桌面版的清单和 `TodoWrite`，终端里 `TaskCreate` 那一套还不认。
- **会多花额度。** 摘要用你当前对话的模型在后台写，还会补写一次。
- **有时还是要等。** 手动敲 `/compact`、连着 3 次没写成、或者短时间里涨得太快。
- **模型的上下文上限只有 20 万时不会推迟**，到点就当场等。
- 快到点时会先放一张占位的便条，再换成正文。要是刚好这时重开、插件又没加载，对话里会留下那张便条；上面写着让模型先翻完整记录再回答，我试过四回都答对了，只是多花 10～20 秒。
- 用命令改的文件，不在“改过的文件”清单里。
- 先从旧对话分叉（fork）、后装插件的，更早的原话捡不回来，只在摘要里。
- 摘要的标题和提示词是中文的，英文对话里也会看到中文标题。
- 没试过和别的也管压缩的插件一起开，先只留一个。

## 你的数据

逐字记录存在这个对话自己的会话记录里，执行 `/clear` 就清空。插件不连别的服务，写摘要用的就是你当前的 Claude Code。

它会临时改一个环境变量 [`CLAUDE_CODE_AUTO_COMPACT_WINDOW`](https://code.claude.com/docs/en/env-vars)，只影响当前这个进程，换好就放回去；原来的值它另记在自己的 `EARLY_HANDOFF_WINDOW` 里，放回去时一起清掉。这期间界面上的用量上限会变大，是正常的。这几分钟里，从这个对话的 Bash 再开一个 `claude`，它会带着临时的数；它要是没装这个插件，可能到约 25 万才压。

## 出了问题怎么看

用 `claude --debug` 启动，在日志里搜 `early-handoff`，能看到什么时候开始写、什么时候换上、等了多少毫秒。

改过代码以后，在下载的文件夹里跑一遍自测：

```bash
claude plugin test ./plugins/early-handoff
```

## 许可

[Apache License 2.0](LICENSE)。Copyright 2026 Faintheimer。可以自由使用和修改；把改过的文件分享出去时，要说明你改过。
