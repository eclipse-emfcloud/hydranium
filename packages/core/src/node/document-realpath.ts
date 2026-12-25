/********************************************************************************
 * Copyright (c) 2026 CrossBreeze, EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { realpathSync } from 'node:fs';

/**
 * The `realpath` that names documents: `fs.realpathSync.native`, a single
 * `realpath(3)`, except on Windows. There the native call answers the final
 * path, so a mapped drive becomes its UNC share and a `subst` drive its
 * target, and a document would be named by a path the client never opened
 * (the workspace root keeps its drive letter). The JavaScript
 * `fs.realpathSync` keeps the drive as spelled, at the cost of an `lstat` per
 * path segment and of the case-folding the native call does.
 *
 * Comparisons of two resolved paths (the access check against the workspace
 * roots) use the native call on every platform: both sides resolve alike.
 */
export function documentRealpath(platform: NodeJS.Platform = process.platform): (path: string) => string {
   return platform === 'win32' ? realpathSync : realpathSync.native;
}
