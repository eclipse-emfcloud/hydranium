/********************************************************************************
 * Copyright (c) 2026 EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { IndentationAwareTokenBuilder, type IndentationTokenBuilderOptions } from '@hydranium/langium';

/**
 * One UTF-16 code unit per bucket of Chevrotain's first-character map: every
 * code below 256, one in 64 above, which also covers buckets as narrow as 64,
 * and `0xFFFF`, which the map puts in a bucket of its own.
 */
const EVERY_LINE_START: readonly number[] = (() => {
   const codes: number[] = [];
   for (let code = 0; code < 0x10000; code += code < 0x100 ? 1 : 64) {
      codes.push(code);
   }
   codes.push(0xffff);
   return codes;
})();

/**
 * Langium's `IndentationAwareTokenBuilder` with a start-character hint on its
 * INDENT and DEDENT tokens. Without one, Chevrotain cannot tell which tokens
 * may start at a character, so it turns its first-character optimization off
 * for the whole lexer mode and tries every pattern at every offset.
 *
 * A DEDENT sits in front of whatever character starts the line, so the hint
 * names every UTF-16 code unit. With an ASCII-only hint, a line at column 0
 * that starts with `ä` gets its DEDENT after its first token and is nested
 * into the previous block, with no lexer or parser error. Chevrotain reads a
 * hint by bucket, so one code per bucket gives the same lexer as all 65,536,
 * which a lexer per language would otherwise hold.
 */
export class HydraniumIndentationAwareTokenBuilder<
   Terminals extends string = string,
   KeywordName extends string = string
> extends IndentationAwareTokenBuilder<Terminals, KeywordName> {
   constructor(options?: Partial<IndentationTokenBuilderOptions<NoInfer<Terminals>, NoInfer<KeywordName>>>) {
      super(options);
      this.indentTokenType.START_CHARS_HINT = [...EVERY_LINE_START];
      this.dedentTokenType.START_CHARS_HINT = [...EVERY_LINE_START];
   }
}
