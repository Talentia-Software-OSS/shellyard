# Supporting an AI tool

ShellYard runs any program in a terminal. What it knows about the program depends on the
session's **kind**. With more support it can follow what the program is doing, continue its
conversations and count its usage. This guide explains how to add a kind for a new command-line
AI tool, for example Gemini CLI or Copilot CLI, and what each part adds.

A tool works from the first step. Every later step is optional and adds one capability. Without
a capability the tool still works, and the UI simply does less for it. The tables below say what
the UI does in each case.

The Codex CLI support is the reference implementation:

- `src/server/agents.ts`: the adapter.
- `src/server/codex-usage.ts`: the usage source.
- `tests/server/codex.test.ts` and `tests/server/codex-usage.test.ts`: the tests.

## The pieces

| Piece | File | Needed for |
|---|---|---|
| Kind and traits | `src/shared/agents.ts` | Always: what the UI offers for the tool |
| Built-in launcher | `src/server/shells.ts` | Offering the tool when its command is on the PATH |
| Adapter | `src/server/agents.ts` | Passing options at launch, reading the tool's reports, resuming |
| Report script | `src/hook/report.ts` (shared, already there) | Tools that can run a program at the end of a turn |
| Usage provider and source | `src/server/<tool>-usage.ts`, `src/server/usage-providers.ts` | Tokens, cost and limits in the Usage view |

Program-specific code belongs only in these files. The rest of ShellYard reads the traits and
calls the adapter and the usage source, and never checks a program by name. Keep it that way:
if a feature needs to know something new about a tool, add a trait.

## 1. A kind and its traits

Add the kind to `SESSION_KINDS`, give it an entry in `AGENT_TRAITS` and a place in
`KIND_ORDER`. The traits are:

| Trait | Meaning | Without it |
|---|---|---|
| `label` | How the kind is named where the user picks it | — |
| `status: 'reports'` | The program tells ShellYard when it works, finishes or needs an answer (Claude Code's hooks) | — |
| `status: 'output'` | Status is inferred from the terminal: *working* while it prints, *possibly waiting* once it goes quiet. An adapter can still report the end of a turn, which shows the session as *finished* | Nothing better can be known without reports |
| `status: 'none'` | Always *running*: shells and other programs | The session never calls for the user |
| `prompts` | ShellYard may type a prompt into it, because something tells it when the tool is ready for one | Start from ticket, recipes, schedules and *send to several sessions* do not offer the tool |
| `conversations` | Its conversations are saved and a new process can continue them | Restarting the server or moving a session to another worktree starts the tool afresh |
| `models` | A model can be chosen when a session starts | The model field is hidden |
| `listedModels` | The model list in the settings (Claude Code's aliases) applies to it | The model is typed in |

A saved kind that this version does not know is read as `agent`, followed from its output, so
an older ShellYard can still open a newer one's files.

To offer the tool with no setup, add a built-in launcher in `src/server/shells.ts`, next to
`builtin-codex`. It is listed only when the command is on the PATH.

## 2. An adapter

An adapter (`AgentAdapter` in `src/server/agents.ts`) has four members:

- **`launch(context)`** returns the command-line arguments and environment variables for a start.
  It is called again on every restart. The context holds:
  - the launcher's own arguments, which go after the adapter's;
  - the chosen model;
  - a conversation to resume;
  - the paths of ShellYard's scripts;
  - the port and token the tool needs to report back.
- **`namesConversation`**: whether ShellYard can choose the id of a new conversation. Claude Code
  accepts `--session-id`, so it can. Most tools cannot: their conversation is known only once
  they report it.
- **`parseReport(raw)`** (optional) reads what the tool posted through the report script. It
  returns the turn's end, the conversation id and the folder, or null when the payload is not a
  report.
- **`cleanup(sessionId)`** removes anything `launch` wrote to disk, once the process has ended.
  It must never throw.

Register the adapter in `ADAPTERS`.

### Configure the session, never the user's files

A session is configured only through what `launch` returns: arguments, environment variables,
and files of its own. **Never edit the tool's own configuration files.** The user may have the
tool open somewhere else, and an interrupted ShellYard must not leave their setup changed.

| Tool | How its session is configured |
|---|---|
| Codex | A config override on the command line: `-c notify=[...]` |
| Claude Code | A settings file per session under ShellYard's run folder, passed with `--settings` and removed by `cleanup` |

When a value goes into the tool's own syntax, escape it for that syntax. `tomlString` in
`agents.ts` is an example: it lets a Windows path go into a TOML override unchanged.

### The report script

Tools that can run a program at an event, such as the end of a turn, point that program at
`dist/hook/report.js`. The script takes a JSON document, either as its last argument or on
stdin, and posts it to `POST /api/report/<session>`. It authenticates with the hook token that
`reportEnv(context)` puts in the environment. It always exits 0 quickly and prints nothing, so it
can never get in the tool's way.

The server hands the payload to the session's adapter through `parseReport`, then:

- names the conversation;
- follows the folder;
- marks the session *finished* at the end of a turn. Typing in the session makes it *idle*
  again.

A late report from a conversation that a restart replaced is ignored.

If the tool cannot run a program on its events, it does not need a `parseReport`. It is still
followed from its output.

### Conversations

With `conversations: true`, ShellYard remembers each session's conversation id: the session's
own id if `namesConversation` is true, otherwise the id from the first report. It passes that id
back as `resumeId` when the session is restored after a restart or reopened. `launch` turns it
into the tool's resume command, for example `codex resume <id>`. The id must match
`CONVERSATION_ID`: anything else is refused before it reaches a command line.

The **Conversations** view lists the conversations of `CONVERSATION_KIND` only, which is Claude
Code for now.

## 3. Usage

Usage is kept per provider. Each provider has its own tab in the Usage view, by day, model and
area. The **All** tab adds the tokens of every provider, and the cost only of the providers that
report one. Limits are never added together.

A provider is a `UsageProvider` and needs:

- an `id`;
- a `label`;
- `reportsCost`: when false, its cost shows as "not reported", never as $0, and the **All** tab
  says which providers' costs are left out;
- an `about` text for the view;
- its `limits`, each with a key, labels, and whether it is the *hero* dial shown large.

List the provider in `USAGE_PROVIDERS` in `src/server/usage-providers.ts`. It gets its figures in
one of two ways.

**From the files the tool keeps** (Codex, and Claude Code's transcripts). Write a
`UsageFileSource` and list it in `usageFileSources()`. It has two functions:

- `list()` returns the tool's files. Give each file the conversation it holds, if known, so its
  amounts go under the area of a session open here. `listFiles(root, depth, idOf)` in
  `usage-scanner.ts` covers the usual layout of one file per conversation in a folder tree.
- `scan(text, prev, fallbackAt)` reads complete lines, continuing from the state reached
  earlier. It returns:
  - the amounts: time, model, tokens, and cost if the tool gives one;
  - the latest limit readings, if any;
  - the new state.

  The state can keep running totals per model, and the model in use for formats that name it
  apart from the counts.

The scanner reads only where a file has grown, a bounded amount at a time. It waits for a line
that is still being written, and it saves the point it reached together with the amounts. A
restart therefore neither loses nor double-counts anything. The tool's file format is most
likely undocumented, so `scan` must:

- recognise only the lines it uses, preferably by a marker near the start, so that long lines
  are not parsed for nothing;
- check every value and bound every number;
- skip anything it does not understand, and never throw. If it throws anyway, the scanner skips
  those lines rather than reading them again and again.

**From live reports** (Claude Code's status line). A program that reports running totals while
it works can send them as a `StatusReport` to `UsageStore.record`. The store turns totals into
amounts and sets aside a total that went down or jumped absurdly.

## 4. Tests with recorded payloads

Test against what the tool really writes. Record a payload or a few lines of its files once,
strip anything personal from them, and keep them in the test as small builders, the way
`turnComplete()` in `tests/server/codex.test.ts` and `tokens()` in
`tests/server/codex-usage.test.ts` do. Then cover at least:

- **The launch**: the arguments in order, with and without a model or a conversation to resume,
  and the environment.
- **`parseReport`**: the end of a turn, another event, and things that are not reports at all.
- **A session**, with `SessionManager`, `fakePtyFactory`, `FakeClock` and `useTempHome` from
  `tests/helpers.ts`:
  - it finishes on the report;
  - output after the report does not start a new turn;
  - it is restored continuing its conversation;
  - a late report after a move to another worktree is ignored.
- **`scan`**: amounts and their dates, reading in several steps without counting twice, a count
  that restarts, limits, and damaged, absurd and unknown lines.
- **The source on disk**, with a temporary folder: only the tool's files are listed, nothing
  breaks when the tool never ran, and amounts go to the right model, day and area.

## A minimal adapter

Suppose a tool named `mytool` can run a program at the end of each turn. It is set with
`--on-turn-end <command>`, and the tool passes a JSON payload with `event`, `session` and `cwd`.
Its support is:

```ts
// src/shared/agents.ts
export const SESSION_KINDS = ['claude', 'codex', 'mytool', 'agent', 'shell'] as const;
// in AGENT_TRAITS:
mytool: { label: 'My Tool', status: 'output', prompts: false, conversations: true, models: true, listedModels: false },
// in KIND_ORDER, before 'agent'.

// src/server/agents.ts
const mytool: AgentAdapter = {
  namesConversation: false,
  launch(c) {
    const args = [
      ...(c.resumeId ? ['--resume', c.resumeId] : []),
      '--on-turn-end', `"${process.execPath}" "${c.reportScriptPath}"`,
      ...(c.model ? ['--model', c.model] : []),
      ...c.args,
    ];
    return { args, env: reportEnv(c) };
  },
  parseReport(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.event !== 'string') return null;
    return { turnEnd: o.event === 'turn-end', conversationId: str(o.session), cwd: str(o.cwd) };
  },
  cleanup() {},
};
const ADAPTERS: Partial<Record<SessionKind, AgentAdapter>> = { claude, codex, mytool };

// src/server/shells.ts, in the built-in launchers:
if (has('mytool')) found.push(profile('builtin-mytool', 'My Tool', 'mytool', 'mytool', '#8a63d2'));
```

With this in place, a *My Tool* launcher appears when `mytool` is on the PATH. Its sessions show
as *finished* at the end of each turn, and they continue their conversation after a restart. For
usage, add a provider and a source as described in section 3.
