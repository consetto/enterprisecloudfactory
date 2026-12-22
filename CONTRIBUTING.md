# Contributing to Enterprise Cloud Factory

ECF is at an early stage, and feedback is the most useful contribution right now.

## Feedback and questions

Open an [issue](https://github.com/consetto/enterprisecloudfactory/issues). Good issues to write:

- You tried to run ECF and got stuck. Say where, and what you expected.
- Something in the README or the documents is hard to understand.
- Your SAP landscape or your process does not fit what ECF assumes.
- You have an idea for a step, a check or a template.

## Code

For anything larger than a small fix, please open an issue first and describe what you want to
change. The design is still moving, and a short talk saves you work.

To work on the code:

    npm install
    npm run db:up      # PostgreSQL in a container
    npm run check      # lint, type check, unit tests, integration tests

`npm run check` has to pass before a pull request. [Working on ECF](docs/development.md) explains
the local setup, the mocked users and the other test suites.

A few rules the code follows:

- A change comes with its tests. What was not tested is said, not assumed.
- Decisions and their reasons are recorded in [requirements](docs/requirements.md) and
  [architecture](docs/architecture.md).
- No secrets in the repository, in tests or in logs.
- The core (`packages/core`) stays free of CAP and of vendor packages.

## License

By contributing you agree that your contribution is licensed under Apache-2.0, as the project is.
