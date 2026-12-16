# Contributing to muser

English and Japanese are both welcome. Issue やプルリクエストは日本語でも歓迎です。

Read the [project overview](README.md) or [日本語の説明](README.ja.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). For a potential vulnerability, follow
[the private reporting instructions](SECURITY.md).

## Report a problem or suggest a feature

[Search existing issues](https://github.com/nyarurant/muser/issues) first.
Include the command or screen, what you expected and what happened.
For a feature, describe the task you want to finish and where you get stuck.
Use made-up paths and sample prompts. Keep account details, chat history,
cookies, tokens and pairing links out of public posts.

## Run from a checkout

Fork the repository, clone your fork and open PowerShell in its root.
Use Node.js 22 or newer with npm. Run the local CLI directly so you can
check your changes even if you have a global installation.

```powershell
git switch -c fix/short-description
npm ci
node ./bin/muser.js --version
npm run check
npm test
```

For a focused test, replace the filename below with the relevant test file.

```powershell
node --import ./tests/setup.mjs --test tests/account-screen-render.test.js
```

## Submit a pull request

- Keep the change focused. For a bug, add a regression test when practical.
- If a command or its output changes, update both README files where applicable.
- Open a pull request against `main`. Include the steps a reviewer can use
  to check the result, the commands you ran and any checks you skipped.
- Review the diff for local settings, logs and private data before pushing.
