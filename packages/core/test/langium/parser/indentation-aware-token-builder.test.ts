/********************************************************************************
 * Copyright (c) 2026 EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

/**
 * The start-character hint on INDENT and DEDENT, through Langium's own
 * indentation-aware lexer. A wrong hint misplaces a DEDENT without a lexer or
 * parser error, so these tests read the token offsets.
 */

import {
   createDefaultCoreModule,
   createDefaultSharedCoreModule,
   EmptyFileSystem,
   type Grammar,
   IndentationAwareLexer,
   inject,
   type LangiumCoreServices,
   loadGrammarFromJson
} from '@hydranium/langium';
import { describe, expect, it } from 'vitest';
import { HydraniumIndentationAwareTokenBuilder } from '../../../src/langium/parser/indentation-aware-token-builder.js';

const call = (rule: number): object => ({ $type: 'RuleCall', rule: { $ref: `#/rules@${rule}` }, arguments: [] });
const terminal = (name: string, definition: object, hidden = false): object => ({
   $type: 'TerminalRule',
   name,
   definition,
   hidden,
   fragment: false
});
const regex = (pattern: RegExp): object => ({ $type: 'RegexToken', regex: pattern.toString() });

/** `Model: (name+=ID ':' INDENT name+=ID+ DEDENT)*;` with an ASCII-only `ID`. */
function makeGrammar(): Grammar {
   const block = {
      $type: 'Group',
      cardinality: '*',
      elements: [
         { $type: 'Assignment', feature: 'name', operator: '+=', terminal: call(5) },
         { $type: 'Keyword', value: ':' },
         call(1),
         { $type: 'Assignment', feature: 'name', operator: '+=', terminal: call(5), cardinality: '+' },
         call(2)
      ]
   };
   const rules = [
      { $type: 'ParserRule', name: 'Model', definition: block, entry: true, fragment: false, parameters: [] },
      terminal('INDENT', { $type: 'CharacterRange', left: { $type: 'Keyword', value: 'synthetic:indent' } }),
      terminal('DEDENT', { $type: 'CharacterRange', left: { $type: 'Keyword', value: 'synthetic:dedent' } }),
      terminal('WS', regex(/[\t ]+/), true),
      terminal('NL', regex(/[\r\n]+/), true),
      terminal('ID', regex(/[_a-zA-Z][\w_]*/))
   ];
   return loadGrammarFromJson(
      JSON.stringify({ $type: 'Grammar', isDeclared: true, name: 'Indented', rules, imports: [], interfaces: [], types: [] })
   );
}

/** Reads which lexer modes Chevrotain runs with its first-character optimization. */
class OptimizationReadingLexer extends IndentationAwareLexer {
   get optimizedModes(): Readonly<Record<string, boolean>> {
      return (this.chevrotainLexer as unknown as { readonly canModeBeOptimized: Record<string, boolean> }).canModeBeOptimized;
   }
}

function makeLexer(): OptimizationReadingLexer {
   const shared = inject(createDefaultSharedCoreModule(EmptyFileSystem));
   const language: LangiumCoreServices = inject(createDefaultCoreModule({ shared }), {
      Grammar: () => makeGrammar(),
      LanguageMetaData: () => ({ languageId: 'indented', fileExtensions: ['.x'], caseInsensitive: false, mode: 'development' as const }),
      parser: {
         TokenBuilder: () => new HydraniumIndentationAwareTokenBuilder(),
         Lexer: (services: LangiumCoreServices) => new OptimizationReadingLexer(services)
      }
   });
   return language.parser.Lexer as OptimizationReadingLexer;
}

function dedentOffsets(lexer: OptimizationReadingLexer, text: string): number[] {
   return lexer
      .tokenize(text)
      .tokens.filter(token => token.tokenType.name === 'DEDENT')
      .map(token => token.startOffset);
}

describe('HydraniumIndentationAwareTokenBuilder', () => {
   const lexer = makeLexer();

   it('lexes with the first-character optimization and puts the DEDENT in front of a non-ASCII line start', () => {
      const text = 'a:\n    x\näpfel\n';

      const modes = Object.values(lexer.optimizedModes);
      expect(modes.length).toBeGreaterThan(0);
      expect(modes).not.toContain(false);
      expect(dedentOffsets(lexer, text)).toEqual([text.indexOf('ä')]);
   });

   // Chevrotain buckets first characters by a mapping it does not export, so
   // this fails once a bucket appears that the hint misses. Each line ends in
   // an `ID`, since the lexer skips the code unit itself, and a line without a
   // token closes no block.
   it('puts the DEDENT in front of every code unit above ASCII at column 0', () => {
      const block = 'a:\n    x\n';
      const expected: number[] = [];
      let text = '';
      for (let code = 0x80; code <= 0xffff; code++) {
         text += block;
         expected.push(text.length);
         text += `${String.fromCharCode(code)}y\n`;
      }

      const actual = dedentOffsets(lexer, text);

      // The first few misplaced, so a failure names codes rather than dumping all of them.
      const misplaced = expected.filter((offset, i) => actual[i] !== offset).slice(0, 5);
      expect(misplaced.map(offset => text.charCodeAt(offset).toString(16))).toEqual([]);
      expect(actual).toHaveLength(expected.length);
   });
});
