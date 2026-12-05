// SPDX-License-Identifier: MPL-2.0 OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of the userland.run SDK; dual-licensed - see LICENSE.md.
//
// The Boa scripting loader, from @userland-run/nano/boa. boa.d.mts types the
// surface the SDK uses.
// Named re-exports, not `export *`: nanovm.mjs also imports boa.mjs lazily, so
// the bundler defers its initialization, and an `export *` re-export of it
// would read BoaRuntime before it exists.
export { BoaRuntime, BoaEngine, ScriptError, default } from "@userland-run/nano/boa";
