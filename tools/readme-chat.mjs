// Иллюстрация для README: как агенты работают вместе в чатах Telegram. Это рисунок на
// выдуманных людях и ботах, без логотипов и оформления Telegram; подпись под ним говорит,
// что это иллюстрация. Снимает его tools/readme-screenshots.mjs.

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
    d2: "Found tickets for the 14th: the morning flight is the cheapest. Book it and remind you to check in a day before?",
    d3: "Timer set: the 13th at 9:00 — online check-in."
  },
  ru: {
    title: "Как это выглядит в Telegram (иллюстрация)",
    group: "Команда магазина · группа", dm: "Планировщик · личный чат", you: "Вы", bot: "бот",
    support: "Поддержка", content: "Контент", images: "Картинки", planner: "Планировщик",
    g1: "Контент, напиши описание новой кружки и попроси Картинки нарисовать её.",
    g2: "Готово: «Белая керамическая кружка, 350 мл, можно мыть в посудомоечной машине». Картинки, нарисуйте её на деревянном столе.",
    g3: "Вот картинка.",
    g4: "Теперь буду отвечать покупателям про неё.",
    d1: "Голосовое · 0:08",
    d2: "Нашёл билеты на 14-е: утренний рейс дешевле всего. Забронировать и напомнить про регистрацию за сутки?",
    d3: "Таймер заведён: 13-го в 9:00 — регистрация на рейс."
  },
};

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** HTML страницы-иллюстрации на языке lang. */
export function chatIllustration(lang) {
  const t = TEXT[lang];
  const msg = (who, color, text, { bot = false, extra = "" } = {}) => `
    <div class="msg">
      <div class="ava" style="background:${color}">${esc(who[0])}</div>
      <div class="bubble"><div class="who">${esc(who)}${bot ? ` <span class="badge">${esc(t.bot)}</span>` : ""}</div>${extra}${text ? `<div>${esc(text)}</div>` : ""}</div>
    </div>`;
  const mine = (text, extra = "") => `<div class="msg mine"><div class="bubble">${extra}${text ? `<div>${esc(text)}</div>` : ""}</div></div>`;
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><style>
    body { margin: 0; font: 15px/1.45 "Segoe UI", system-ui, sans-serif; background: #eceef1; color: #1d2329; }
    h1 { margin: 0; padding: 18px 24px 4px; font-size: 16px; font-weight: 600; color: #5b6570; }
    .wrap { display: grid; grid-template-columns: 1.15fr 1fr; gap: 18px; padding: 12px 24px 24px; }
    .chat { background: #f7f8fa; border: 1px solid #d9dde2; border-radius: 14px; overflow: hidden; }
    .head { padding: 12px 16px; font-weight: 600; background: #fff; border-bottom: 1px solid #e3e6ea; }
    .body { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
    .msg { display: flex; gap: 10px; align-items: flex-end; max-width: 88%; }
    .msg.mine { align-self: flex-end; }
    .ava { flex: none; width: 34px; height: 34px; border-radius: 50%; color: #fff; display: grid; place-items: center; font-weight: 700; }
    .bubble { background: #fff; border: 1px solid #e3e6ea; border-radius: 12px; padding: 8px 12px; }
    .mine .bubble { background: #e6f1fb; border-color: #cfe2f4; }
    .who { font-size: 13px; font-weight: 600; color: #3a6ea5; margin-bottom: 2px; }
    .badge { font-size: 11px; font-weight: 600; color: #6b7682; background: #eef0f3; border-radius: 4px; padding: 0 5px; }
    .pic { width: 230px; height: 130px; border-radius: 8px; margin: 4px 0; display: grid; place-items: center; font-size: 54px;
      background: linear-gradient(160deg, #f2e6d8 0%, #d9b98f 100%); }
    .voice { display: flex; align-items: center; gap: 8px; }
    .play { width: 26px; height: 26px; border-radius: 50%; background: #3a6ea5; color: #fff; display: grid; place-items: center; font-size: 11px; }
    .wave { width: 120px; height: 14px; background: repeating-linear-gradient(90deg, #8fb3d9 0 3px, transparent 3px 6px); border-radius: 2px; }
  </style></head><body>
    <h1>${esc(t.title)}</h1>
    <div class="wrap">
      <div class="chat"><div class="head">${esc(t.group)}</div><div class="body">
        ${mine(t.g1)}
        ${msg(t.content, "#8a5cc2", t.g2, { bot: true })}
        ${msg(t.images, "#c27a2e", t.g3, { bot: true, extra: '<div class="pic">☕</div>' })}
        ${msg(t.support, "#2e8a6b", t.g4, { bot: true })}
      </div></div>
      <div class="chat"><div class="head">${esc(t.dm)}</div><div class="body">
        ${mine("", `<div class="voice"><span class="play">▶</span><span class="wave"></span><span>${esc(t.d1)}</span></div>`)}
        ${msg(t.planner, "#2e6d8a", t.d2, { bot: true })}
        ${msg(t.planner, "#2e6d8a", t.d3, { bot: true })}
      </div></div>
    </div>
  </body></html>`;
}
