# Vendored: proton-drive-sdk-account

This directory is an unmodified copy of `incubating/account/js` from the official
Proton Drive SDK repository:

- Repository: https://github.com/ProtonDriveApps/sdk
- Commit: `792634361d6f8c5f0f7b7bd83b28bd7ddde459a0` (2026-11-30)
- License: MIT (see `LICENSE.md`, Copyright (c) 2026 Proton AG)

The module provides Proton account login (SRP and browser "fork" login), session
refresh handling and address/key loading. Proton does not publish it to npm
("This module is not planned to be published or promoted outside of the
incubating directory"), so it is vendored here. Only tooling files
(`bun.lock`, `jest.config.js`, `eslint.config.mjs`, `tsconfig.json`, tests) were
dropped and `package.json` was trimmed to runtime metadata.

To update: copy `incubating/account/js/src/*.ts` (excluding `*.test.ts`) from a
newer SDK commit over `src/` and record the commit hash above.
