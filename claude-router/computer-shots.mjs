// Управление компьютером: снимки экрана и окон и перевод точки снимка в настоящие пиксели
// (computer.mjs — сессия управления).
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FULL_MAX, ZOOM_MAX } from "./computer-defs.mjs";
import { fit, num } from "./computer-input.mjs";

const inside = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const primaryIndex = (screens) => screens.findIndex((s) => s.primary);

/** Общий прямоугольник всех мониторов. */
export function desktopBounds(screens) {
  const x = Math.min(...screens.map((s) => s.x)), y = Math.min(...screens.map((s) => s.y));
  return { x, y, w: Math.max(...screens.map((s) => s.x + s.w)) - x, h: Math.max(...screens.map((s) => s.y + s.h)) - y };
}

/** Видимая часть окна: оно может заходить за край рабочего стола. */
export function visiblePart(win, desktop) {
  const x = Math.max(desktop.x, win.x), y = Math.max(desktop.y, win.y);
  return { x, y, w: Math.min(desktop.x + desktop.w, win.x + win.w) - x, h: Math.min(desktop.y + desktop.h, win.y + win.h) - y };
}

/** Точка снимка { bounds, k } → настоящие пиксели рабочего стола. */
export function pointOnDesktop({ bounds, k }, x, y) {
  const px = num(x, "x");
  const py = num(y, "y");
  const w = Math.round(bounds.w * k);
  const h = Math.round(bounds.h * k);
  if (px < 0 || py < 0 || px > w || py > h) throw new Error(`точка (${px}, ${py}) вне снимка ${w}×${h}`);
  return { x: bounds.x + Math.min(bounds.w - 1, Math.round(px / k)), y: bounds.y + Math.min(bounds.h - 1, Math.round(py / k)) };
}

/** session — общее сессии управления (computer.mjs): driver, focus. dir — папка снимков для проверок. */
export function createShots({ driver, focus }, { dir = null } = {}) {
  let last = null; // последний полный снимок: { index монитора, bounds, k }
  let windows = []; // последний список окон: номер → { id, title, app }
  let seq = 0;

  // Папка снимков — своя, с неугадываемым именем (mkdtemp, 0700 на Linux и macOS): в общей
  // /tmp папку с предсказуемым именем мог заранее создать другой пользователь и читать
  // снимки экрана или подложить ссылку вместо файла (аудит 03.12.2026).
  let shots = dir;
  const shotsDir = () => {
    if (!shots) shots = mkdtempSync(join(tmpdir(), "liver-screen-"));
    else mkdirSync(shots, { recursive: true });
    return shots;
  };

  // Курсор мыши на снимке — по умолчанию (владелец, 16.12.2026: «мышку должно быть видно»);
  // cursor: false — без него. Рисует драйвер: Windows — значок курсора системы, macOS —
  // screencapture -C, Linux — стрелка в точке курсора (import сам курсор не снимает).
  async function shoot(rect, max, cursor) {
    const path = join(shotsDir(), `shot-${++seq}.png`);
    const [ow, oh] = fit(rect.w, rect.h, max);
    try {
      const r = await driver.call({ op: "screenshot", path, x: rect.x, y: rect.y, w: rect.w, h: rect.h, ow, oh, maxW: max.w, maxH: max.h, cursor });
      return { image: readFileSync(path), ow: r.ow ?? ow, oh: r.oh ?? oh, cx: r.cx, cy: r.cy };
    } finally { rmSync(path, { force: true }); }
  }

  /** Полный снимок: дальше координаты агента — по нему. */
  async function shootFull(index, bounds, cursor) {
    const shot = await shoot(bounds, FULL_MAX, cursor);
    last = { index, bounds, k: shot.ow / bounds.w };
    return shot;
  }
  // Снимок окна или всего стола монитора не меняет: следующий снимок без screen — прежнего.
  const sameIndex = (screens) => last?.index ?? Math.max(0, primaryIndex(screens));
  const openWindows = async () => (await driver.call({ op: "windows" })).windows ?? [];

  async function windowShot(screens, number, cursor) {
    const n = num(number, "window");
    const want = windows[n - 1];
    if (!want) throw new Error(windows.length ? `окна ${n} нет в последнем списке: их ${windows.length}` : "сначала computer_windows: номер окна — из списка");
    // Окно могли сдвинуть после списка: границы — свежие, по тому же окну.
    const fresh = (await openWindows()).find((w) => String(w.id) === want.id);
    if (!fresh) throw new Error(`окно «${want.title}» закрылось или спрятано — computer_windows снова`);
    const bounds = visiblePart(fresh, desktopBounds(screens));
    if (bounds.w < 4 || bounds.h < 4) throw new Error(`окно «${want.title}» за пределами экрана`);
    const shot = await shootFull(sameIndex(screens), bounds, cursor);
    focus.remember(want.id);
    return { image: shot.image, text: `Окно ${n}: ${want.app ? `${want.app} — ` : ""}«${want.title}», снимок ${shot.ow}×${shot.oh}; координаты computer_* — по этому снимку. Перекрыто другими окнами — на снимке то, что сверху.` };
  }

  async function regionShot(region, cursor) {
    if (!last) throw new Error("сначала полный снимок: фрагмент берётся из него");
    const r = { x: num(region.x, "region.x"), y: num(region.y, "region.y"), w: num(region.width, "region.width"), h: num(region.height, "region.height") };
    if (r.w < 4 || r.h < 4) throw new Error("фрагмент слишком маленький");
    const { bounds, k } = last;
    const shot = await shoot({ x: bounds.x + Math.round(r.x / k), y: bounds.y + Math.round(r.y / k), w: Math.round(r.w / k), h: Math.round(r.h / k) }, ZOOM_MAX, cursor);
    const zoom = shot.ow / r.w;
    return { image: shot.image, text: `Увеличенный фрагмент (${r.x}, ${r.y}) – (${r.x + r.w}, ${r.y + r.h}) последнего снимка, крупнее в ${zoom.toFixed(1)} раза. Координаты для кликов — по полному снимку, не по этому фрагменту.` };
  }

  // Все мониторы одной картинкой. Кликать можно и по ней (координаты пересчитываются так
  // же), но мельче — для работы лучше один монитор.
  async function desktopShot(screens, cursor) {
    const bounds = desktopBounds(screens);
    const shot = await shootFull(sameIndex(screens), bounds, cursor);
    const at = (x, y) => `(${Math.round((x - bounds.x) * last.k)}, ${Math.round((y - bounds.y) * last.k)})`;
    const where = screens.map((s, i) => `${i + 1}${s.primary ? " (основной)" : ""}: ${at(s.x, s.y)} – ${at(s.x + s.w, s.y + s.h)}`);
    return { image: shot.image, text: `Все мониторы (${screens.length}) одной картинкой ${shot.ow}×${shot.oh}; где какой: ${where.join("; ")}. Координаты computer_* — по этой картинке. Для точной работы — снимок одного монитора (screen: номер), мелкое — region.` };
  }

  async function monitorShot({ screens, cx, cy }, screen, cursor) {
    const index = Math.max(0, screen === undefined || screen === null ? last?.index ?? primaryIndex(screens) : num(screen, "screen") - 1);
    const bounds = screens[index];
    if (!bounds) throw new Error(`монитора ${index + 1} нет: их ${screens.length}`);
    const shot = await shootFull(index, bounds, cursor);
    const mouse = { x: shot.cx ?? cx, y: shot.cy ?? cy };
    const others = screens.map((s, i) => (i === index ? null : `${i + 1} (${s.w}×${s.h}${s.primary ? ", основной" : ""})`)).filter(Boolean);
    return {
      image: shot.image,
      text: [
        `Монитор ${index + 1} из ${screens.length}${bounds.primary ? " (основной)" : ""}: снимок ${shot.ow}×${shot.oh}, координаты для computer_* — в его пикселях.`,
        inside(bounds, mouse.x, mouse.y) ? `Курсор: (${Math.round((mouse.x - bounds.x) * last.k)}, ${Math.round((mouse.y - bounds.y) * last.k)}).` : "Курсор на другом мониторе.",
        others.length ? `Другие мониторы: ${others.join(", ")} — computer_screenshot со screen.` : "",
      ].filter(Boolean).join(" "),
    };
  }

  return {
    async screenshot({ screen, region, window: win, cursor: withCursor } = {}) {
      const cursor = withCursor !== false;
      const info = await driver.call({ op: "screens" });
      const screens = info.screens ?? [];
      if (!screens.length) throw new Error("не вижу ни одного монитора");
      if (region) return regionShot(region, cursor);
      if (win !== undefined && win !== null) return windowShot(screens, win, cursor);
      if (String(screen ?? "").trim().toLowerCase() === "all") return desktopShot(screens, cursor);
      return monitorShot({ screens, cx: info.cx, cy: info.cy }, screen, cursor);
    },
    async listWindows() {
      const screens = (await driver.call({ op: "screens" })).screens ?? [];
      const found = await openWindows();
      windows = found.map((w) => ({ id: String(w.id), title: String(w.title ?? ""), app: String(w.app ?? "") }));
      if (!found.length) return { text: "Открытых окон с заголовком не нашёл." };
      const lines = found.map((w, i) => {
        const monitor = screens.findIndex((s) => inside(s, w.x + w.w / 2, w.y + w.h / 2)) + 1;
        return `${i + 1}. ${w.app ? `${w.app} — ` : ""}«${String(w.title).slice(0, 120)}»${monitor ? `, монитор ${monitor}` : ""} (${w.w}×${w.h})`;
      });
      return { text: `Окна (сверху — ближние к тебе, где система это сообщает):\n${lines.join("\n")}\nПосмотреть одно — computer_screenshot с window: номер.` };
    },
    /** Точка последнего снимка → настоящие пиксели. */
    toScreen(x, y) {
      if (!last) throw new Error("сначала computer_screenshot: координаты считаются по снимку");
      return pointOnDesktop(last, x, y);
    },
    close() { if (shots) rmSync(shots, { recursive: true, force: true }); },
  };
}
