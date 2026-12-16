/********************************************************************************
 * Copyright (c) 2026 EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

/**
 * A document a worker thread parses reaches the main thread dehydrated,
 * structurally cloned as `postMessage` does, and hydrated again. Its references
 * must still link afterwards, as they do for a document parsed in place.
 */

import { AstUtils, URI } from '@hydranium/langium';
import { describe, expect, it } from 'vitest';
import { type DomainModel, isField } from '../src/language-server/ast.js';
import { makeServices } from './order-flow-harness.js';

const DOMAIN_SOURCE = `entity Order {
   status: OrderStatus
}

enum OrderStatus { NEW, PAID }
`;

describe('worker-parsed documents', () => {
   it('link the references a worker parse returned', async () => {
      const harness = makeServices();
      const { Hydrator } = harness.domain.serializer;
      const parsed = harness.domain.parser.LangiumParser.parse<DomainModel>(DOMAIN_SOURCE);
      const hydrated = Hydrator.hydrate<DomainModel>(structuredClone(Hydrator.dehydrate(parsed)));

      const document = harness.shared.workspace.LangiumDocumentFactory.fromModel(hydrated.value, URI.parse('file:///worker.domain'));
      harness.shared.workspace.LangiumDocuments.addDocument(document);
      await harness.shared.workspace.DocumentBuilder.build([document]);

      const field = AstUtils.streamAst(document.parseResult.value).find(isField);
      expect(field?.type.declared.ref?.name).toBe('OrderStatus');
   });
});
