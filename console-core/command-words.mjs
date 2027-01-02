// Команда оболочки (Bash, PowerShell, cmd) — словами: что она делает, а не как записана.
// commandActions(команда) → до двух действий [{ act, file }], commandWords(команда, t) → фраза на языке t
// (locales/<язык>/command-words.json). Диск не читается, модель не спрашивается, разбор с пределом длины.
//
// Разбор не исполняет и не проверяет синтаксис: он делит текст на простые команды (;, &&, ||, |, перевод
// строки, скобки, $(…), вложенные bash -c и powershell -Command) и узнаёт программу по таблицам ниже.
// Новая программа — слово в TABLE или SUBS, новое действие — строка WEIGHT и два ключа словаря.
//
// Правила показа. Важнее то, что меняет (вес): удаление, отправка, установка, тесты, запись — важнее
// чтения; cd, echo, sleep сами по себе ничего не значат. Из аргументов наружу выходит только имя файла без
// пути (safeName) — ключи, адреса и тексты не показываются. Не поняли или не дочитали — «выполняет
// команду», а не догадка: удаление никогда не названо чтением.

import { maskSecrets } from "./agent-status.mjs";

const MAX_CHARS = 8000;
const MAX_DEPTH = 5;
const MAX_STEPS = 200;
const CACHE_SIZE = 500;
/** С такого веса действие меняет что-то или долго идёт: его называют, даже если оно второе. */
const MAIN = 45;

/** Действие → вес. Ключи словаря: command.<действие> и, где есть имя файла, command.<действие>_file. */
const WEIGHT = {
  delete: 100, push: 92, discard: 91, deploy: 90, kill: 86, service: 84, uninstall: 83, install: 82, system: 81, test: 80, build: 78, check: 77, commit: 76, database: 75,
  edit: 74, write: 73, move: 72, copy: 70, merge: 69, download: 68, send: 67, pr: 66, github: 65, remote: 64, container: 63, media: 62, pack: 61, unpack: 60, publish: 91,
  script: 56, code: 55, program: 50, command: 49, pull: 47, branch: 46, stage: 45,
  request: 40, search: 30, github_read: 29, history: 28, processes: 26, network: 25, read: 24, list: 20, count: 18, facts: 15, mkdir: 10, wait: 5, nothing: 0,
};
/** У этих действий имя файла или папки говорит само за себя: «удаляет menu.md». */
const WITH_FILE = new Set(["delete", "edit", "write", "move", "copy", "read", "list", "mkdir", "script", "unpack", "pack", "media", "check", "test", "program"]);
/** Имя без расширения годится (папка): dist, build. */
const FOLDER_OK = new Set(["delete", "move", "copy", "list", "mkdir"]);

const table = (source) => new Map(Object.entries(source).flatMap(([act, names]) => names.trim().split(/\s+/).map((name) => [name, act])));

const TABLE = table({
  delete: "rm rmdir rd del erase unlink shred rimraf trash trash-put remove-item ri clear-recyclebin remove-itemproperty",
  read: "cat bat batcat type less more head tail nl tac strings xxd od hexdump get-content gc jq yq cut column fold diff cmp comm diff-object compare-object compare import-csv convertfrom-json format-hex select-xml awk gawk sed perl pdftotext",
  search: "grep egrep fgrep rg ag ack findstr select-string sls fd fdfind locate where find",
  list: "ls dir tree exa eza lsd get-childitem gci get-item gi pwd get-location gl stat file test-path resolve-path realpath readlink du get-acl getfacl",
  count: "wc measure-object md5sum sha1sum sha256sum sha512sum shasum cksum get-filehash certutil",
  facts: "which whereis get-command gcm man get-help date get-date uname hostname whoami id uptime df free lscpu lsblk nproc systeminfo ver sw_vers get-computerinfo get-volume get-psdrive nvidia-smi env printenv locale get-ciminstance get-wmiobject gwmi wmic get-variable get-member gm get-host get-module get-itemproperty get-itempropertyvalue history get-history",
  mkdir: "mkdir md new-directory",
  write: "tee tee-object set-content add-content ac out-file export-csv export-clixml new-item ni touch truncate dd mkfifo patch clear-content",
  edit: "ex ed",
  move: "mv move move-item mi rename ren rename-item rni",
  copy: "cp copy copy-item cpi xcopy robocopy rsync ln mklink install",
  stage: "chmod chown chgrp attrib icacls takeown set-acl unblock-file",
  wait: "sleep start-sleep timeout wait wait-process wait-job wait-event pause",
  nothing: "cd chdir pushd popd set-location sl push-location pop-location export set setx unset local declare typeset readonly alias unalias echo printf write-host write-output write-error write-warning write-verbose true false : source . shopt ulimit umask trap return exit break continue shift read getopts hash let test [ [[ param begin process end cls clear clear-host chcp title rem @echo set-strictmode set-variable new-variable remove-variable set-executionpolicy import-module out-null out-string out-default sort sort-object select-object select where-object ? foreach-object % format-table ft format-list fl group-object uniq tr rev seq yes tput stty tac paste fmt convertto-json convertfrom-csv convertto-csv join-path split-path new-object new-timespan add-type basename dirname expr bc mktemp get-random get-unique jobs fg bg disown sync",
  kill: "kill pkill killall taskkill stop-process spps",
  processes: "ps top htop pgrep pidof tasklist get-process gps lsof handle get-job",
  service: "systemctl service sc launchctl schtasks crontab at start-service stop-service restart-service set-service new-service get-service register-scheduledtask unregister-scheduledtask start-scheduledtask stop-scheduledtask enable-scheduledtask disable-scheduledtask get-scheduledtask",
  system: "reg regedit set-itemproperty new-itemproperty shutdown reboot restart-computer stop-computer bcdedit netsh iptables ufw sysctl mount umount diskpart format useradd usermod passwd setcap dism sfc",
  network: "ping test-connection test-netconnection tnc nslookup dig host resolve-dnsname traceroute tracert netstat ss ipconfig ifconfig ip route arp nmap get-nettcpconnection get-netipaddress get-netadapter",
  remote: "ssh scp sftp ftp telnet enter-pssession invoke-command icm mosh",
  request: "curl wget http https invoke-webrequest iwr invoke-restmethod irm aria2c start-bitstransfer",
  unpack: "unzip expand-archive gunzip unxz bunzip2 unrar unzstd",
  pack: "zip compress-archive gzip xz bzip2 zstd tar 7z 7za rar",
  media: "ffmpeg ffprobe ffplay magick convert identify mogrify sox yt-dlp exiftool pandoc wkhtmltopdf inkscape tesseract cwebp whisper whisper-cli",
  database: "psql mysql mariadb sqlite3 mongosh mongo redis-cli sqlcmd pg_dump pg_restore mysqldump createdb dropdb",
  build: "make cmake ninja msbuild gcc g++ clang clang++ cl rustc javac tsc esbuild vite webpack rollup parcel xcodebuild iscc makensis electron-builder mvn gradle gradlew ant meson bazel",
  test: "pytest jest vitest mocha ava playwright cypress phpunit rspec tox ctest invoke-pester",
  check: "eslint prettier biome ruff flake8 pylint mypy black isort shellcheck stylelint pyright invoke-scriptanalyzer oxlint markdownlint",
  install: "apt apt-get aptitude dnf yum pacman brew winget choco scoop snap flatpak install-module install-package update-module add-appxpackage msiexec dpkg apk pipx install-script",
  deploy: "kubectl helm terraform ansible ansible-playbook vercel netlify flyctl fly heroku wrangler pulumi",
  container: "podman nerdctl",
  send: "mail sendmail send-mailmessage",
});

/** Программы с подкомандами: слово (или два через пробел) → действие; def — остальные подкоманды. */
const SUBS = {
  git: { def: "command", ...sub({
    history: "status log diff show blame branch remote rev-parse ls-files ls-tree describe reflog shortlog cat-file rev-list merge-base config tag fetch for-each-ref grep show-ref name-rev whatchanged check-ignore count-objects fsck archive help version ls-remote var",
    stage: "add update-index gc stash", commit: "commit commit-tree notes", push: "push", pull: "pull clone submodule", merge: "merge rebase cherry-pick am revert merge-tree mergetool", branch: "checkout switch worktree init bisect sparse-checkout symbolic-ref",
    discard: "reset restore", edit: "apply", delete: "rm clean prune", move: "mv",
  }) },
  gh: { def: "github", ...sub({ github_read: "status search browse auth", github: "api workflow repo gist secret label variable cache ruleset extension alias issue run", pr: "pr", publish: "release" }) },
  npm: NODE_PACKAGES(), pnpm: NODE_PACKAGES("script"), yarn: NODE_PACKAGES("script"), bun: NODE_PACKAGES("script"),
  pip: PY_PACKAGES(), pip3: PY_PACKAGES(), uv: { ...PY_PACKAGES(), ...sub({ install: "add sync lock", uninstall: "remove", build: "build" }) }, poetry: { def: "command", ...sub({ install: "install add update lock", uninstall: "remove", build: "build", publish: "publish" }) }, conda: PY_PACKAGES(),
  docker: { def: "container", ...sub({ facts: "ps images logs inspect stats version info top port events diff history", build: "build buildx", delete: "rm rmi", push: "push", pull: "pull" }) },
  "docker-compose": { def: "container", ...sub({ facts: "ps logs config", build: "build" }) },
  cargo: { def: "build", ...sub({ test: "test nextest bench", check: "check clippy fmt", install: "install add update fetch", uninstall: "remove uninstall", script: "run", publish: "publish", search: "search", delete: "clean" }) },
  go: { def: "build", ...sub({ test: "test", check: "vet fmt", install: "get install mod", script: "run", facts: "env version list doc", delete: "clean" }) },
  dotnet: { def: "build", ...sub({ test: "test", install: "add restore tool", script: "run", check: "format", delete: "clean" }) },
  systemctl: { def: "service", ...sub({ facts: "status is-active is-enabled list-units list-unit-files show cat" }) },
  sc: { def: "service", ...sub({ facts: "query queryex qc" }) },
  schtasks: { def: "service", ...sub({ facts: "/query" }) },
  reg: { def: "system", ...sub({ facts: "query", delete: "delete" }) },
  kubectl: { def: "deploy", ...sub({ facts: "get describe logs top version explain", delete: "delete" }) },
  terraform: { def: "deploy", ...sub({ check: "validate fmt plan", facts: "show output version", delete: "destroy" }) },
  brew: { def: "install", ...sub({ uninstall: "uninstall remove", facts: "list info search doctor config deps" }) },
  winget: { def: "install", ...sub({ uninstall: "uninstall remove", facts: "list show search" }) },
  apt: APT(), "apt-get": APT(), choco: APT(), dnf: APT(), yum: APT(),
};
function sub(source) { return Object.fromEntries(table(source)); }
function NODE_PACKAGES(def = "command") {
  return { def, ...sub({ install: "install i ci add update up upgrade dedupe link rebuild import", uninstall: "uninstall un remove rm prune", test: "test t", build: "build pack", publish: "publish", facts: "ls list view info outdated why config root version --version audit search help bin whoami", script_name: "run run-script start dev", tool: "exec x dlx" }) };
}
function PY_PACKAGES() { return { def: "command", ...sub({ facts: "list show freeze check search info index config", install: "install download update upgrade create", uninstall: "uninstall remove", script_name: "run" }) }; }
function APT() { return { def: "install", ...sub({ uninstall: "remove purge autoremove uninstall", facts: "list search show info outdated check-update" }) }; }

/** Исполнители кода: файл — скрипт, -e/-c — код прямо в команде. */
const RUNNERS = new Set(["node", "nodejs", "python", "python3", "py", "pythonw", "deno", "tsx", "ts-node", "ruby", "php", "lua", "rscript", "java", "electron", "osascript", "cscript", "wscript", "perl", "julia"]);
const POWERSHELLS = new Set("pwsh powershell".split(" "));
const SHELLS = new Set([..."bash sh zsh dash ksh fish cmd wsl".split(" "), ...POWERSHELLS]);
/** Обёртка → её параметры, у которых есть значение; сама команда — после них. skip — сколько слов ещё пропустить. */
const WRAPPERS = {
  sudo: { valued: "-u -g -h -p -C" }, doas: { valued: "-u" }, nohup: {}, time: {}, command: {}, builtin: {}, exec: {}, setsid: {}, winpty: {}, call: {}, caffeinate: { valued: "-t -w" }, unbuffer: {},
  nice: { valued: "-n" }, ionice: { valued: "-c -n -p" }, stdbuf: { valued: "-i -o -e" }, xargs: { valued: "-I -n -P -L -d -s -a -E" }, timeout: { valued: "-s -k", skip: 1 }, gtimeout: { valued: "-s -k", skip: 1 },
  watch: { valued: "-n" }, env: { valued: "-u -C" }, npx: { valued: "-p --package" }, bunx: {}, pnpx: {}, uvx: {}, "cross-env": {}, strace: { valued: "-e -o -p" }, "start-process": {}, saps: {}, start: {}, eval: {}, "invoke-expression": {}, iex: {},
};
const BRACES = /\{(?:[^\s{}]*(?:,|\.\.)[^\s{}]*)?\}/y;
const KEYWORDS = new Set(["if", "then", "else", "elif", "elseif", "do", "while", "until", "!", "try", "catch", "finally", "&", "-not", "in"]);
const CLOSERS = new Set(["fi", "done", "esac", "for", "foreach", "case", "select", "function", "switch", "class", "enum", "using", "throw", "trap"]);

// --- разбор текста ---------------------------------------------------------------------------

/**
 * Текст → простые команды [{ words: [{ text, quoted }], writes: [файл], body: текст heredoc, piped }].
 * broken — не закрыта кавычка или скобка, текст длиннее предела, слишком глубоко: чтению веры нет.
 */
function split(source, out) {
  let text = source;
  if (text.length > MAX_CHARS) { text = text.slice(0, MAX_CHARS); out.broken = true; }
  let i = 0;
  const pendingDocs = [];   // heredoc, чей текст начнётся со следующей строки

  const quote = (mark) => {   // i — за открывающей кавычкой
    let got = "";
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === mark) { if (text[i + 1] === mark && mark === "'" ) { got += c; i++; continue; } i++; return got; }
      if (mark === '"' && (c === "\\" || c === "`") && /["\\$`]/.test(text[i + 1] ?? "")) { got += text[++i]; continue; }
      if (mark === '"' && c === "$" && text[i + 1] === "(") { i += 2; list(")"); i--; got += "$"; continue; }
      got += c;
    }
    out.broken = true;
    return got;
  };
  const docs = () => {   // i — на начале строки после «<<СЛОВО»
    for (const { end, command } of pendingDocs.splice(0)) {
      const lines = [];
      let closed = false;
      while (i < text.length) {
        let stop = text.indexOf("\n", i);
        if (stop < 0) stop = text.length;
        const line = text.slice(i, stop);
        i = Math.min(stop + 1, text.length);
        if (line.trim() === end) { closed = true; break; }
        lines.push(line);
      }
      if (!closed) out.broken = true;
      command.body = lines.join("\n");
    }
  };

  /** Команды до закрывающей скобки close (или до конца текста). */
  function list(close) {
    out.depth += 1;
    if (out.depth > MAX_DEPTH * 4) { out.broken = true; i = text.length; out.depth -= 1; return; }
    let command = { words: [], writes: [], body: "", piped: false };
    let word = "", quoted = false, started = false, target = null;
    const endWord = () => {
      if (!started) return;
      if (target === "write") command.writes.push(word);
      else if (target === "doc") pendingDocs.push({ end: word, command });
      else if (target !== "read") command.words.push({ text: word, quoted });
      word = ""; quoted = false; started = false; target = null;
    };
    const endCommand = (piped = false) => {
      endWord();
      target = null;
      if (command.words.length || command.writes.length) { if (out.commands.length < MAX_STEPS) out.commands.push(command); else out.broken = true; }
      command = { words: [], writes: [], body: "", piped };
    };
    let closed = !close;
    while (i < text.length) {
      const c = text[i], next = text[i + 1] ?? "";
      if ((c === "\\" || c === "`" || c === "^") && (next === "\n" || (next === "\r" && text[i + 2] === "\n"))) { i += next === "\r" ? 3 : 2; continue; }
      if (c === "@" && !started && (next === "'" || next === '"') && /[\r\n]/.test(text[i + 2] ?? "")) {   // @' … '@
        const end = text.indexOf(`\n${next}@`, i + 2);
        if (end < 0) { out.broken = true; i = text.length; } else i = end + 3;
        started = true; quoted = true;
        continue;
      }
      if (c === "'" || c === '"') { i++; if (!started) quoted = true; started = true; word += quote(c); continue; }
      if (c === "\\" && /[\s"'\\$`;|&()<>{}#*?]/.test(next)) { word += next; started = true; i += 2; continue; }
      if (c === "#" && !started) { while (i < text.length && text[i] !== "\n") i++; continue; }
      if (c === "<" && next === "#") { const end = text.indexOf("#>", i); i = end < 0 ? text.length : end + 2; continue; }
      if (c === "\n") { endCommand(); i++; if (pendingDocs.length) docs(); continue; }
      if (/\s/.test(c)) { endWord(); i++; continue; }
      if (c === ";") { endCommand(); i++; continue; }
      if (c === "|") { i += next === "|" || next === "&" ? 2 : 1; endCommand(next !== "|"); continue; }
      if (c === "&") {
        if (next === ">") { endWord(); i += text[i + 2] === ">" ? 3 : 2; target = "write"; continue; }
        if (next === "&") { endCommand(); i += 2; continue; }
        if (target && /[\d-]/.test(next)) { target = null; i += 2; continue; }   // 2>&1
        endCommand(); i++; continue;
      }
      if (c === ">" || c === "<") {
        if (/^[\d*]$/.test(word) && !quoted) { word = ""; started = false; }
        endWord();
        if (c === "<" && next === "<" && text[i + 2] !== "<") { i += text[i + 2] === "-" ? 3 : 2; target = "doc"; continue; }
        if (next === "(") { i += 2; list(")"); continue; }
        while (text[i] === c) i++;
        target = c === ">" ? "write" : "read";
        continue;
      }
      if (c === "`") {   // `команда` у Bash; у PowerShell здесь — экранированный знак
        const end = text.indexOf("`", i + 1);
        if (end < 0) { i += 2; word += next; started = true; continue; }
        const inner = text.slice(i + 1, end);
        i = end + 1; started = true;
        split(inner, out);
        continue;
      }
      if (c === "$" && next === "{") { const end = text.indexOf("}", i); word += "$"; started = true; i = end < 0 ? text.length : end + 1; continue; }
      // {} у find и file{1,2} — часть слова, остальные фигурные скобки — блок команд.
      if (c === "{") {
        BRACES.lastIndex = i;
        const literal = BRACES.exec(text)?.[0];
        if (literal) { word += literal; started = true; i += literal.length; continue; }
        endWord();
      }
      if (c === "(" || c === "{") {
        const define = c === "(" && started && !quoted && next === ")" && !/[.$:\]]/.test(word) && !command.words.length;   // имя() { … }
        const alone = !started && !command.words.length;
        i++;
        list(c === "(" ? ")" : "}");
        if (define) { word = ""; started = false; } else if (alone) { command.words.push({ text: "$", quoted: false }); } else if (c === "(") { word += "$"; started = true; }
        continue;
      }
      if (c === ")" || c === "}") {
        if (close === c) { endCommand(); i++; closed = true; break; }
        command.words = []; word = ""; started = false; i++;   // «образец)» у case
        continue;
      }
      word += c; started = true; i++;
    }
    if (!closed) out.broken = true;
    endCommand();
    out.depth -= 1;
  }
  list(null);
  while (i < text.length) { list(null); }
}

// --- что делает простая команда --------------------------------------------------------------

const baseName = (path) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
const programName = (word) => baseName(word).replace(/\.(?:exe|cmd|bat|com)$/i, "");
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|psm1|bat|cmd|rb|php|pl|lua|r|jar|vbs|scpt)$/i;

/** Имя файла, которое не стыдно показать: без пути, подстановок и всего, что похоже на ключ. Иначе "". */
function safeName(word, { folder = false } = {}) {
  const raw = String(word ?? "");
  if (!raw || /[$*?<>|"'`\n\r={}%@]|:\/\//.test(raw) || raw.startsWith("-")) return "";
  const name = baseName(raw);
  if (!/^[\p{L}\p{N}_.][\p{L}\p{N}_.+() -]{0,59}$/u.test(name) || /^\.+$/.test(name)) return "";
  if (!folder && !/.\.[\p{L}\p{N}]{1,8}$/u.test(name) && !/^\.[a-z][\w.-]{1,20}$/i.test(name)) return "";
  if (maskSecrets(name) !== name) return "";
  // Длинный кусок из букв и цифр вперемешку — скорее ключ или номер, чем имя.
  if (name.split(/[^A-Za-z0-9]+/).some((part) => part.length >= 16 && /\d/.test(part) && /[A-Za-z]/.test(part))) return "";
  return name;
}
const isOption = (word) => !word.quoted && /^(?:-|\/[a-zA-Z?]{1,2}$)/.test(word.text);
const plain = (words) => words.filter((w) => !isOption(w));
const optionValue = (words, pattern) => { const at = words.findIndex((w) => pattern.test(w.text)); return at < 0 ? null : words[at].text.split("=")[1] ?? words[at + 1]?.text ?? ""; };

/** Параметры, чьё значение — не имя файла. */
const VALUED = /^-(?:ErrorAction|ea|Encoding|Filter|Include|Exclude|Depth|ItemType|Value|Tail|TotalCount|First|Last)$/i;
/** Файл из аргументов: один — его имя, несколько — "". */
function onlyFile(act, words) {
  const named = optionValue(words, /^-(?:literal)?path$/i);
  const list = named !== null ? [named] : plain(words.filter((w, n) => !VALUED.test(words[n - 1]?.text ?? ""))).map((w) => w.text).filter((text) => !/^\d+$/.test(text));
  const names = act === "move" || act === "copy" ? list.slice(0, Math.max(1, list.length - 1)) : list;
  return names.length === 1 ? safeName(names[0], { folder: FOLDER_OK.has(act) }) : "";
}

/** Слова → действия в out.acts. */
function classify(words, command, out, depth = 0) {
  const add = (act, file = "") => { out.acts.push({ act, file: WITH_FILE.has(act) ? file : "", piped: command.piped }); };
  const again = (rest) => classify(rest, command, out, depth + 1);
  const nested = (text) => { if (depth >= MAX_DEPTH) add("command"); else parseInto(text, out, depth + 1); };
  if (depth > MAX_DEPTH * 2) return add("command");

  let list = words;
  while (list.length && !list[0].quoted && (KEYWORDS.has(list[0].text.toLowerCase()) || /^[A-Za-z_]\w*\+?=/.test(list[0].text))) list = list.slice(1);
  // PowerShell: $x = команда, в том числе без пробелов.
  const glued = /^\$[\w:.]+[+-]?=(.*)$/s.exec(list[0]?.text ?? "");
  if (glued) { list = [{ text: glued[1], quoted: false }, ...list.slice(1)]; if (/^(?:$|[\d$[@(-])/.test(glued[1])) return add("nothing"); }
  if (list.length > 1 && /^\$[\w:.]*$/.test(list[0].text) && /^[+-]?=$/.test(list[1].text)) { list = list.slice(2); if (!list.length || list[0].quoted || /^[\d$[@(-]/.test(list[0].text)) return add("nothing"); }
  if (!list.length) return add("nothing");
  const head = list[0], name = programName(head.text), key = name.toLowerCase(), args = list.slice(1), first = args[0]?.text ?? "";
  if (CLOSERS.has(key) || /^[-+=\d]/.test(head.text)) return add("nothing");
  // Сама переменная, сравнение, «$f in $files» — не команда; вызов метода ($f.Delete()) — неизвестно что.
  if (/^\$+$/.test(head.text) || (/^\$[\w:.]*$/.test(head.text) && (!args.length || first === "in" || first.startsWith("-")))) return add("nothing");
  if (/^\$/.test(head.text) || (!head.quoted && /^\[.+/.test(head.text) && key !== "[[")) return add("command");
  if (head.quoted && args.length === 0 && !/[\\/]/.test(head.text) && !SCRIPT_FILE.test(head.text)) return add("nothing");   // строка PowerShell сама по себе

  if (SHELLS.has(key)) return shell(key, args, { add, nested, again, command });
  const wrapper = Object.hasOwn(WRAPPERS, key) ? WRAPPERS[key] : null;
  if (wrapper && !(key === "timeout" && /^\/t$/i.test(first))) {
    if (["eval", "invoke-expression", "iex"].includes(key)) return args.length ? nested(args.map((a) => a.text).join(" ")) : add("command");
    const valued = (wrapper.valued ?? "").split(" ");
    let at = 0;
    while (at < args.length && (args[at].text.startsWith("-") || (key === "start" && (isOption(args[at]) || args[at].text === "")) || /^[A-Za-z_]\w*=/.test(args[at].text))) at += valued.includes(args[at].text) ? 2 : 1;
    const rest = args.slice(at + (wrapper.skip ?? 0));
    if (!rest.length) return add({ env: "facts", timeout: "wait", xargs: "nothing" }[key] ?? "command");
    if (/^https?:/.test(rest[0].text)) return add("program");
    return again(rest);
  }
  if (RUNNERS.has(key) && !(key === "perl" && args.some((a) => /^-\w*i/.test(a.text)))) return runner(key, args, { add, again, command });
  if (SCRIPT_FILE.test(head.text) && !TABLE.has(key)) return add("script", safeName(head.text));

  const subs = Object.hasOwn(SUBS, key) ? SUBS[key] : null;
  if (subs) return subcommand(key, subs, args, { add, again });
  const act = TABLE.get(key);
  if (act) return known(key, act, args, { add, again });
  return add("program", /^[A-Za-z][\w.+-]{0,30}$/.test(name) ? safeName(name, { folder: true }) : "");
}

function shell(key, args, { add, nested, again, command }) {
  const at = args.findIndex((a) => !a.quoted && /^(?:-[ilxu]{0,2}c|--command|-comm?a?n?d?|\/{1,2}[ck])$/i.test(a.text));
  if (args.some((a) => /^-e(?:c|n\w*)?$/i.test(a.text)) && POWERSHELLS.has(key)) return add("command");
  if (at >= 0) {
    const rest = args.slice(at + 1);
    if (!rest.length) return add("command");
    return rest.length === 1 || (key !== "cmd" && !POWERSHELLS.has(key)) ? nested(rest[0].text) : again(rest);
  }
  const script = args.find((a) => SCRIPT_FILE.test(a.text));
  if (script) return add("script", safeName(script.text));
  if (command.body) return nested(command.body);
  if (key === "wsl" && plain(args).length) return again(plain(args));
  // PowerShell без -Command: слова и есть команда.
  if (POWERSHELLS.has(key) && plain(args).length === 1 && plain(args)[0].quoted) return nested(plain(args)[0].text);
  return add("command");
}

function runner(key, args, { add, again, command }) {
  const at = args.findIndex((a, n) => !a.text.startsWith("-") && !(n && /^(?:--import|--require|--loader|-r|-W|-X|-cp|-classpath)$/.test(args[n - 1].text) && key !== "php"));
  const flags = (at < 0 ? args : args.slice(0, at)).map((a) => a.text);
  const file = at < 0 ? "" : args[at].text;
  if (/^py/.test(key) && flags.includes("-m")) {
    const rest = args.slice(args.findIndex((a) => a.text === "-m") + 1);
    return rest.length ? again(rest) : add("code");
  }
  if (flags.some((f) => /^--test(?:$|-)/.test(f)) || (key === "deno" && file === "test")) return add("test", safeName(args.filter((a) => SCRIPT_FILE.test(a.text)).length === 1 ? args.find((a) => SCRIPT_FILE.test(a.text)).text : ""));
  if (key === "node" && flags.some((f) => f === "--check" || f === "-c")) return add("check", safeName(file));
  if (flags.some((f) => /^(?:--version|-v|-V|--help|-h)$/.test(f))) return add("facts");
  if (flags.some((f) => /^(?:-p|--eval|--print)$/.test(f) || (key === "php" && f === "-r") || /^-[A-Za-z]*[ce]$/.test(f)) || command.body || !file) return add("code");
  if (SCRIPT_FILE.test(file)) return add("script", safeName(file));
  return add("script");
}

function subcommand(key, subs, args, { add, again }) {
  // git -C папка -c ключ=значение status: подкоманда — первое слово после общих параметров.
  let at = 0;
  while (at < args.length && args[at].text.startsWith("-") && !Object.hasOwn(subs, args[at].text)) at += /^(?:-C|-c|-R|--repo|--prefix|--git-dir|--work-tree|-n|--namespace|--context|--filter|-H)$/.test(args[at].text) ? 2 : 1;
  const verb = (args[at]?.text ?? "").toLowerCase(), rest = args.slice(at + 1), then = plain(rest)[0]?.text ?? "";
  const has = (pattern) => rest.some((a) => pattern.test(a.text));
  const act = Object.hasOwn(subs, verb) ? subs[verb] : subs.def;
  if (/^(?:--version|-v|--help|version|help)$/.test(args[0]?.text ?? "")) return add("facts");
  if (key === "git") {
    if ((verb === "branch" || verb === "tag") && has(/^-(?:d|D)$|^--delete$/)) return add("delete");
    if (verb === "push" && has(/^(?:--delete|-d)$|^:/)) return add("delete");
    if (verb === "branch" && then) return add("branch");
    if (verb === "checkout" && (has(/^--$/) || then === ".")) return add("discard");
    if (verb === "restore" && has(/^--staged$/) && !has(/^--worktree$/)) return add("stage");
    if (verb === "worktree" && then === "remove") return add("delete");
    if (verb === "worktree" && then === "list") return add("history");
    if (verb === "stash") return add(["drop", "clear"].includes(then) ? "delete" : ["list", "show"].includes(then) ? "history" : "stage");
    if (verb === "rm" && !has(/^--cached$/)) return add("delete", onlyFile("delete", rest));
    if (verb === "rm") return add("stage");
  }
  if (key === "gh") {
    if (then === "delete" || (verb === "api" && has(/^DELETE$/i))) return add("delete");
    const reading = ["view", "list", "status", "diff", "checks", "watch", "download"].includes(then);
    if (["pr", "issue", "release", "run", "workflow", "repo"].includes(verb) && reading) return add("github_read");
    if (verb === "api" && !has(/^(?:-X|--method|-f|-F|--input|--field|--raw-field)/)) return add("github_read");
    return add(act);
  }
  if (act === "script_name") {
    const name = ["run", "run-script"].includes(verb) ? then : verb;
    if (key === "uv" || key === "poetry" || key === "conda") return rest.length ? again(rest) : add("command");
    if (/^(?:test|e2e|spec)/.test(name)) return add("test");
    if (/^(?:build|compile|bundle|dist|pack)/.test(name)) return add("build");
    if (/^(?:lint|check|typecheck|format|fmt)/.test(name)) return add("check");
    if (/^(?:clean|deploy|release|publish)/.test(name)) return add(name.startsWith("clean") ? "delete" : "deploy");
    if (key === "bun" && SCRIPT_FILE.test(name)) return add("script", safeName(name));
    return add("script");
  }
  if (act === "tool") return plain(rest).length ? again(rest.slice(rest.findIndex((a) => !a.text.startsWith("-")))) : add("command");
  if (key === "docker" && ["container", "image", "volume", "network", "system", "compose"].includes(verb)) return add(/^(?:rm|prune|remove|down)$/.test(then) ? "delete" : /^(?:ls|ps|logs|inspect)$/.test(then) ? "facts" : "container");
  if (key === "bun" && SCRIPT_FILE.test(args[at]?.text ?? "")) return add("script", safeName(args[at].text));
  if (key === "cargo" && !verb) return add("facts");
  // Имя файла — только у git: у docker, npm и служб после подкоманды стоит не файл.
  return add(act, key === "git" ? onlyFile(act, rest) : "");
}

function known(key, act, args, { add, again }) {
  const has = (pattern) => args.some((a) => pattern.test(a.text));
  if (key === "find") {
    if (has(/^-delete$/)) return add("delete");
    const at = args.findIndex((a) => /^-(?:exec|execdir|ok|okdir)$/.test(a.text));
    if (at >= 0 && args.length > at + 1) { again(args.slice(at + 1)); return add("search"); }
    if (at >= 0) return add("command");
  }
  if (key === "fd" || key === "fdfind") { const at = args.findIndex((a) => /^(?:-x|-X|--exec|--exec-batch)$/.test(a.text)); if (at >= 0) return again(args.slice(at + 1)); }
  if (key === "sed" || key === "perl" || key === "awk" || key === "gawk" || key === "yq") {
    const files = plain(args).slice(has(/^-(?:e|f)$/) ? 0 : 1);
    const file = files.length === 1 ? safeName(files[0].text) : "";
    if (key !== "awk" && key !== "gawk" ? has(/^-[a-zA-Z]*i|^--in-place/) : has(/^inplace$/)) return add("edit", file);
    // awk умеет запускать команды и писать в файлы сам.
    if (args.some((a) => /system\s*\(|\|\s*"|>\s*"|"\s*\|/.test(a.text))) return add("command");
    return add("read", file);
  }
  if (key === "curl" || key === "wget" || act === "request") {
    if (has(/^-X?(?:DELETE)$|^DELETE$/i)) return add("send");
    if (has(/^(?:-d|-F|-T|--data.*|--form.*|--json|--upload-file|--post-.*)$/) || has(/^-(?:Body|InFile)$/i) || has(/^(?:-X|--request|-Method)?=?(?:POST|PUT|PATCH)$/i)) return add("send");
    if (["wget", "aria2c", "start-bitstransfer"].includes(key) ? !has(/^(?:-\w*O-|--spider|-)$/) : has(/^(?:-[a-zA-Z]*[oO]|--output|--remote-name|-OutFile)$/i) && !has(/^(?:\/dev\/null|NUL|\$null|-)$/i)) return add("download");
    return add("request");
  }
  if (key === "tar") {
    const mode = (args.find((a) => !a.text.startsWith("--"))?.text ?? "").replace(/^-/, "");
    return add(/x/.test(mode) ? "unpack" : /t/.test(mode) ? "list" : "pack", safeName(args.find((a) => /\.(?:tar|tgz|gz|xz|bz2|zst)$/i.test(a.text))?.text));
  }
  if (/^7za?$/.test(key)) return add({ x: "unpack", e: "unpack", l: "list", d: "delete" }[args[0]?.text] ?? "pack");
  if (key === "gzip" && has(/^-\w*d/)) return add("unpack", onlyFile("unpack", args));
  if (key === "unzip" && has(/^-\w*l/)) return add("list");
  if (key === "crontab" && has(/^-l$/)) return add("facts");
  if (key === "crontab" && has(/^-r$/)) return add("delete");
  if (key === "dropdb") return add("delete");
  if (act === "database" && args.some((a) => /\b(?:drop|delete|truncate)\b/i.test(a.text))) return add("delete");
  if (key === "certutil" && !has(/hashfile/i)) return add("command");
  if (key === "new-item" || key === "ni") { if (has(/^-itemtype$/i) && has(/^(?:directory|dir)$/i)) { const path = optionValue(args, /^-path$/i) ?? plain(args).find((a) => !/^(?:directory|dir)$/i.test(a.text))?.text; return add("mkdir", safeName(path, { folder: true })); } }
  if (key === "robocopy" && has(/^\/(?:mir|purge|mov|move)$/i)) return add("delete");
  if (key === "rsync" && has(/^--(?:delete|remove-source)/)) return add("delete");
  if (key === "tasklist" || key === "get-process") return add("processes");
  if (/^get-/.test(key) && act === "service") return add("facts");
  if (key === "rename" || key === "ren") return add("move");
  if (key === "set-content" || key === "add-content" || key === "out-file" || key === "ac" || key === "tee" || key === "export-csv") {
    const path = optionValue(args, /^-(?:literal|file)?path$/i) ?? plain(args)[0]?.text;
    return add("write", safeName(path));
  }
  if (act === "media") return add("media", safeName(optionValue(args, /^-i$/) ?? plain(args)[0]?.text));
  return add(act, onlyFile(act, args));
}

function parseInto(text, out, depth) {
  const parsed = { commands: [], broken: false, depth: 0 };
  split(text, parsed);
  if (parsed.broken) out.broken = true;
  for (const command of parsed.commands) {
    const from = out.acts.length;
    if (command.words.length) classify(command.words, command, out, depth);
    // «> файл»: читающая команда пишет; у остальных запись вывода — не главное.
    const target = command.writes.find((w) => !/^(?:\/dev\/(?:null|stdout|stderr|tty)|nul|\$null|&?\d)$/i.test(w));
    if (target !== undefined && !out.acts.slice(from).some((a) => WEIGHT[a.act] >= MAIN)) {
      out.acts.length = from;
      out.acts.push({ act: "write", file: safeName(target), piped: false });
    }
  }
}

const cache = new Map();

/** Что делает команда: до двух действий [{ act, file }] в порядке исполнения; пусто не бывает. */
export function commandActions(command) {
  const text = String(command ?? "");
  const known = cache.get(text);
  if (known) return known;
  const out = { acts: [], broken: false };
  parseInto(text, out, 0);
  const result = choose(out);
  // Ключ — сама команда, поэтому помним только недлинные.
  if (text.length <= 2000) { if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value); cache.set(text, result); }
  return result;
}

function choose({ acts, broken }) {
  const unknown = [{ act: "command", file: "" }];
  // После «|» — разбор чужого вывода: он не главный, если сам ничего не меняет.
  const steps = acts.filter((a) => !a.piped || WEIGHT[a.act] >= MAIN);
  const merged = new Map();
  for (const { act, file } of steps) {
    const same = merged.get(act);
    if (!same) merged.set(act, { act, file }); else if (same.file !== file) same.file = "";
  }
  const list = [...merged.values()].filter((a) => WEIGHT[a.act] > 0);
  const main = list.filter((a) => WEIGHT[a.act] >= MAIN);
  if (broken && !main.some((a) => a.act !== "command" && a.act !== "program")) return unknown;
  if (!list.length) return unknown;
  const best = [...(main.length ? main : list)].sort((a, b) => WEIGHT[b.act] - WEIGHT[a.act]);
  // Неизвестное рядом с понятным не называем: «запускает тесты и выполняет команду» ничего не добавляет.
  const clear = best.filter((a) => a.act !== "command" && a.act !== "program" && a.act !== "code");
  const picked = new Set((clear.length ? clear : best).slice(0, main.length ? 2 : 1));
  return list.filter((a) => picked.has(a));
}

/** Фраза на языке t: «запускает тесты и отправляет изменения на сервер». sure: false — не поняли, что делает. */
export function commandWords(command, t) {
  const acts = commandActions(command);
  const words = acts.map(({ act, file }) => (file ? t(`command.${act}_file`, { file }) : t(`command.${act}`)));
  return { text: words.length > 1 ? t("command.and", { first: words[0], second: words[1] }) : words[0], sure: !acts.some(({ act, file }) => ["command", "program", "code"].includes(act) || (act === "script" && !file)) };
}

/** Все действия и те, у кого бывает имя файла, — для проверки словаря. */
export const COMMAND_ACTS = Object.keys(WEIGHT).filter((act) => WEIGHT[act] > 0);
export const COMMAND_ACTS_WITH_FILE = [...WITH_FILE];
