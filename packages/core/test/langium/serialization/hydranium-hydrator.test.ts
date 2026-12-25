/********************************************************************************
 * Copyright (c) 2026 EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

/**
 * The hydrator turns every object of the shape `dehydrateReference` writes back
 * into a reference the linker builds, wherever the grammar declares a
 * reference, and leaves everything else as data. Fed hand-built dehydrated
 * results without a CST, so the declared property and the shape are all that
 * decide.
 */

import { type AstNode, type ParseResult } from '@hydranium/langium';
import { describe, expect, it } from 'vitest';
import { HydraniumHydrator } from '../../../src/langium/serialization/hydranium-hydrator.js';
import { makeFakeReflection, makeNoopLanguageServices } from '../../../src/testing/index.js';

/** What the stub linker returns for a reference it built. */
interface BuiltReference {
   built: string;
}

const REFLECTION = makeFakeReflection({
   Element: { target: { referenceType: 'TypeOne' }, targets: { referenceType: 'TypeOne' }, value: {}, child: {} },
   TypeOne: { target: { referenceType: 'TypeOne' } }
});

function hydrate(value: object): Record<string, unknown> {
   const services = makeNoopLanguageServices({
      shared: { AstReflection: REFLECTION },
      parser: { Lexer: {} },
      references: {
         Linker: {
            buildReference: (_node: AstNode, property: string, _refNode: unknown, refText: string): BuiltReference => ({
               built: `${property}:${refText}`
            })
         }
      }
   });
   const result: ParseResult<object> = { value, lexerErrors: [], parserErrors: [] };
   return new HydraniumHydrator(services).hydrate(result).value as unknown as Record<string, unknown>;
}

describe('HydraniumHydrator', () => {
   it('builds a reference from a single dehydrated reference', () => {
      const root = hydrate({ $type: 'Element', target: { $refText: 'a', $refNode: {} } });
      expect(root.target).toEqual({ built: 'target:a' });
   });

   it('builds a reference from each item of a reference array', () => {
      const root = hydrate({ $type: 'Element', targets: [{ $refText: 'a' }, { $refText: 'b' }] });
      expect(root.targets).toEqual([{ built: 'targets:a' }, { built: 'targets:b' }]);
   });

   it('builds a reference inside a nested node', () => {
      const root = hydrate({ $type: 'Element', child: { $type: 'TypeOne', target: { $refText: 'a' } } });
      expect((root.child as Record<string, unknown>).target).toEqual({ built: 'target:a' });
   });

   it('keeps the same payload as data on a property the grammar does not declare a reference', () => {
      const root = hydrate({ $type: 'Element', target: { $refText: 'draft' }, value: { $refText: 'draft' } });
      expect(root.target).toEqual({ built: 'target:draft' });
      expect(root.value).toEqual({ $refText: 'draft' });
   });

   it('keeps a reference property of an unknown type as data', () => {
      const root = hydrate({ $type: 'Unknown', target: { $refText: 'a' } });
      expect(root.target).toEqual({ $refText: 'a' });
   });

   it('keeps an object with other keys as data', () => {
      const root = hydrate({ $type: 'Element', target: { $refText: 'a', other: 1 } });
      expect(root.target).toEqual({ $refText: 'a', other: 1 });
   });
});
