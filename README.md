# Liver — a team of AI agents that works with you in Telegram

**English** · [Русский](README.ru.md) · **[Website](https://pervushin-artem.github.io/liver/)**

[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-b5380c)](LICENSE) ![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-16171a) ![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex-16171a)

> Free and open source. Runs on your own computer with your own Claude or ChatGPT subscription — no Liver servers, no sign-up.

**Liver** runs a team of AI agents on your own computer, and **Telegram is where you work
with them**. Every agent is a Telegram bot: you write or send a voice message, and the
agent answers, sends files and pictures, and reports back. Put several agents in one group
and they **work together**: one does its part and hands the next step to another by name,
while you watch and steer. A web panel shows what every agent is doing right now and lets
you start, stop, put to sleep, change the model, schedule timers and decide who may write
to each agent.

## Working through Telegram

![Illustration: agents in a Telegram group hand work to each other; a personal agent answers a voice message](docs/images/telegram-en.png)

- **You manage agents from Telegram**: plain text or voice, from your phone, wherever you are.
  If an agent hangs, choose **Restart** in its bot menu: the panel restarts it after you
  confirm, even when the agent itself no longer answers.
- **Agents talk to each other in groups**: an agent answers only when it is addressed
  (by name, mention or reply), sees the rest as context, and can pass a task to another
  agent by name. A guard pauses a chat if bots start answering each other in a loop.
- **Each chat has its own memory** in per-chat mode, so a group, a colleague and you never
  share a conversation ([docs/ЧАТЫ.md](docs/ЧАТЫ.md)).
- **Access is yours to grant**: only people you approve with a code from your phone can
  write to an agent.

## The panel

![The Liver web panel: projects, agents and what each one is doing](docs/images/panel-en.png)

Agent types:

- **Claude Code**: a Claude Code session behind a Telegram bot;
- **Codex**: OpenAI Codex through the bridge in `codex-bridge/`;
- **secretary**: answers your personal Telegram chats on your behalf, with drafts you approve.

Each project has its own working folder. Agents of one project share its data. By default
agents of other projects can reach it too; an isolated project (for example, a test one) is
kept apart in both directions, within the limits described honestly in
[docs/БЕЗОПАСНОСТЬ.md](docs/БЕЗОПАСНОСТЬ.md). The panel folder and bot tokens
are always closed to agents; access lists are read-only to them.

The control panel is the **Liver app**: the web panel in its own window on the computer
where the agents run (the server listens on `127.0.0.1` only, so other devices cannot open
it). From your phone you work with the agents through Telegram. A background service starts agents, puts idle ones to sleep, and wakes
them on a new message or timer: on Windows the hidden supervisor `panel/launch-all.ps1
-Headless`, on Linux and macOS `console-core/service/service.mjs`.

The repository holds **only code**. The agent registry, roles, bot tokens, sessions and
transcripts live in your user profile, so several people can use one copy of the code,
each with their own agents.

## Platforms

| | Status |
|---|---|
| **Windows 10/11** | supported; this is where the panel runs every day |
| **Linux, macOS** | in progress: the service, sleep, timers, autostart and installer exist and pass automated tests, but have **not** yet been tried with real Claude, Codex and Telegram accounts. Use only a test bot and a test folder. See [docs/ПЕРЕНОС.md](docs/ПЕРЕНОС.md) |

The interface speaks English and Russian; you pick the language on first start. The
detailed documentation in `docs/` is in Russian for now; English translations will follow.

## Install

Download the file for your system and open it. Everything Liver needs is inside; you only need
the internet: at the end of installation Liver downloads the latest fixes itself.

| System | File |
|---|---|
| Windows 10/11 | [Liver-Setup-Windows.exe](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Setup-Windows.exe) |
| Mac with Apple silicon (M1 and newer) | [Liver-Mac-Apple.pkg](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Mac-Apple.pkg) |
| Mac with Intel | [Liver-Mac-Intel.pkg](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Mac-Intel.pkg) |
| Ubuntu, Debian and relatives (x64: most PCs and laptops) | [Liver-Linux.deb](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Linux.deb) |
| Ubuntu, Debian and relatives (ARM: Raspberry Pi 4 and 5, ARM laptops and servers) | [Liver-Linux-ARM.deb](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Linux-ARM.deb) |

You also need a Claude or ChatGPT subscription and one Telegram bot per agent (free, from
`@BotFather`). Liver connects to Claude or ChatGPT with the **Connect** button: for Claude it
installs Claude Code and the Telegram plugin and opens the sign-in page.

The files are not signed yet, so the system warns that the developer is unknown:

- **Windows**: press **More info**, then **Run anyway**;
- **macOS**: close the warning, then open System Settings → Privacy & Security and press **Open Anyway**.

By default Liver goes to the programs folder (`Program Files`, `/Applications` or `/opt`): the
system asks for administrator permission once, after that Liver works and updates itself without
it. On Windows you can choose another folder. On Windows Liver and its agents run with
administrator rights so that agents can control Task Manager (Windows asks for permission for
this once too; turn it off in Settings, risk — [docs/БЕЗОПАСНОСТЬ.md](docs/БЕЗОПАСНОСТЬ.md)).
The layout is always the same:

```
Liver/
  app/    the program
  data/   everything it accumulates: agents, chats, tokens, settings
```

Removing Liver (Windows Settings → Apps; on a Mac, the **Liver → Uninstall Liver…** menu of the
app; `sudo apt remove liver`) stops the agents first and keeps `data`.

**The Liver app** shows the panel in its own window (Electron). Closing the window keeps the app
as a tray icon; quitting from the icon's menu removes the window while the agents keep working.
It does not start with the system.

### From the repository

For other Linux systems and for developers. You need Node.js 22 or newer, `git`, for Claude
agents [Bun](https://bun.sh), and on Linux and macOS `ps` and `tmux`. Computer control on Linux
(X11) also needs `xdotool`, ImageMagick and `notify-send`, on macOS `cliclick`.

```sh
git clone https://github.com/pervushin-artem/liver.git liver-setup
node liver-setup/install/install.mjs
```

The installer asks where to put Liver. Options: `--to <folder>` skips the question,
`--autostart` also starts the panel in the background at sign-in.

## First start

On first start nothing is running, and that is expected. The panel walks you through a
**First steps** card, one step at a time:

1. **Turn on agent management**: the background service, with one button.
2. **Protect access with a code from your phone**: a second factor (QR code for an
   authenticator app). Without it the list of who may write to an agent cannot change.
   Skipped it? The overview shows a banner with a “Turn on protection” button (the same window).
3. **Create a project**: a name is enough.
4. **Create an agent**: a step-by-step wizard (subscription, name, project, bot token, who may
   write, model). At the end a button opens your bot in Telegram.
5. **Allow yourself to write to the agent**, if you did not add yourself in the wizard.

**How to find your Telegram id.** It is a number; the panel uses it to know who is writing to
an agent. Open the bot **@userinfobot** in Telegram and send it anything: it replies with a
line like `Id: 123456789`. Enter that number. To let another person write to an agent, ask
them to do the same and send you their number.

Then write to the bot in Telegram: a sleeping agent starts by itself. Sleep is on by
default: an idle agent shuts down and wakes on the next message or timer, so it does not
use memory while it waits.

## Moving from the old scheme

The old scheme is a separate launcher with a built-in role for each Claude bot and a folder with
`agent.json` for each Codex agent. These commands move such agents into the registry:

```powershell
# Claude agents: from an old copy of the repository or from a commit in history
powershell -ExecutionPolicy Bypass -File install\migrate-legacy-launchers.ps1 -GitRef <commit> -OutHome "$env:USERPROFILE\Desktop\Liver\data\panel" -ProjectId main
# Codex agents of the old scheme
node install\import-codex-agents.mjs --dry-run
node install\import-codex-agents.mjs
```

State folders (tokens, sessions, models) are left as they are, and running agents need not be
stopped. Details, including 2FA during the move, are in [docs/КОНФИГУРАЦИЯ.md](docs/КОНФИГУРАЦИЯ.md).

## Security in brief

- the panel listens on `127.0.0.1` only, and you enter it with a one-time link;
- who may write to an agent changes only with a code from your authenticator app;
- a project can be isolated from the others, with honestly documented limits;
- running programs inside chats is switched off until a safe sandbox exists
  ([docs/ПЕСОЧНИЦА.md](docs/ПЕСОЧНИЦА.md)).

Found a vulnerability? Please report it privately to the maintainer rather than in a public issue.

## Documentation (in Russian for now)

| Document | Topic |
|---|---|
| [docs/ЭКСПЛУАТАЦИЯ.md](docs/ЭКСПЛУАТАЦИЯ.md) | using the web panel: every page, action and agent state |
| [docs/НЕПОЛАДКИ.md](docs/НЕПОЛАДКИ.md) | troubleshooting: sign-in needed, duplicates, unapproved access, missing isolation |
| [docs/КОНФИГУРАЦИЯ.md](docs/КОНФИГУРАЦИЯ.md) | the registry of projects and agents, where files live, environment variables, migration |
| [docs/БЕЗОПАСНОСТЬ.md](docs/БЕЗОПАСНОСТЬ.md) | threat model: web panel, second factor and approved lists, project isolation and its limits |
| [docs/АГЕНТЫ.md](docs/АГЕНТЫ.md) | what an agent is, how it talks to people and to other panel agents |
| [docs/ЛОКАЛЬНЫЕ-МОДЕЛИ.md](docs/ЛОКАЛЬНЫЕ-МОДЕЛИ.md) | an agent without a subscription: a free model on this computer (what hardware it needs, setup, limits, safety) or DeepSeek in the cloud by API key (price, consent, daily cap) |
| [docs/ПЕСОЧНИЦА.md](docs/ПЕСОЧНИЦА.md) | why running programs in chats is off, and the design of the new sandbox |
| [docs/ЧАТЫ.md](docs/ЧАТЫ.md) | per-chat mode: separate memory and transcript for each chat of a bot |
| [docs/CODEX.md](docs/CODEX.md) | Codex agents: the bridge, sandbox, file delivery, schedules |
| [docs/СЕКРЕТАРЬ.md](docs/СЕКРЕТАРЬ.md) | the secretary agent |
| [docs/ТАЙМЕРЫ.md](docs/ТАЙМЕРЫ.md) | panel timers: schedules that never expire, and how they are delivered |
| [docs/ПЕРЕВОДЫ.md](docs/ПЕРЕВОДЫ.md) | translating the interface and adding a language |
| [docs/ПЕРЕНОС.md](docs/ПЕРЕНОС.md) | Linux and macOS: how each part works there, what is not yet verified on real machines |
| [docs/АРХИТЕКТУРА.md](docs/АРХИТЕКТУРА.md) | how it works inside: processes, states, sleep, single instance |
| [docs/РАЗРАБОТКА.md](docs/РАЗРАБОТКА.md) | tests, invariants, how to change code and docs |
| [docs/ЭТАЛОН-КОДА.md](docs/ЭТАЛОН-КОДА.md) | the code standard: target architecture, mandatory rules, review checklist; read before any change |

## License

Copyright (C) 2026 the Liver authors. Liver is free software under the
[GNU Affero General Public License v3.0](LICENSE) or any later version: you may use,
change and share it, and if you distribute a changed version or run it as a service for
other people, you must publish your changes under the same license.

## Tests

```sh
node --test tests/*.mjs
```

On Windows also run the PowerShell suites `tests/Test-*.ps1`. What each suite checks is
listed in [docs/РАЗРАБОТКА.md](docs/РАЗРАБОТКА.md).
