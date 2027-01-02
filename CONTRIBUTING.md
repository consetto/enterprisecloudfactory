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

## Versions

ECF uses [semantic versions](https://semver.org). Before 1.0 a minor version (0.9 to 0.10) may
change the template format, the configuration, the database and the interfaces; its release notes
say what to do. A patch version (0.9.0 to 0.9.1) holds fixes only. From 1.0 on, such a change needs
a new major version. What each version has to hold is in the [requirements](docs/requirements.md).

A new dependency needs a licence that fits Apache-2.0, such as MIT, BSD, ISC or Apache-2.0. The
packages of SAP (`@sap/cds` and those with it, `@sap/xssec`) come under SAP's own licences; they
are installed from npm and are not part of this repository.

## License

By contributing you agree that your contribution is licensed under Apache-2.0, as the project is.
