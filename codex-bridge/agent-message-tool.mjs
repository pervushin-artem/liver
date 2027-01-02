// Переписка агентов панели для Codex (console-core/agent-mail.mjs). Агент Claude пишет
// коллеге командой таймеров панели, а песочница Codex в каталог консоли не пускает.
// Поэтому у Codex это инструмент моста: вызов исполняет сам мост вне песочницы, от
// имени своего агента (AGENT_CONSOLE_AGENT_ID ставит лаунчер), с теми же границами:
// любой другой агент панели, лимит в час, журнал. Адрес LIVER_ADDRESS — не агент, а сама панель: text —
// действие, и владелец получает вопрос с кнопкой (console-core/liver-ask.mjs).
import { colleagueLine, listColleagues, mailResultText } from "../console-core/agent-mail.mjs";
import { sendAgentMessageShown } from "../console-core/agent-mail-copy.mjs";
import { translator } from "../console-core/i18n.mjs";
import { lazyImport } from "../console-core/lazy-import.mjs";
import { formatError } from "./bridge-util.mjs";

/** Адрес самой панели: двоеточия в id агента не бывает — с агентом не спутать. */
const LIVER_ADDRESS = "liver:";
const askPanel = async (...args) => (await lazyImport(() => import("../console-core/liver-ask.mjs"))).askLiver(...args);

export const AGENT_MESSAGE_TOOL = Object.freeze({
  type: "function",
  name: "AgentMessage",
  description:
    "Переписка с другими агентами панели — своего проекта и любых других. action \"list\" — кто есть (id, имя; у коллег по проекту — роль, у остальных — проект); action \"send\" — написать агенту: to — его id, text — сообщение. Получатель увидит, от кого оно, и сможет ответить. Не пиши «спасибо» и «ок».",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "send"], description: "list — список коллег; send — отправить сообщение." },
      to: { type: "string", minLength: 1, maxLength: 64, description: "Для send: id агента-получателя из list." },
      text: { type: "string", minLength: 1, maxLength: 4000, description: "Для send: текст сообщения." },
    },
    required: ["action"],
    additionalProperties: false,
  },
});

/** Исполнить вызов AgentMessage. → { success, text } — текст уходит модели. */
export async function executeAgentMessage(args, { env = process.env, agentId = env.AGENT_CONSOLE_AGENT_ID, now = new Date(), send = sendAgentMessageShown, list = listColleagues, ask = askPanel } = {}) {
  const t = translator("ru");
  const caller = { kind: "agent", agentId: String(agentId ?? "").trim() };
  try {
    if (!caller.agentId) throw new Error(t("mail.error.not_agent"));
    const action = args?.action;
    if (action === "list") {
      const found = list({ env, caller });
      if (!found.agents.length) return { success: true, text: t("mail.list.none") };
      const lines = found.agents.map((a) => colleagueLine(a, t, " "));
      return { success: true, text: [t("mail.list.head"), ...lines].join("\n") };
    }
    if (action === "send" && String(args.to ?? "").trim() === LIVER_ADDRESS) return { success: true, text: await ask(args.text, { env, caller }) };
    if (action === "send") {
      const result = await send({ to: args.to, text: args.text }, { env, caller, now });
      return { success: true, text: mailResultText(result, t) };
    }
    throw new Error("action: list или send");
  } catch (error) {
    return { success: false, text: formatError(error) };
  }
}
