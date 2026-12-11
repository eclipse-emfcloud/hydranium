/********************************************************************************
 * Copyright (c) 2026 CrossBreeze, EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { realpathSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { documentRealpath } from '../../src/node/document-realpath.js';

describe('documentRealpath', () => {
   it('keeps the drive of a document on Windows, where the native call turns a mapped drive into its share', () => {
      expect(documentRealpath('win32')).toBe(realpathSync);
   });

   it.each(['linux', 'darwin'] as const)('makes a single realpath(3) on %s', platform => {
      expect(documentRealpath(platform)).toBe(realpathSync.native);
   });
});
