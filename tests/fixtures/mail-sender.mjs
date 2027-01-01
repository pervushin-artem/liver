// Один из двух одновременных отправителей письма (tests/test-agent-mail.mjs): node mail-sender.mjs
// <папка меток> <имя> <имя второго>. Доставка ждёт, пока второй дойдёт до проверки предела, и даёт
// ему время войти следом: без замка отправителя внутри оказались бы оба.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { sendAgentMessage } from "../../console-core/agent-mail.mjs";

const [marks, name, other] = process.argv.slice(2);
const mark = (stage) => writeFileSync(join(marks, `${name}.${stage}`), "");
function waitFor(stage, ms) {
  const until = Date.now() + ms;
  while (!existsSync(join(marks, `${other}.${stage}`)) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
const claude = {
  status: () => { mark("ready"); return { state: "offline" }; },
  deliver: () => { mark("inside"); waitFor("ready", 30_000); waitFor("inside", 500); },
};
let result;
try { result = sendAgentMessage({ to: "cook", text: name }, { caller: { kind: "agent", agentId: "buyer" }, adapterSet: { claude }, origin: null }).status; } catch (error) { result = error.key ?? error.message; }
process.stdout.write(result);
