// Переписка агентов проекта для Codex (console-core/agent-mail.mjs). Агент Claude пишет
// коллеге командой таймеров панели, а песочница Codex в каталог консоли не пускает.
// Поэтому у Codex это инструмент моста: вызов исполняет сам мост вне песочницы, от
// имени своего агента (AGENT_CONSOLE_AGENT_ID ставит лаунчер), с теми же границами:
// только коллеги своего проекта, лимит в час, журнал.
import { listColleagues, mailResultText } from "../console-core/agent-mail.mjs";
import { sendAgentMessageShown } from "../console-core/agent-mail-copy.mjs";
import { translator } from "../console-core/i18n.mjs";

export const AGENT_MESSAGE_TOOL = Object.freeze({
  type: "function",
  name: "AgentMessage",
  description:
    "Переписка с другими агентами своего проекта панели. action \"list\" — кто есть в проекте (id, имя, роль); action \"send\" — написать агенту: to — его id, text — сообщение. Получатель увидит, от кого оно, и сможет ответить. Не пиши «спасибо» и «ок».",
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
export async function executeAgentMessage(args, { env = process.env, agentId = env.AGENT_CONSOLE_AGENT_ID, now = new Date(), send = sendAgentMessageShown, list = listColleagues } = {}) {
  const t = translator("ru");
  const caller = { kind: "agent", agentId: String(agentId ?? "").trim() };
  try {
    if (!caller.agentId) throw new Error(t("mail.error.not_agent"));
    const action = args?.action;
    if (action === "list") {
      const found = list({ env, caller });
      if (!found.agents.length) return { success: true, text: t("mail.list.none") };
      const lines = found.agents.map((a) => `${a.id} — «${a.name}»${a.role ? `, ${a.role}` : ""}${a.enabled ? "" : ` (${t("mail.list.off")})`}`);
      return { success: true, text: [t("mail.list.head", { project: found.projectName }), ...lines].join("\n") };
    }
    if (action === "send") {
      const result = await send({ to: args.to, text: args.text }, { env, caller, now });
      return { success: true, text: mailResultText(result, t) };
    }
    throw new Error("action: list или send");
  } catch (error) {
    return { success: false, text: error instanceof Error ? error.message : String(error) };
  }
}
