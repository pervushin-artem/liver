# How Liver works

[Русский](../КАК-ЭТО-РАБОТАЕТ.md) · [Documentation](README.md) · [Back to the main page](../../README.md)

For anyone who wants to understand what runs on the computer and why before installing Liver or
changing its code. No programming knowledge is needed until the section “Processes”.

## The idea

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/how-it-works-en-dark.svg">
  <img src="../images/how-it-works-en-light.svg" alt="Diagram: you write to a bot in Telegram; the agent on your computer works in the project folder with the help of Claude or ChatGPT; Liver starts agents, puts them to sleep and wakes them">
</picture>

- **An agent** is one Telegram bot and one program behind it: Claude Code, Codex or the secretary.
  It has a role, a model and its own conversation.
- **A project** is a working folder and the agents that work in it.
- **Liver** does not think for the agents. It starts them, watches them, puts idle ones to sleep,
  wakes them, keeps their timers and checks who may write to them.

## The parts of Liver

| Part | What it does | Code |
|---|---|---|
| Liver window | shows the panel; closing it does not stop the agents | `desktop/`, the new one `shell/` |
| Panel server | serves the panel to this computer only, passes your commands on | `web-panel/` |
| Core | projects, agents, roles, access lists, the code from your phone | `console-core/` |
| Background service | the only one that starts agents and works out their state | `panel/` on Windows, `console-core/service/` on Linux and macOS |
| Timers | a separate process that fires tasks on schedule | `console-core/timers.mjs` |
| Chat router | gives every chat of a Claude agent its own session | `claude-router/` |
| Codex bridge | connects Codex to Telegram | `codex-bridge/` |
| Secretary | answers in your personal chats | `secretary-bridge/` |

## The path of a message

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/message-path-en-dark.svg">
  <img src="../images/message-path-en-light.svg" alt="Six steps: you write to the bot; Liver wakes the agent if it sleeps; the sender is checked; voice becomes text; the agent works; the answer comes back to the same chat">
</picture>

Who receives the message on the computer depends on the agent:

- **Claude Code, one conversation for all chats** (the default): the Telegram plugin of Claude Code;
- **Claude Code, a separate conversation for each chat**: the chat router. It saves the message to
  disk first, so a crash of the router does not lose it;
- **Codex**: the Codex bridge, in both modes.

One bot token can be read by one program only. That is why each agent needs its own bot, and why
Liver never starts a second copy of an agent.

## Sleep and waking

```mermaid
stateDiagram-v2
    direction TB
    state "Working" as working
    state "Idle" as idle
    state "Asleep: no process, no memory used" as asleep
    [*] --> asleep
    asleep --> idle: a message or a timer
    idle --> working: a task
    working --> idle: the answer is sent
    idle --> asleep: 30 minutes without work
```

- While an agent sleeps, Liver asks Telegram every 10 seconds whether a message is waiting. This
  question does not take the message away: the agent reads it after it starts.
- The conversation continues after sleep.
- An agent with work in the background, such as a long video render, is not put to sleep.
- The secretary never sleeps. Sleep can be turned off in Settings.

## Who can do what

| Who | Write to the agent | Change who can write | Restart, change the model |
|---|---|---|---|
| You, the owner | yes | yes, with a code from your phone | in the Liver window or in your private chat with the bot |
| A person on the agent’s list | yes | no | no |
| Anyone else | no | no | no |
| The agent itself | — | only on your order and with your fresh code | — |

A person on the list gives orders with the **full rights of the agent**. If you add other people,
turn on a separate conversation for each chat: then chats other than your own get no commands and
no code execution. Turn on the code from your phone first: without it Liver cannot tell which chat is yours.

How the access list is protected when the code from the phone is turned on:

```mermaid
flowchart TD
    change["You change the list in the Liver window"] --> code{"Code from your phone"}
    code -- "wrong" --> nothing["Nothing changes. Five wrong codes lock the input for 15 minutes"]
    code -- "right" --> approved["Approved list, signed"]
    approved --> check{"The agent starts: is the list the approved one?"}
    around["Someone edited the file directly"] --> check
    check -- "same or shorter" --> start["The agent starts"]
    check -- "someone was added" --> removed["The extra people are removed, you get a warning"]
    removed --> start
    check -- "cannot be verified" --> stop["The agent does not start"]
```

A change takes effect the next time the agent starts.

## Projects and isolation

```mermaid
flowchart TB
    subgraph shop["Project “Shop”"]
        a1["Agent"] <--> f1[("Folder")]
        a2["Agent"] <--> f1
    end
    subgraph trips["Project “Trips”"]
        a3["Agent"] <--> f2[("Folder")]
    end
    subgraph test["Isolated project “Test”"]
        a4["Agent"] <--> f3[("Folder")]
    end
    shop <-- "open by default" --> trips
    trips x-- "closed both ways" --x test
```

Isolation closes files and messages between agents. An agent you allowed to use “the whole computer” still
sees isolated projects. There are other limits too: a Claude agent can still read other
files with shell commands, and a Codex agent can read files of other projects, though it cannot
change them. If you do not trust a project at all, run it under a separate user account.

## Processes

```mermaid
flowchart TD
    window["Liver window"] --> server["Panel server, 127.0.0.1"]
    server -- "commands" --> service["Background service"]
    service -- "states of agents" --> server
    server --> timers["Timers"]
    service --> launcher["Agent launcher: one copy per bot, access check"]
    launcher --> plugin["Claude Code with the Telegram plugin"]
    launcher --> router["Chat router"] --> session["Claude Code session for each chat"]
    launcher --> bridge["Codex bridge"] --> codex["codex app-server"]
    launcher --> secretary["Secretary"]
```

| | Windows | Linux and macOS |
|---|---|---|
| Background service | PowerShell, `panel/launch-all.ps1` | Node.js, `console-core/service/service.mjs` |
| Where a Claude agent runs | the Liver window or a Windows Terminal tab | a `tmux` session |
| Bot tokens | Codex: encrypted by Windows; Claude: a file in the agent’s folder | files only your account can read |
| Start at sign-in | Task Scheduler | systemd user service or LaunchAgent |
| Rights | administrator by default, can be turned off | your ordinary account |

The service does not hold agents as its children: you can restart Liver, and the agents keep working.

## What is stored and what is sent

The program is in the `app` folder, everything it accumulates is in `data` next to it: agents, roles,
tokens, conversations, settings. Updating replaces only the program.

| Where it goes | What |
|---|---|
| Telegram | messages and files of your chats with the agents |
| Anthropic or OpenAI | what the agent reads while it works, as in Claude Code and Codex themselves |
| DeepSeek | the same, only for agents you moved to DeepSeek |
| GitHub | checking for updates and downloading them |

With a model on this computer, the text is not sent to any AI service.

## Read more

The detailed documents are in Russian: [architecture](../АРХИТЕКТУРА.md),
[security](../БЕЗОПАСНОСТЬ.md), [chats](../ЧАТЫ.md), [timers](../ТАЙМЕРЫ.md),
[Codex agents](../CODEX.md), [Linux and macOS](../ПЕРЕНОС.md).
