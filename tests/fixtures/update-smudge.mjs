// Фильтр git (smudge): посреди настоящего перехода git убивает процесс обновления — и, если просили, сам
// git. argv: <файл-метка>; метка { pid, git } — один раз, без неё содержимое проходит как есть.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { gitProcessesWith } from "../../console-core/platform/processes.mjs";

const text = readFileSync(0);
const mark = process.argv[2];
if (existsSync(mark)) {
  const { pid, git } = JSON.parse(readFileSync(mark, "utf8"));
  rmSync(mark);
  process.kill(pid, "SIGKILL");
  if (git) for (const other of gitProcessesWith([git])) { try { process.kill(other, "SIGKILL"); } catch { /* уже вышел */ } }
  else await new Promise((done) => setTimeout(done, 4000)); // git без хозяина пишет дальше
}
process.stdout.write(text);
