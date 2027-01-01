// Схемы главной страницы и «Как это работает» (docs/images/*.svg): общая схема и путь сообщения.
// Один рисунок на четыре файла: два языка и две темы GitHub (<picture> в документе выбирает сам).
//   node tools/readme-diagrams.mjs [папка]
// Менять схему — здесь; tests/test-docs.mjs сверяет файлы docs/images с этим кодом равенством.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "../console-core/platform/is-main.mjs";

const THEMES = {
  light: { paper: "#faf9f6", card: "#ffffff", zone: "#f1f0eb", line: "#cfccc4", ink: "#16171a", muted: "#565960", accent: "#b5380c", soft: "#fcf1eb" },
  dark: { paper: "#15171c", card: "#22252c", zone: "#1b1e24", line: "#444954", ink: "#f0eee9", muted: "#adb2bd", accent: "#ff8f66", soft: "#33231d" },
};
const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Noto Sans', sans-serif";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Кисти одной темы: карточка, зона, стрелка, подпись. */
function brushes(c) {
  const text = (x, y, value, { size = 14, weight = 400, fill = c.muted, anchor = "start" } = {}) =>
    `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(value)}</text>`;
  const rect = (x, y, w, h, { fill, stroke = c.line, r = 12, dash = "" }) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`;
  return {
    text,
    /** Карточка: заголовок и строки под ним; accent — рамка и фон акцентом. */
    card: (x, y, w, h, [title, ...lines], { accent = false, badge = "" } = {}) => [
      rect(x, y, w, h, { fill: accent ? c.soft : c.card, stroke: accent ? c.accent : c.line }),
      ...(badge ? [`<circle cx="${x + 26}" cy="${y + 29}" r="13" fill="${c.accent}"/>`, text(x + 26, y + 34, badge, { size: 14, weight: 700, fill: c.paper, anchor: "middle" })] : []),
      text(x + (badge ? 48 : 16), y + 34 - (badge ? 0 : 4), title, { size: 16, weight: 650, fill: c.ink }),
      ...lines.map((line, i) => text(x + 16, y + (badge ? 62 : 52) + i * 20, line)),
    ].join("\n"),
    zone: (x, y, w, h, title, { fill = c.zone } = {}) => [rect(x, y, w, h, { fill, r: 16 }), text(x + 18, y + 27, title, { size: 15, weight: 650, fill: c.accent })].join("\n"),
    /** Стрелка по точкам; both — в обе стороны. */
    arrow: (points, { both = false, dash = false } = {}) =>
      `<polyline points="${points.map((p) => p.join(",")).join(" ")}" fill="none" stroke="${c.accent}" stroke-width="2"${dash ? ' stroke-dasharray="5 5"' : ""} marker-end="url(#tip)"${both ? ' marker-start="url(#tip)"' : ""}/>`,
  };
}

function svg(theme, width, height, { title, description }, body) {
  const c = THEMES[theme];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="title description" font-family="${FONT}">
<title id="title">${esc(title)}</title>
<desc id="description">${esc(description)}</desc>
<defs><marker id="tip" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="${c.accent}"/></marker></defs>
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="18" fill="${c.paper}" stroke="${c.line}"/>
${body(brushes(c)).join("\n")}
</svg>
`;
}

const OVERVIEW = {
  en: {
    title: "How Liver works", description: "You write to a bot in Telegram. The agent behind the bot runs on your computer, works in the project folder and answers in the chat. Liver starts agents, puts them to sleep and wakes them.",
    you: ["You", "text, voice, files", "from any device"], telegram: ["Telegram", "one bot", "for each agent"], ai: ["Claude, ChatGPT", "the model thinks here,", "on your subscription"],
    computer: "Your computer", agents: "Agents",
    claude: ["Claude Code agent", "Telegram plugin or chat router"], codex: ["Codex agent", "connected by the Codex bridge"], secretary: ["Secretary", "answers your personal chats"],
    folder: ["Project folder", "files, notes, code", "shared by the", "project’s agents"],
    care: "starts, puts to sleep, wakes", liver: "Liver",
    window: ["Liver window", "what you see"], server: ["Panel server", "this computer only"], core: ["Core", "projects, access"],
    service: ["Background service", "watches, starts, stops agents"], timers: ["Timers", "tasks on schedule"],
    note: ["Liver has no server of its own.", "Agents, settings and bot tokens", "are stored on your computer."],
  },
  ru: {
    title: "Как работает Liver", description: "Вы пишете боту в Telegram. Агент за этим ботом работает на вашем компьютере, в папке проекта, и отвечает в чат. Liver запускает агентов, усыпляет и будит их.",
    you: ["Вы", "текст, голос, файлы", "с любого устройства"], telegram: ["Telegram", "свой бот", "у каждого агента"], ai: ["Claude, ChatGPT", "здесь думает модель,", "по вашей подписке"],
    computer: "Ваш компьютер", agents: "Агенты",
    claude: ["Агент Claude Code", "плагин Telegram или роутер чатов"], codex: ["Агент Codex", "подключён через мост Codex"], secretary: ["Секретарь", "отвечает в вашей личке"],
    folder: ["Папка проекта", "файлы, заметки,", "код: общие для", "агентов проекта"],
    care: "запускает, усыпляет, будит", liver: "Liver",
    window: ["Окно Liver", "что вы видите"], server: ["Сервер панели", "только этот ПК"], core: ["Ядро", "проекты, доступ"],
    service: ["Фоновая служба", "следит, запускает, останавливает"], timers: ["Таймеры", "задания по расписанию"],
    note: ["Своего сервера у Liver нет.", "Агенты, настройки и токены ботов", "хранятся на вашем компьютере."],
  },
};

function overview(theme, lang) {
  const t = OVERVIEW[lang];
  const { paper, ink, muted } = THEMES[theme];
  return svg(theme, 1040, 652, t, ({ text, card, zone, arrow }) => [
    zone(444, 24, 572, 604, t.computer),
    zone(464, 66, 312, 300, t.agents, { fill: paper }),
    zone(464, 420, 536, 192, t.liver, { fill: paper }),
    card(24, 110, 188, 96, t.you, { accent: true }),
    card(244, 110, 164, 96, t.telegram),
    card(206, 262, 202, 96, t.ai),
    card(480, 104, 280, 74, t.claude),
    card(480, 190, 280, 74, t.codex),
    card(480, 276, 280, 74, t.secretary),
    card(816, 150, 184, 116, t.folder, { accent: true }),
    card(480, 458, 150, 66, t.window),
    card(642, 458, 178, 66, t.server),
    card(832, 458, 152, 66, t.core),
    card(480, 534, 288, 66, t.service),
    card(780, 534, 204, 66, t.timers),
    arrow([[212, 158], [244, 158]], { both: true }),
    arrow([[408, 158], [464, 158]], { both: true }),
    arrow([[408, 310], [464, 310]], { both: true }),
    arrow([[776, 208], [816, 208]], { both: true }),
    arrow([[620, 420], [620, 366]]),
    text(634, 398, t.care),
    ...t.note.map((line, i) => text(24, 486 + i * 24, line, { size: 15, fill: i ? muted : ink, weight: i ? 400 : 650 })),
  ]);
}

const MESSAGE = {
  en: {
    title: "The path of a message", description: "Six steps: you write to the bot; Liver wakes the agent if it is asleep; the sender is checked; voice becomes text; the agent does the work; the answer comes back to the same chat.",
    steps: [
      ["You write to the bot", "Text, voice, a photo or a file.", "Telegram keeps the message", "until the agent takes it."],
      ["The agent wakes up", "Asleep? Liver notices the", "message and starts it. This", "check runs every 10 seconds."],
      ["Is the sender allowed?", "Only people on the agent’s", "access list get through.", "Others are not heard."],
      ["Voice becomes text", "Speech is recognized on your", "computer. Photos and files", "are downloaded for the agent."],
      ["The agent works", "It reads and changes files,", "runs commands, searches", "the web: what its rights allow."],
      ["The answer comes back", "To the same chat, with files.", "After 30 idle minutes the", "agent goes to sleep again."],
    ],
  },
  ru: {
    title: "Путь сообщения", description: "Шесть шагов: вы пишете боту; если агент спит, Liver его будит; отправителя проверяют; голос становится текстом; агент делает работу; ответ приходит в тот же чат.",
    steps: [
      ["Вы пишете боту", "Текст, голос, фото или файл.", "Сообщение ждёт в Telegram,", "пока агент его не заберёт."],
      ["Агент просыпается", "Если он спал, Liver увидит", "сообщение и запустит его.", "Проверка — раз в 10 секунд."],
      ["Можно ли ему писать?", "Дальше проходят только люди", "из списка доступа агента.", "Остальных он не слышит."],
      ["Голос — в текст", "Речь распознаётся на вашем", "компьютере. Фото и файлы", "скачиваются для агента."],
      ["Агент работает", "Читает и правит файлы,", "запускает команды, ищет в", "сети — в пределах своих прав."],
      ["Ответ приходит", "В тот же чат, вместе с файлами.", "Через 30 минут без дела", "агент снова засыпает."],
    ],
  },
};

function messagePath(theme, lang) {
  const t = MESSAGE[lang];
  const [w, h] = [284, 126];
  const at = (i) => [24 + (i % 3) * 334, 28 + Math.floor(i / 3) * 180];
  return svg(theme, 1000, 362, t, ({ card, arrow }) => [
    ...t.steps.map((lines, i) => card(...at(i), w, h, lines, { badge: String(i + 1), accent: i === 0 || i === 5 })),
    ...[0, 1, 3, 4].map((i) => { const [x, y] = at(i); return arrow([[x + w, y + h / 2], [x + 334, y + h / 2]]); }),
    arrow([[834, 154], [834, 181], [166, 181], [166, 208]]),
  ]);
}

/** Все файлы схем: имя → содержимое. */
export function diagrams() {
  const files = {};
  for (const [name, draw] of [["how-it-works", overview], ["message-path", messagePath]]) {
    for (const lang of ["en", "ru"]) for (const theme of Object.keys(THEMES)) files[`${name}-${lang}-${theme}.svg`] = draw(theme, lang);
  }
  return files;
}

if (isMain(import.meta.url)) {
  const dir = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "images");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(diagrams())) writeFileSync(join(dir, name), text);
}
