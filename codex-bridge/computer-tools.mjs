// Управление компьютером для агента Codex: те же инструменты и то же правило, что у агента
// Claude в общем режиме (claude-router/computer-mcp.mjs). Разговор у Codex один на всех, кто
// может ему писать, поэтому инструменты получает только агент, которому по одобренному списку
// пишет один владелец (console-core/computer-access.mjs). Исполняет их мост, вне песочницы.
//
// Владелец забрал управление — компьютер закрыт до его нового сообщения. Помнит это мост, в
// своём state.json: песочница агента туда не пишет, а перезапуск остановку не снимает.
import { computerAccess } from "../console-core/computer-access.mjs";
import { COMPUTER_TOOL_DEFS, COMPUTER_TOOLS, LEASE_TOOLS, STOPPED_TEXT, computerInstructions, createComputer } from "../claude-router/computer.mjs";
import { computerLease } from "../console-core/computer-lease.mjs";

/**
 * approved — сверенный список доступа, как его отдаёт takeApprovedAccess (строка JSON), ownerId — владелец из 2FA.
 * stopped() / setStopped(value) — остановка в состоянии моста. lease — аренда компьютера, общая с
 * агентами Claude (console-core/computer-lease.mjs); по умолчанию — по окружению моста.
 */
export function createComputerTools({ approved, ownerId, accessStatic, stopped, setStopped, create = createComputer, lease = undefined }) {
  const access = computerAccess({ snapshot: approved ?? "", ownerId, staticMode: accessStatic });
  if (!access.enabled) return { enabled: false, reason: access.reason, tools: [], instructions: "", has: () => false, close() {} };
  let computer = null;
  // Новое сообщение владельца снимает остановку и у драйвера: он помнит её сам.
  let fresh = true;
  // Когда владелец последний раз написал: после Ctrl+Esc у другого агента пропускает этого.
  let ownerAt = null;
  return {
    enabled: true,
    reason: access.reason,
    tools: COMPUTER_TOOL_DEFS,
    instructions: computerInstructions(),
    has: (name) => COMPUTER_TOOLS.includes(name),
    async ownerMessage() {
      fresh = true;
      ownerAt = Date.now();
      if (stopped()) await setStopped(false);
    },
    async call(name, args) {
      // Кто за компьютером и очередь — экрана не трогают: и после остановки владельцем.
      const acts = name !== "computer_done" && !LEASE_TOOLS.includes(name);
      if (acts && stopped()) return { success: false, text: `${name}: ${STOPPED_TEXT}` };
      // onStopped — владелец забрал управление во время резерва (computer_reserve), без вызова.
      computer ??= create({ lease: lease === undefined ? computerLease() : lease, ownerAt: () => ownerAt, onStopped: () => setStopped(true) });
      try {
        if (acts && fresh) { fresh = false; await computer.resume({ after: ownerAt }); }
        const result = await computer.call(name, args ?? {});
        return { success: true, text: result.text, ...(result.image ? { image: { data: result.image.toString("base64"), mimeType: "image/png" } } : {}) };
      } catch (error) {
        if (error.stopped) await setStopped(true);
        return { success: false, text: `${name}: ${error.message}` };
      }
    },
    close() { computer?.close(); computer = null; },
  };
}
