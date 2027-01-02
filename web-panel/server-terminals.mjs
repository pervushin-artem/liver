// Консоли агентов в веб-панели: список с проектом агента, ввод (под кодом 2FA), размер окна,
// режим «консоли в Liver». Поток консоли (GET …/stream) — в server-handle.mjs, до таблицы маршрутов.

import { readConsolesMode, writeConsolesMode } from "../console-core/i18n.mjs";
import { isEngine, perChatAgent } from "../console-core/engines.mjs";
import { isEnrolled } from "../console-core/guard.mjs";
import { consoleHostSupported } from "../console-core/platform/consoles.mjs";
import { createTerminals } from "./terminals.mjs";
import { createTmuxTerminals } from "./terminals-tmux.mjs";
import { HttpError } from "./server-errors.mjs";

// Консоли агентов: на Windows — держатели (console-host), на Linux и macOS — tmux.
export const defaultTerminals = (env) => (consoleHostSupported() ? createTerminals({ env }) : createTmuxTerminals({ env }));

/** terminals — подмена createPanel; requireInstructing — указание агенту под кодом (server-guard.mjs). */
export function createTerminalRoutes({ env, clock, tr, loadOrEmpty }, { terminals, requireInstructing }) {
  // Консоли — с проектом агента и пометкой «сессия на чат»: ящик «Работа агента»
  // (terminals.js) ищет консоль выбранного агента по agentId.
  const withProjects = (list) => {
    const config = loadOrEmpty();
    const order = new Map(config.projects.map((p, i) => [p.id, i]));
    return list.map((item) => {
      const agent = config.agents.find((a) => a.id === item.agentId);
      const project = agent && config.projects.find((p) => p.id === agent.project);
      // Агент Claude в режиме «сессия на чат»: в его консоли только строка роутера — печатать
      // туда нечего; ящик показывает её лишь по ссылке «Служебная консоль роутера».
      const perChat = Boolean(agent) && isEngine(agent.engine) && perChatAgent(agent);
      const view = perChat ? { ...item, perChat: true } : item;
      return project ? { ...view, project: project.id, projectName: project.name || project.id, projectOrder: order.get(project.id) } : view;
    });
  };

  const terminalError = (error) => {
    if (error?.code === "ENOTERM") return new HttpError(404, tr("server.terminal_gone"));
    if (error?.code === "ETOOLONG") return new HttpError(413, tr("server.terminal_input_long"));
    return error;
  };

  const routes = [
    ["PUT", /^\/api\/consoles-mode$/, (body) => ({ mode: writeConsolesMode(env, String(body?.mode ?? "")) })],
    ["POST", /^\/api\/terminals\/([a-z0-9-]+)\/input$/, async (body, [id], session) => {
      requireInstructing(session, "server.typing_code_needed");
      try { await terminals.input(id, body?.data); } catch (error) { throw terminalError(error); }
      return { ok: true };
    }],
    // Размер — без кода: окно, которое только смотрит, должно уместить экран. Он ничего не
    // печатает и не запускает: два целых числа в пределах, остальное — отказ до держателя.
    ["POST", /^\/api\/terminals\/([a-z0-9-]+)\/resize$/, async (body, [id]) => {
      const cols = body?.cols, rows = body?.rows;
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 20 || cols > 500 || rows < 5 || rows > 200) {
        throw new HttpError(400, tr("server.terminal_bad_size"));
      }
      try { await terminals.resize(id, cols, rows); } catch (error) { throw terminalError(error); }
      return { ok: true };
    }],
  ];

  // Часть «terminals» живого состояния (server-live.mjs): список — общий, печать — у каждой сессии своя.
  const live = {
    everyMs: 4000,
    read: async () => ({
      // На Linux и macOS консоли и так в tmux, без окон, — режим там всегда «в Liver».
      mode: consoleHostSupported() ? readConsolesMode(env) : "liver", platform: process.platform, supported: terminals.supported, terminals: withProjects(await terminals.list()),
    }),
    own: (session) => ({ typing: !isEnrolled(env) || (session.typingUntil ?? 0) > clock() || (session.elevatedUntil ?? 0) > clock() }),
  };
  return { live, routes };
}
