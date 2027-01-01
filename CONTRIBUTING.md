# Contributing to Liver

[По-русски](#как-помочь-проекту)

Thank you for helping. You do not have to write code: a clear bug report or a translation is useful too.

- **Found a bug or have an idea?** [Open an issue](https://github.com/pervushin-artem/liver/issues/new/choose), in English or Russian.
- **Found a vulnerability?** Report it privately: [SECURITY.md](SECURITY.md).
- **Want to translate the interface?** All texts are in `locales/`, no code needed: [ПЕРЕВОДЫ.md](docs/ПЕРЕВОДЫ.md).
- **Have a Mac or Linux?** Trying Liver there with a test bot helps a lot: [what is not verified yet](docs/ПЕРЕНОС.md#что-не-проверено-на-настоящих-машинах).

## Changing the code

1. For anything bigger than a small fix, open an issue first, so that we agree on the approach.
2. Read the [code standard](docs/ЭТАЛОН-КОДА.md) (in Russian): the rules are mandatory and mostly checked by tests.
3. You need Node.js 22 or newer and `git`. Install the bridge dependencies: `npm ci` in `codex-bridge`.
4. Run the tests for the files you changed, one at a time:

   ```sh
   node --import ./tests/helpers/sandbox.mjs --test tests/test-docs.mjs
   ```

   All tests run on GitHub for every pull request. How they are built: [РАЗРАБОТКА.md](docs/РАЗРАБОТКА.md).
5. Every change comes with a test, works on Windows, Linux and macOS, and has interface texts in both Russian and English.
   Documents describe the current state and change in the same commit.
6. The repository is public: no real names, tokens, Telegram ids or folder paths from your computer.

By sending a change you agree to publish it under the [project license](LICENSE).

# Как помочь проекту

Спасибо, что помогаете. Код писать не обязательно: понятное сообщение об ошибке или перевод — тоже помощь.

- **Нашли ошибку или есть идея?** [Напишите обращение](https://github.com/pervushin-artem/liver/issues/new/choose), по-русски или по-английски.
- **Нашли уязвимость?** Сообщите лично: [SECURITY.md](SECURITY.md).
- **Хотите перевести интерфейс?** Все тексты — в `locales/`, код не нужен: [ПЕРЕВОДЫ.md](docs/ПЕРЕВОДЫ.md).
- **У вас Mac или Linux?** Очень поможет проба Liver с тестовым ботом: [что ещё не проверено](docs/ПЕРЕНОС.md#что-не-проверено-на-настоящих-машинах).

## Правка кода

1. Если это не мелкая правка, сначала напишите обращение: договоримся о решении.
2. Прочитайте [эталон кода](docs/ЭТАЛОН-КОДА.md): правила обязательны, большую часть проверяют тесты.
3. Нужны Node.js 22 или новее и `git`. Поставьте зависимости моста: `npm ci` в папке `codex-bridge`.
4. Запускайте тесты на изменённые файлы, по одному:

   ```sh
   node --import ./tests/helpers/sandbox.mjs --test tests/test-docs.mjs
   ```

   Все тесты GitHub запускает сам для каждого pull request. Как они устроены: [РАЗРАБОТКА.md](docs/РАЗРАБОТКА.md).
5. У каждой правки есть тест, она работает на Windows, Linux и macOS, а тексты интерфейса — на русском и английском.
   Документы описывают, как есть сейчас, и меняются тем же коммитом.
6. Репозиторий публичный: без настоящих имён, токенов, Telegram id и путей вашего компьютера.

Отправляя правку, вы соглашаетесь опубликовать её под [лицензией проекта](LICENSE).
