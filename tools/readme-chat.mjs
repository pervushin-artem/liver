// Иллюстрация для README: как агенты работают вместе в чатах Telegram. Это рисунок на
// выдуманных людях и ботах, без логотипов и оформления Telegram; подпись под ним говорит,
// что это иллюстрация. И картинка предпросмотра ссылки. Снимает их tools/readme-screenshots.mjs.

import { readFileSync } from "node:fs";

const TEXT = {
  en: {
    title: "How it looks in Telegram (illustration)",
    group: "Shop team · group", dm: "Trip planner · private chat", you: "You", bot: "bot",
    support: "Support", content: "Content", images: "Images", planner: "Trip planner",
    g1: "Content, please write a description for the new mug and ask Images for a picture.",
    g2: "Done: “A white ceramic mug, 350 ml, safe in the dishwasher.” Images, please draw it on a wooden table.",
    g3: "Here is the picture.",
    g4: "I will answer customers about it from now on.",
    d1: "Voice message · 0:08",
    d2: "Found tickets for the 14th: the morning flight is the cheapest. Shall I remind you to check in a day before?",
    yes: "Yes, please.",
    d3: "Timer set: the 13th at 9:00 — online check-in."
  },
  ru: {
    title: "Как это выглядит в Telegram (иллюстрация)",
    group: "Команда магазина · группа", dm: "Поездки · личный чат", you: "Вы", bot: "бот",
    support: "Поддержка", content: "Контент", images: "Картинки", planner: "Поездки",
    g1: "Контент, напиши описание новой кружки и попроси Картинки нарисовать её.",
    g2: "Готово: «Белая керамическая кружка, 350 мл, можно мыть в посудомоечной машине». Картинки, нарисуйте её на деревянном столе.",
    g3: "Вот картинка.",
    g4: "Теперь буду отвечать покупателям про неё.",
    d1: "Голосовое · 0:08",
    d2: "Нашёл билеты на 14-е: утренний рейс дешевле всего. Напомнить про регистрацию за сутки?",
    yes: "Да, напомни.",
    d3: "Таймер заведён: 13-го в 9:00 — регистрация на рейс."
  },
};

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Шрифты панели — внутри страницы: вид не зависит от шрифтов машины, где снимают.
const font = (family, name) => `@font-face { font-family: "${family}"; font-weight: 400 700; src: url(data:font/woff2;base64,${readFileSync(new URL(`../web-panel/public/${name}.woff2`, import.meta.url)).toString("base64")}) format("woff2"); `;
const FONTS = [
  `${font("Onest", "onest-latin")}unicode-range: U+0000-00FF, U+2000-206F; }`,
  `${font("Onest", "onest-cyrillic")}unicode-range: U+0400-045F; }`,
  `${font("JetBrains Mono", "jetbrains-mono-latin")}unicode-range: U+0000-00FF; }`,
].join("\n");

const LIGHT = "--back: #eceef1; --ink: #1d2329; --muted: #5b6570; --chat: #f7f8fa; --line: #dde1e6; --bubble: #ffffff; --mine: #e6f1fb; --mine-line: #cfe2f4; --who: #2f6296; --chip: #eef0f3;";
const DARK = "--back: #15171c; --ink: #eceef1; --muted: #a8afb9; --chat: #1b1e24; --line: #353a44; --bubble: #262a32; --mine: #1f3a55; --mine-line: #2f5378; --who: #8dbdf0; --chip: #363c47;";

const MUG = `<svg viewBox="0 0 64 64" width="72" height="72"><path d="M12 18h30v24a10 10 0 0 1-10 10H22a10 10 0 0 1-10-10z" fill="#fff"/><path d="M42 24h4a8 8 0 0 1 0 16h-4" fill="none" stroke="#fff" stroke-width="5"/><path d="M12 18h30v5H12z" fill="#7a4a24"/></svg>`;

/** HTML страницы-иллюстрации на языке lang; тема — по настройке браузера. */
export function chatIllustration(lang) {
  const t = TEXT[lang];
  const msg = (who, color, text, { extra = "" } = {}) => `
    <div class="msg">
      <div class="ava" style="background:${color}">${esc(who[0])}</div>
      <div class="bubble"><div class="who">${esc(who)} <span class="badge">${esc(t.bot)}</span></div>${extra}${text ? `<div>${esc(text)}</div>` : ""}</div>
    </div>`;
  const mine = (text, extra = "") => `<div class="msg mine"><div class="bubble">${extra}${text ? `<div>${esc(text)}</div>` : ""}</div></div>`;
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><style>
    ${FONTS}
    :root { ${LIGHT} }
    @media (prefers-color-scheme: dark) { :root { ${DARK} } }
    body { margin: 0; font: 15.5px/1.45 "Onest", sans-serif; background: var(--back); color: var(--ink); }
    h1 { margin: 0; padding: 18px 24px 4px; font-size: 16px; font-weight: 600; color: var(--muted); }
    .wrap { display: grid; grid-template-columns: 1.15fr 1fr; gap: 18px; padding: 12px 24px 24px; }
    .chat { background: var(--chat); border: 1px solid var(--line); border-radius: 14px; overflow: hidden; }
    .head { padding: 12px 16px; font-weight: 600; background: var(--bubble); border-bottom: 1px solid var(--line); }
    .body { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
    .msg { display: flex; gap: 10px; align-items: flex-end; max-width: 88%; }
    .msg.mine { align-self: flex-end; }
    .ava { flex: none; width: 34px; height: 34px; border-radius: 50%; color: #fff; display: grid; place-items: center; font-weight: 700; }
    .bubble { background: var(--bubble); border: 1px solid var(--line); border-radius: 12px; padding: 8px 12px; }
    .mine .bubble { background: var(--mine); border-color: var(--mine-line); }
    .who { font-size: 13px; font-weight: 600; color: var(--who); margin-bottom: 2px; }
    .badge { font-size: 11px; font-weight: 600; color: var(--muted); background: var(--chip); border-radius: 4px; padding: 0 5px; }
    .pic { width: 230px; height: 124px; border-radius: 8px; margin: 4px 0; display: grid; place-items: center; background: linear-gradient(160deg, #e7c9a4 0%, #b98a56 100%); }
    .voice { display: flex; align-items: center; gap: 8px; }
    .play { width: 26px; height: 26px; border-radius: 50%; background: #3a6ea5; display: grid; place-items: center; }
    .wave { width: 120px; height: 14px; background: repeating-linear-gradient(90deg, #7fa9d4 0 3px, transparent 3px 6px); border-radius: 2px; }
  </style></head><body>
    <h1>${esc(t.title)}</h1>
    <div class="wrap">
      <div class="chat"><div class="head">${esc(t.group)}</div><div class="body">
        ${mine(t.g1)}
        ${msg(t.content, "#8a5cc2", t.g2)}
        ${msg(t.images, "#b06a22", t.g3, { extra: `<div class="pic">${MUG}</div>` })}
        ${msg(t.support, "#2a7f62", t.g4)}
      </div></div>
      <div class="chat"><div class="head">${esc(t.dm)}</div><div class="body">
        ${mine("", `<div class="voice"><span class="play"><svg width="10" height="12"><path d="M0 0l10 6-10 6z" fill="#fff"/></svg></span><span class="wave"></span><span>${esc(t.d1)}</span></div>`)}
        ${msg(t.planner, "#2e6d8a", t.d2)}
        ${mine(t.yes)}
        ${msg(t.planner, "#2e6d8a", t.d3)}
      </div></div>
    </div>
  </body></html>`;
}

/** Картинка предпросмотра ссылки 1280×640 (соцсети, мессенджеры): panel — снимок панели, PNG в base64. */
export function socialPreview(panel) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
    ${FONTS}
    body { margin: 0; width: 1280px; height: 640px; overflow: hidden; position: relative; background: #faf9f6; color: #16171a; font-family: "Onest", sans-serif; }
    .mark { position: absolute; left: 72px; top: 56px; font: 700 34px/1 "JetBrains Mono", monospace; letter-spacing: .16em; }
    .mark i { color: #b5380c; font-style: normal; }
    h1 { position: absolute; left: 72px; top: 118px; margin: 0; font-size: 68px; line-height: 1.06; letter-spacing: -.02em; }
    p { position: absolute; left: 72px; top: 212px; margin: 0; font-size: 29px; color: #565960; }
    img { position: absolute; left: 72px; top: 296px; width: 1136px; border: 1px solid #dcd9d1; border-radius: 16px; box-shadow: 0 30px 60px -24px rgba(22,23,26,.35); }
  </style></head><body>
    <div class="mark">LIVER<i>_</i></div>
    <h1>Your AI team in Telegram</h1>
    <p>Claude Code and Codex agents on your own computer. Free and open source.</p>
    <img alt="" src="data:image/png;base64,${panel}">
  </body></html>`;
}
