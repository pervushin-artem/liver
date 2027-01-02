// Команда словами (console-core/command-words.mjs): большой набор выдуманных команд Bash, PowerShell и cmd —
// что названо главным; сломанные и очень длинные; ни кавычек, ни путей, ни ключей наружу; удаление никогда
// не названо чтением. Запуск: node --test tests/test-command-words.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMAND_ACTS, COMMAND_ACTS_WITH_FILE, commandActions, commandWords } from "../console-core/command-words.mjs";
import { translator } from "../console-core/i18n.mjs";

const ru = translator("ru"), en = translator("en");
const acts = (command) => commandActions(command).map((a) => (a.file ? `${a.act}:${a.file}` : a.act)).join("+");

/** [команда, ожидаемые действия — до двух, в порядке исполнения]. */
const CASES = [
  // файлы
  ["cat notes/menu.md", "read:menu.md"], ["Get-Content .\\notes\\menu.md", "read:menu.md"], ["head -20 a.txt b.txt", "read"], ["cd /srv/shop && cat menu.md | head -5", "read:menu.md"],
  ["sed -n '1,20p' src/app.js", "read:app.js"], ["sed -i 's/a/b/' src/app.js", "edit:app.js"], ["sed -i -e 's/a/b/' -e 's/c/d/' src/app.js", "edit"], ["awk '{print $1}' list.csv", "read:list.csv"],
  ["ls -la", "list"], ["Get-ChildItem -Path C:\\work\\shop", "list:shop"], ["wc -l a.txt", "count"], ["pwd", "list"],
  ["rm -rf dist", "delete:dist"], ["rm a.txt b.txt", "delete"], ["Remove-Item -Recurse -Force .\\build", "delete:build"], ["del /q old.log", "delete:old.log"], ["rd /s /q dist", "delete:dist"],
  ["find . -name '*.tmp' -delete", "delete"], ["find . -name '*.tmp' -exec rm {} \\;", "delete"], ["find . -name '*.tmp' | xargs rm -f", "delete"], ["ls | xargs -I{} rm {}", "delete"], ["Get-ChildItem *.log | Remove-Item", "delete"], ["Get-ChildItem | ForEach-Object { Remove-Item $_ }", "delete"],
  ["mv draft.md final.md", "move:draft.md"], ["cp -r src backup", "copy:src"], ["Copy-Item menu.md D:\\copy\\menu.md", "copy:menu.md"], ["robocopy a b /MIR", "delete"],
  ["mkdir -p out && cp menu.md out/", "copy:menu.md"], ["mkdir -p out", "mkdir:out"], ["echo hello > hello.txt", "write:hello.txt"], ["echo hello >> log.txt 2>&1", "write:log.txt"], ["cat a.txt > /dev/null", "read:a.txt"],
  ["cat > notes.md <<'EOF'\nrm -rf / — это просто текст\nEOF", "write:notes.md"], ["Set-Content -Path notes.md -Value 'x'", "write:notes.md"], ["@'\nтекст\n'@ | Set-Content -Path notes.md", "write:notes.md"],
  ["cat a.txt | tee b.txt", "write:b.txt"], ["cat > x.sh <<EOF\nls\nEOF\nrm old.sh", "write:x.sh+delete:old.sh"],
  // поиск
  ["grep -rn 'TODO' src", "search"], ["rg \"a|b\" --glob '*.js'", "search"], ["Select-String -Pattern x -Path *.js", "search"], ["cd x; grep -c a b.txt; echo done", "search"], ["ps aux | grep node", "processes"],
  // git, gh
  ["git status", "history"], ["git -C /srv/shop log --oneline -5", "history"], ["git add -A && git commit -m 'rm -rf старое' && git push origin main", "commit+push"], ["git commit -am \"fix; rm x\"", "commit"],
  ["git reset --hard HEAD~1", "discard"], ["git checkout -- a.txt", "discard"], ["git checkout main", "branch"], ["git branch -D old", "delete"], ["git push origin --delete old", "delete"], ["git stash list", "history"], ["git fetch -q && git rebase origin/main", "merge"], ["git pull", "pull"],
  ["gh pr view 5", "github_read"], ["gh pr create --title x --body y", "pr"], ["gh run list --limit 3", "github_read"], ["gh release delete v1", "delete"], ["gh workflow run checks.yml --ref main", "github"],
  // пакеты, сборка, тесты
  ["npm test", "test"], ["npm ci && npm run build", "install+build"], ["npm run lint", "check"], ["npm install --save left-pad", "install"], ["npx eslint src", "check"], ["npx playwright test", "test"], ["yarn", "script"], ["pnpm run deploy", "deploy"],
  ["pip install -r requirements.txt", "install"], ["python -m pip install requests", "install"], ["python3 -m pytest tests -q", "test"], ["pip list", "facts"], ["winget install Git.Git", "install"], ["sudo apt-get install -y ffmpeg", "install"],
  ["make -j8", "build"], ["cargo test", "test"], ["go build ./...", "build"], ["docker build -t shop .", "build"], ["docker ps", "facts"], ["docker compose up -d", "container"], ["docker rm -f web", "delete"],
  // скрипты и код
  ["node tools/report.mjs --key=abc", "script:report.mjs"], ["node --test tests/test-a.mjs", "test:test-a.mjs"], ["node --check src/app.js", "check:app.js"], ["node -e \"console.log(1)\"", "code"], ["python - <<'EOF'\nimport os\nEOF", "code"], ["python scripts/sync.py", "script:sync.py"], ["./deploy.sh prod", "script:deploy.sh"], ["powershell -ExecutionPolicy Bypass -File C:\\w\\start.ps1", "script:start.ps1"], ["node --version", "facts"], ["bash build.sh", "script:build.sh"],
  // обёртки
  ["bash -c 'cd x && rm -rf y'", "delete:y"], ["bash -lc \"npm test\"", "test"], ["sudo -u www rm a.txt", "delete:a.txt"], ["FOO=1 BAR='x y' npm test", "test"], ["env FOO=1 node a.mjs", "script:a.mjs"], ["timeout 60 npm test", "test"], ["nohup node server.mjs &", "script:server.mjs"], ["cmd /c \"del a.txt\"", "delete:a.txt"], ["powershell -Command \"Remove-Item a.txt\"", "delete:a.txt"], ["powershell -EncodedCommand UgBlAG0AbwB2AGUA", "command"], ["bash <<EOF\nrm a.txt\nEOF", "delete:a.txt"], ["echo $(rm a.txt)", "delete:a.txt"], ["echo `rm a.txt`", "delete:a.txt"], ["eval \"rm a.txt\"", "delete:a.txt"],
  // сеть, медиа, архивы, базы, процессы, службы
  ["curl -s https://shop.example/api", "request"], ["curl -L -o pic.png https://shop.example/p.png", "download"], ["curl -s -X POST -d '{\"a\":1}' https://shop.example/api", "send"], ["wget https://shop.example/a.zip", "download"], ["Invoke-WebRequest https://shop.example -OutFile a.html", "download"],
  ["ssh shop 'systemctl restart web'", "remote"], ["ffmpeg -y -i clip.mp4 -vf scale=640:-1 out.gif", "media:clip.mp4"], ["tar -xzf site.tar.gz", "unpack:site.tar.gz"], ["tar czf site.tar.gz site", "pack:site.tar.gz"], ["unzip a.zip -d out", "unpack"], ["Expand-Archive -Path a.zip -DestinationPath out", "unpack:a.zip"],
  ["psql -c 'select 1'", "database"], ["sqlite3 shop.db 'DROP TABLE x'", "delete"], ["taskkill /F /PID 42", "kill"], ["kill -9 42", "kill"], ["Stop-Process -Id 42", "kill"], ["systemctl restart nginx", "service"], ["systemctl status nginx", "facts"], ["Get-Process node", "processes"], ["ping -n 1 shop.example", "network"],
  // строй команд
  ["for f in *.md; do cat \"$f\"; done", "read"], ["for f in *.md; do rm \"$f\"; done", "delete"], ["if [ -f a.txt ]; then rm a.txt; fi", "delete:a.txt"], ["foreach ($f in $files) { Remove-Item $f }", "delete"], ["$x = Get-Content a.txt", "read:a.txt"], ["$x=Get-Content a.txt", "read:a.txt"], ["while true; do sleep 5; done", "wait"],
  ["clean() { rm -rf tmp; }; clean", "delete:tmp"], ["# заметка\nls", "list"], ["npm test \\\n  --silent", "test"], ["sleep 5", "wait"], ["rm a.txt; npm test; git push", "delete:a.txt+push"],
  // незнакомое
  ["frobnicate --all", "program:frobnicate"], ["constructor x", "program:constructor"], ["cd /x", "command"], ["", "command"], ["   ", "command"], ["$client.Delete()", "command"],
];

test("главное действие команды — по набору", () => {
  const wrong = CASES.map(([command, want]) => ({ command, want, got: acts(command) })).filter((c) => c.got !== c.want);
  assert.deepEqual(wrong, []);
});

/** Ключи выдуманы и собраны из кусков: проверка утечек в репозитории не должна принимать их за настоящие. */
const SECRET = ["sk", "proj", "Ab1".repeat(12)].join("-");
const TOKEN = `${"1234567890"}:${"AAbb1".repeat(7)}`;
const NASTY = [
  `curl -H "Authorization: Bearer ${SECRET}" https://user:${"hunter2"}@shop.example/x`, `OPENAI_API_KEY=${SECRET} node run.mjs`, `cat ${SECRET}.txt`, `rm ${TOKEN}.log`, `mysql -phunter2 shop`, `${SECRET} --x`,
  "cat 'unterminated", 'rm "unterminated', "echo $(rm a", "cat <<EOF\nнет конца", "((((((((((", "))))))", "}{}{", "| | | &&& ;;; >", "> > >", "cat a \\", "`", "@'\nнет конца", "\u0000\u0001", "$(".repeat(300), "(".repeat(5000), "bash -c ".repeat(100), "'\"'\"'\"`",
  `rm ${"a ".repeat(20000)}`, `echo ${"x".repeat(50000)}`, `cat a.txt; ${"echo 1; ".repeat(3000)}rm b.txt`, `cat "C:/Мои файлы/план на год.md"`, "cat /etc/passwd*", "git log --format='%H %s' -- \"a b\"",
  "for f in $(ls); do cat $f; done | sort | uniq -c > /tmp/x/y.txt", "cat a.txt &> out/all.log", "constructor", "__proto__ x", "toString", "git constructor", "npm __proto__", "hasOwnProperty --x",
];

test("ни одна команда не роняет разбор и не показывает кавычек, путей и ключей", () => {
  for (const command of [...CASES.map(([c]) => c), ...NASTY, ...CASES.map(([c]) => c.slice(0, Math.ceil(c.length / 2))), null, undefined, 42, {}]) {
    for (const t of [ru, en]) {
      const { text } = commandWords(command, t);
      const shown = JSON.stringify(String(command).slice(0, 80));
      assert.ok(text && text.length <= 200, `${shown}: ${text}`);
      assert.doesNotMatch(text, /["'`\\/$<>|{}=\n]|undefined|null|command\./, `${shown}: ${text}`);
      for (const secret of [SECRET, TOKEN, "hunter2", "Ab1Ab1", "AAbb1"]) assert.ok(!text.includes(secret), `${shown}: ${text}`);
    }
  }
});

test("удаление никогда не названо чтением — в любом месте и в любой обёртке", () => {
  const removals = ["rm -rf x", "Remove-Item x", "del x", "rmdir x", "git clean -fd", "find . -delete", "unlink x"];
  const frames = [(c) => c, (c) => `cat a.txt; ${c}`, (c) => `${c} && cat a.txt`, (c) => `cat a.txt | head; ls\n${c}`, (c) => `bash -c "${c}"`, (c) => `sudo ${c}`, (c) => `(cd y && ${c})`, (c) => `if true; then ${c}; fi`, (c) => `cat "$(${c})"`,
    (c) => `X=1 ${c}`, (c) => `cat <<EOF\nтекст\nEOF\n${c}`, (c) => `powershell -Command "${c}"`, (c) => `cmd /c "${c}"`, (c) => `try { ${c} } catch { }`, (c) => `{ ${c}; }`, (c) => `cat a.txt & ${c}`, (c) => `npm test; git commit -m x; ${c}; git push`];
  for (const removal of removals) for (const frame of frames) {
    assert.ok(commandActions(frame(removal)).some((a) => a.act === "delete"), `${frame(removal)} → ${acts(frame(removal))}`);
  }
  // Не дочитали — не утверждаем, что только чтение.
  for (const command of [`cat a.txt; ${"echo 1; ".repeat(3000)}rm b.txt`, "cat a.txt 'rm b", "cat a.txt $(rm"]) assert.doesNotMatch(acts(command), /^(?:read|list|search)/, command.slice(0, 40));
});

test("словарь знает каждое действие, а фраза складывается", () => {
  for (const t of [ru, en]) {
    for (const act of COMMAND_ACTS) assert.ok(t.has(`command.${act}`), act);
    for (const act of COMMAND_ACTS_WITH_FILE) assert.ok(t.has(`command.${act}_file`), act);
  }
  assert.equal(commandWords("npm ci && npm test", ru).text, ru("command.and", { first: ru("command.install"), second: ru("command.test") }));
  assert.equal(commandWords("git push", ru).sure, true);
  assert.equal(commandWords("frobnicate", ru).sure, false);
});

test("длинная команда разбирается быстро", () => {
  const started = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) commandActions(`echo ${i} ${"$(a `b` \"c ".repeat(5000)}`);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 5000);
});
