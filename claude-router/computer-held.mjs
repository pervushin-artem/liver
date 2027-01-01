// Управление компьютером: команды драйверу и что сейчас зажато (computer.mjs — сессия управления).
import { IDLE_RELEASE_MS } from "./computer-defs.mjs";
import { heldFrom, heldText, normKey } from "./computer-input.mjs";

const RELEASE_HINT = " — отпустить: computer_release.";

/**
 * Что зажато (computer_hold, computer_sequence) — для запрета Ctrl+Esc и ответов агенту.
 * Отпускает драйвер (done, 30 с без действий, владелец забрал управление, конец процесса);
 * здесь только копия: по ответам драйвера, а без них — по своим командам.
 */
export function createHeld({ driver, now }) {
  let keys = new Set();
  let buttons = new Set();
  let lastCall = 0;
  const clear = () => { keys = new Set(); buttons = new Set(); };
  const current = () => { if (now() - lastCall > IDLE_RELEASE_MS) clear(); return { keys: [...keys], buttons: [...buttons] }; };
  const any = () => { const held = current(); return held.keys.length + held.buttons.length > 0; };

  function note(op) {
    if (op.op === "release" || (op.op === "up" && op.all)) clear();
    else if (op.op === "down") { for (const k of op.keys ?? []) keys.add(normKey(k)); if (op.button) buttons.add(op.button); }
    else if (op.op === "up") { for (const k of op.keys ?? []) keys.delete(normKey(k)); if (op.button) buttons.delete(op.button); }
  }

  return {
    current,
    any,
    /** Приписка к ответу агенту; hint: false — без подсказки, как отпустить. */
    text({ hint = true } = {}) {
      const held = current();
      return any() ? ` Зажато: ${heldText(held.keys, held.buttons)}${hint ? RELEASE_HINT : "."}` : "";
    },
    /** Команда драйверу. Снимки, окна и место курсора идут мимо — зажатое они не меняют. */
    async call(op) {
      current();
      try {
        const result = await driver.call(op);
        note(op);
        const held = heldFrom(result);
        if (held) { keys = new Set(held.keys.map(normKey)); buttons = new Set(held.buttons); }
        lastCall = now();
        return result;
      } catch (error) {
        // Владелец забрал управление — драйвер уже всё отпустил.
        if (error.stopped) clear();
        throw error;
      }
    },
  };
}
