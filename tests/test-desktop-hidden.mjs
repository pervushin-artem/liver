// Скрытое окно Liver не работает впустую (docs/АРХИТЕКТУРА.md, «Скрытое окно»): настоящее окно
// Electron с настройками программы (tests/fixtures/desktop-hidden.cjs) и панель на временных
// данных. Окно показано — опросы идут; убрано в трей или свёрнуто — ни одного запроса и ни одного
// заведённого опроса; вернулось — сразу запросы. Окно показывается, поэтому тест идёт только на
// одноразовой машине CI: на компьютере разработчика он пропускается.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { launchAuthorization } from "../web-panel/auth.mjs";
import { startServer } from "../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";
import { ELECTRON, ROOT, fakeAccounts, prepare, skip, writeService } from "./helpers/web-ux.mjs";

const HARNESS = join(ROOT, "tests", "fixtures", "desktop-hidden.cjs");
// Показать окно можно только на одноразовой машине GitHub: у разработчика оно вышло бы на экран.
const SHOW = process.env.GITHUB_ACTIONS === "true";

test("скрытое окно: ни запросов к серверу, ни опросов; показали — сразу запросы", { skip: skip || (!SHOW && "окно показывается — только на машине CI"), timeout: 180_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ac-hidden-"));
  const env = cleanEnv(home);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "en", consoles: "liver" }));
  await prepare(env);
  writeService(env);
  const service = setInterval(() => writeService(env), 5000);
  const secret = "hidden-e2e-secret-0123456789abcdef";
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, accounts: fakeAccounts() });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
    const { url } = await response.json();
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    writeFileSync(jobFile, JSON.stringify({ url }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { windowsHide: true, timeout: 150_000 });
    const { steps, errors } = JSON.parse(readFileSync(reportFile, "utf8"));
    console.log(JSON.stringify(steps));
    assert.deepEqual(errors, []);
    const step = (name) => steps.find((s) => s.name === name);
    const quiet = (name) => assert.deepEqual({ ...step(name), name }, { name, state: "hidden", armed: 0, requests: 0 }, `${name}: страница скрыта, опросов нет, запросов нет`);
    // Ни разу не показанное окно Chromium считает видимым: поэтому программа в трее страницу не грузит.
    assert.equal(step("never-shown").state, "visible", "если это изменится — pageDeferred в desktop/main.mjs можно упростить");
    assert.equal(step("shown").state, "visible");
    assert.ok(step("shown").armed > 0 && step("shown").requests > 0, "видимое окно опрашивает как прежде (негатив-контроль счёта)");
    quiet("hidden");
    assert.equal(step("back-first-2s").state, "visible");
    assert.ok(step("back-first-2s").requests > 0, "вернулось — сразу запросы (срок опросов прошёл, пока окно было скрыто)");
    quiet("minimized");
  } finally {
    clearInterval(service);
    server.server.closeAllConnections?.();
    await new Promise((resolve) => server.server.close(resolve));
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});
