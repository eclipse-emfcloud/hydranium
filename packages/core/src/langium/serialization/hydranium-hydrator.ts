/********************************************************************************
 * Copyright (c) 2026 EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { type AstNode, type AstReflection, DefaultHydrator, type HydrateContext, type LangiumCoreServices } from '@hydranium/langium';
import { isReferenceProperty } from './serialization-util.js';

/**
 * Restores the references Langium's `DefaultHydrator` loses when a worker
 * thread parses a document. Its `dehydrateReference` writes no `ref` key, so
 * `isReference` rejects the received object and hydration copies it as plain
 * data, which the linker never resolves. This hydrator adds the key on the
 * receiving side, so it holds whatever hydrator the worker ran. It touches a
 * value only where the grammar declares a reference, since a data property may
 * hold the same shape, and only in the shape `dehydrateReference` writes, so a
 * dehydrator that writes `ref` itself is left alone. Multi-references are not
 * covered: Langium copies them as they are, and their resolver's functions
 * make the transfer from the worker fail before this hydrator runs.
 */
export class HydraniumHydrator extends DefaultHydrator {
   protected readonly reflection: AstReflection;

   constructor(services: LangiumCoreServices) {
      super(services);
      this.reflection = services.shared.AstReflection;
   }

   protected override hydrateAstNode(node: Record<string, unknown>, context: HydrateContext): AstNode {
      const type = String(node.$type);
      for (const [name, value] of Object.entries(node)) {
         if (isReferenceProperty(this.reflection, type, name)) {
            (Array.isArray(value) ? value : [value])
               .filter(item => this.isDehydratedReference(item))
               .forEach(item => Object.assign(item, { ref: undefined }));
         }
      }
      return super.hydrateAstNode(node, context);
   }

   /** The exact shape `DefaultHydrator.dehydrateReference` writes. */
   protected isDehydratedReference(value: unknown): value is { $refText: string } {
      return (
         typeof value === 'object' &&
         value !== null &&
         typeof (value as { $refText?: unknown }).$refText === 'string' &&
         Object.keys(value).every(key => key === '$refText' || key === '$refNode')
      );
   }
}
