# Liver

**English** · [Русский](README.ru.md) · [Website](https://pervushin-artem.github.io/liver/) · [Documentation](docs/en/README.md)

**Your team of AI agents that lives on your own computer and works with you in Telegram.**

You write or send a voice message from your phone. An agent — Claude Code or Codex — does the
job on your computer: finds information, edits files, writes code, prepares a document. The
result comes back to the same chat. Liver is the program that keeps these agents running: it
starts them, puts them to sleep, wakes them on time and decides who may write to them.

[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-b5380c)](LICENSE) ![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-16171a) ![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex-16171a)

![The Liver window: two projects, four agents and what each one is doing](docs/images/panel-en.png)

**Download:** [Windows](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Setup-Windows.exe) ·
[Mac (Apple silicon)](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Mac-Apple.pkg) ·
[Mac (Intel)](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Mac-Intel.pkg) ·
[Linux x64](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Linux.deb) ·
[Linux ARM](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Linux-ARM.deb).
One file, everything is inside. Liver is used daily on Windows; the Mac and Linux versions are
[still being tested](#platforms).

## Who it is for

- You already pay for Claude or ChatGPT and want it to **work with your files**, not only chat.
- You want to give tasks **from your phone**, while the computer at home does them.
- You need **several helpers** with different roles, each with its own memory.
- You want agents, settings and bot tokens to **stay on your computer**. Liver has no server of
  its own and no sign-up. What an agent reads and writes still goes to the AI service you chose
  and to Telegram, as in their own apps.

## What it can do

### Work from Telegram

Every agent is a Telegram bot. Send text, voice, photos, files or video. Voice is turned into text
on your computer. The agent replies with text, files and pictures. If it gets stuck, press
**Restart** in the bot menu: Liver does that itself, even when the agent no longer answers.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/telegram-en-dark.png">
  <img src="docs/images/telegram-en.png" alt="Illustration: agents in a Telegram group hand work to each other; a personal agent answers a voice message">
</picture>

### A team, not one bot

Agents of one project share its folder. They write to each other through Liver, and you get a
copy of these messages in Telegram. You can also put several agents in one group. By default an
agent keeps one conversation for all its chats; you can give
[each chat its own memory](docs/ЧАТЫ.md).

### Work on a schedule

“Every weekday at 9, send me a summary of the news.” Say it to the agent or set a timer in Liver.
A timer does not disappear when the agent or the computer restarts, and it can wake a sleeping agent.

![The Schedule page: what already ran today and what comes next](docs/images/panel-schedule-en.png)

### Sleep when idle

After 30 minutes without work an agent shuts down and frees memory. A new message or a timer
starts it again, and the conversation continues from where it stopped.

### Use the computer, when you ask

In your private chat an agent can look at the screen, move the mouse and type. You see it happening and
can take control back at any moment. On Linux this works in an X11 session only.

### Different engines

| Agent | What it runs on |
|---|---|
| Claude Code | your Claude subscription |
| Codex | your ChatGPT subscription |
| Model on this computer | no subscription: a free model, weaker, for simple tasks; needs a fairly powerful computer |
| DeepSeek | the DeepSeek cloud with your key, paid by use; data goes to a company in China |

There is also a [secretary](docs/СЕКРЕТАРЬ.md): it prepares answers in your personal Telegram
chats and by default sends them only after you approve. It is set up by hand, with a file.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/how-it-works-en-dark.svg">
  <img src="docs/images/how-it-works-en-light.svg" alt="Diagram: you write to a bot in Telegram; the agent on your computer works in the project folder with the help of Claude or ChatGPT; Liver starts agents, puts them to sleep and wakes them">
</picture>

What happens to one message:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/message-path-en-dark.svg">
  <img src="docs/images/message-path-en-light.svg" alt="Six steps: you write to the bot; Liver wakes the agent if it sleeps; the sender is checked; voice becomes text; the agent works; the answer comes back to the same chat">
</picture>

More, with diagrams of sleep, access and processes: [How it works](docs/en/how-it-works.md).

## Platforms

| System | Status |
|---|---|
| **Windows 10/11** | supported; Liver is used on it every day |
| **macOS, Linux** | being tested: everything is built and passes automated tests, but has **not** yet been tried with real Claude, Codex and Telegram accounts. Start with a test bot and a test folder ([details](docs/ПЕРЕНОС.md)) |

The interface is in English and Russian. You choose the language on first start.

## Install

1. Download the file for your system and open it.

   | System | File |
   |---|---|
   | Windows 10/11 | [Liver-Setup-Windows.exe](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Setup-Windows.exe) |
   | Mac with Apple silicon (M1 and newer) | [Liver-Mac-Apple.pkg](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Mac-Apple.pkg) |
   | Mac with Intel | [Liver-Mac-Intel.pkg](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Mac-Intel.pkg) |
   | Ubuntu, Debian and relatives, x64 | [Liver-Linux.deb](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Linux.deb) |
   | Ubuntu, Debian and relatives, ARM (Raspberry Pi 4 and 5) | [Liver-Linux-ARM.deb](https://github.com/pervushin-artem/liver/releases/latest/download/Liver-Linux-ARM.deb) |

2. The system will warn about an unknown developer: the files are not signed yet.
   On Windows press **More info → Run anyway**. On a Mac close the warning, then open
   System Settings → Privacy & Security and press **Open Anyway**.
3. Allow the installation when the system asks for administrator permission.

The installer is 700–950 MB and needs the internet at the end, to get the latest fixes.
On Windows it carries Microsoft WebView2 and installs it only if it is missing; Microsoft's terms are
in Settings → Licenses.

> [!IMPORTANT]
> On Windows, Liver and its agents run with administrator rights by default, so that agents can
> control any window. You can turn this off in Settings.
> [What this means for security](docs/БЕЗОПАСНОСТЬ.md#права-администратора-на-windows).

To remove Liver: Windows Settings → Apps; on a Mac, the menu **Liver → Uninstall Liver…**; on
Linux, `sudo apt remove liver`. Your data stays in the `data` folder next to the program.

<details>
<summary>Install on a server with no screen (Ubuntu, Debian)</summary>

The agents run on a rented server and you manage them from Telegram. On the server, over SSH:

```sh
curl -fsSL https://raw.githubusercontent.com/pervushin-artem/liver/main/install/server.sh | sudo bash
sudo liver setup
```

How to open the panel page through an SSH tunnel, secure the server and make a backup:
[Liver on a server](docs/СЕРВЕР.md) (in Russian).

</details>

<details>
<summary>Install from the repository: other Linux systems and developers</summary>

You need Node.js 22 or newer and `git`; for Claude agents also [Bun](https://bun.sh); on Linux and
macOS also `ps` and `tmux`. For computer control: on Linux `xdotool`, ImageMagick and
`notify-send`, on macOS `cliclick`.

```sh
git clone https://github.com/pervushin-artem/liver.git liver-setup
node liver-setup/install/install.mjs
```

The installer asks where to put Liver. `--to <folder>` skips the question, `--autostart` also
starts Liver in the background when you sign in.

</details>

## First steps

After installation no agent is running yet, and that is expected. Liver shows a **Getting started** card:

1. **Turn on agent management** — one button.
2. **Protect access with a code from your phone** — scan a QR code with an authenticator app.
3. **Create a project** — a name is enough.
4. **Create an agent** — a wizard asks one question at a time: subscription, name, project, bot,
   who can write, model. It also shows how to get a free bot from `@BotFather`.
5. **Write to your bot** in Telegram. The agent wakes up and answers.

<img src="docs/images/panel-new-agent-en.png" width="560" alt="The New agent wizard, step 1 of 7: choose who will do the agent’s thinking">

**Where to find your Telegram id.** Liver uses this number to know who is writing. Open the bot
**@userinfobot** in Telegram and send it anything: it replies with a line like `Id: 123456789`.

## Security

An agent can do on your computer what you allow it to do, so the main question is who can give it
orders.

- **Only people on the agent’s list are heard.** With protection turned on, the list changes only with a code from your phone.
- **The Liver window opens only on this computer.** Other devices cannot connect to it.
- **A project can be isolated**, so that its agents work only with its files.
- **There are limits.** All agents run under your user account. Liver protects from mistakes and
  from strangers in a chat, not from a malicious program already running on your computer.

<img src="docs/images/panel-protection-en.png" width="720" alt="Turning on protection: a QR code for an authenticator app and a field for the six-digit code">

The QR code and the key in the picture are made up. Read more:
[who can do what](docs/en/how-it-works.md#who-can-do-what), [full threat model](docs/БЕЗОПАСНОСТЬ.md) (in Russian).
Found a vulnerability? [Report it privately](SECURITY.md).

## Documentation

| I want to… | Read |
|---|---|
| understand how it is built | [How it works](docs/en/how-it-works.md) |
| find the right document | [Documentation index](docs/en/README.md) |
| fix a problem | [Troubleshooting](docs/НЕПОЛАДКИ.md) (in Russian) |

Detailed documents are in Russian for now.

## Contributing

Bug reports, ideas and translations are welcome: [open an issue](https://github.com/pervushin-artem/liver/issues/new/choose).
Before changing the code, read [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright (C) 2026 the Liver authors. Liver is free software under the
[GNU Affero General Public License v3.0](LICENSE) or any later version: you may use, change and
share it. If you distribute a changed version or run it as a service for other people, you must
publish your changes under the same license.

Liver is an independent project. It is not affiliated with Anthropic, OpenAI or Telegram.
