/********************************************************************************
 * Copyright (c) 2026 EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { Deferred, type ResolvedMessage } from '@hydranium/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SetFieldOutcome } from '../src/data/order-flow-properties-model';
import { PropertiesForm } from '../src/properties/properties-form';
import {
   PROPERTIES_CHANGED_UNDER_DRAFT,
   PROPERTIES_PREVIOUS_WRITE_CONFLICT,
   PROPERTIES_PREVIOUS_WRITE_RAN_OUT,
   PROPERTIES_PREVIOUS_WRITE_UNAVAILABLE,
   PROPERTIES_UNSAVED,
   PROPERTIES_WRITE_FAILED,
   PROPERTIES_WRITE_RAN_OUT
} from '../src/properties/properties-messages';

/**
 * The form's failure path, driven without a DOM.
 *
 * Every vitest project here runs `environment: 'node'` by a standing decision —
 * a DOM shim would test a simulation of rendering the browser e2e already proves
 * for real. So this overrides `PropertiesForm.createElement` and returns a stub,
 * which is enough because the property under test is not what gets drawn: it is
 * that a failed write REACHES the error sink carrying the right identity. The
 * compiler already proves the call constructs a valid `ResolvedMessage`; what it
 * cannot prove is that the call happens at all.
 */

/** The element surface the form actually touches on these paths. */
interface StubElement {
   id: string;
   type: string;
   value: string;
   htmlFor: string;
   hidden: boolean;
   className: string;
   textContent: string | null;
   parentElement: StubElement | null;
   readonly dataset: Record<string, string>;
   readonly attributes: Record<string, string>;
   readonly listeners: Record<string, (() => void)[]>;
   readonly children: StubElement[];
   append(...nodes: StubElement[]): void;
   replaceChildren(...nodes: StubElement[]): void;
   remove(): void;
   setAttribute(name: string, value: string): void;
   removeAttribute(name: string): void;
   addEventListener(type: string, listener: () => void): void;
   querySelector(selector: string): StubElement | null;
   /** Fire the handlers registered for `type`, standing in for a user gesture. */
   emit(type: string): void;
}

function stubElement(): StubElement {
   const element: StubElement = {
      id: '',
      type: '',
      value: '',
      htmlFor: '',
      hidden: false,
      className: '',
      textContent: '',
      parentElement: null,
      dataset: {},
      attributes: {},
      listeners: {},
      children: [],
      append(...nodes) {
         for (const node of nodes) {
            node.parentElement = element;
         }
         element.children.push(...nodes);
      },
      replaceChildren(...nodes) {
         element.children.length = 0;
         for (const node of nodes) {
            node.parentElement = element;
         }
         element.children.push(...nodes);
      },
      remove() {
         /* nothing observes removal on these paths */
      },
      setAttribute(name, value) {
         element.attributes[name] = value;
      },
      removeAttribute(name) {
         delete element.attributes[name];
      },
      addEventListener(type, listener) {
         (element.listeners[type] ??= []).push(listener);
      },
      // Only the one selector the form uses, matched on `className` — a real
      // selector engine here would be a DOM shim by another name.
      querySelector(selector) {
         const wanted = selector.replace('.', '');
         return element.children.find(child => child.className === wanted) ?? null;
      },
      emit(type) {
         for (const listener of element.listeners[type] ?? []) {
            listener();
         }
      }
   };
   return element;
}

interface Reported {
   readonly error: unknown;
   readonly reported: ResolvedMessage;
}

/**
 * Exposes `write`, which is `protected` because nothing outside the class should
 * call it — a test subclass is the sanctioned way in, and it is also where the
 * DOM seam is stubbed.
 */
class TestableForm extends PropertiesForm {
   override write(name: string, value: string): Promise<boolean> {
      return super.write(name, value);
   }

   statusLine(): string | null {
      return this.status.textContent;
   }

   statusKind(): string | undefined {
      return this.status.dataset.kind;
   }

   unsaved(): StubElement {
      return this.unsavedNote as unknown as StubElement;
   }

   headingOf(): StubElement {
      return this.heading as unknown as StubElement;
   }

   problemsShown(): number {
      return (this.diagnosticsHost as unknown as StubElement).children.length;
   }

   /** What the field host holds: an entry per field, or the line for none. */
   fieldsShown(): number {
      return (this.fieldsHost as unknown as StubElement).children.length;
   }

   /** The wrapper drawn for `name`, so a test can read what was marked on it. */
   fieldOf(name: string): StubElement {
      const input = this.inputs.get(name) as unknown as StubElement | undefined;
      if (!input?.parentElement) {
         throw new Error(`No field drawn for '${name}'`);
      }
      return input.parentElement;
   }

   inputOf(name: string): StubElement {
      return this.fieldOf(name).children.find(child => child.id === `field-${name}`)!;
   }

   protected override createElement<K extends keyof HTMLElementTagNameMap>(): HTMLElementTagNameMap[K] {
      return stubElement() as unknown as HTMLElementTagNameMap[K];
   }
}

function makeForm(setField: (name: string, value: string) => Promise<SetFieldOutcome>): {
   form: TestableForm;
   reported: Reported[];
} {
   const reported: Reported[] = [];
   const form = new TestableForm(stubElement() as unknown as HTMLElement, {
      setField,
      reportError: (error, message) => reported.push({ error, reported: message })
   });
   return { form, reported };
}

describe('PropertiesForm unsaved note', () => {
   it('says the document is unsaved while it is dirty, and nothing once it is clean', () => {
      const { form } = makeForm(() => Promise.resolve({ status: 'applied' } as SetFieldOutcome));
      expect(form.unsaved().textContent).toBe('');

      form.setDirty(true);
      expect(form.unsaved().textContent).toBe(PROPERTIES_UNSAVED.text);

      form.setDirty(false);
      expect(form.unsaved().textContent).toBe('');
   });

   it('marks the heading for the dirty dot, with the note as its tooltip, and clears both', () => {
      const { form } = makeForm(() => Promise.resolve({ status: 'applied' } as SetFieldOutcome));
      expect(form.headingOf().attributes['data-dirty']).toBeUndefined();

      form.setDirty(true);
      expect(form.headingOf().attributes['data-dirty']).toBe('');
      expect(form.headingOf().attributes.title).toBe(PROPERTIES_UNSAVED.text);

      form.setDirty(false);
      expect(form.headingOf().attributes['data-dirty']).toBeUndefined();
      expect(form.headingOf().attributes.title).toBeUndefined();
   });

   it('is a status region that stays in the document, so a screen reader announces its text changing', () => {
      const { form } = makeForm(() => Promise.resolve({ status: 'applied' } as SetFieldOutcome));
      expect(form.unsaved().attributes.role).toBe('status');
      expect(form.unsaved().hidden).toBe(false);

      form.setDirty(true);
      form.setDirty(false);
      expect(form.unsaved().hidden).toBe(false);
   });
});

describe('PropertiesForm document switch', () => {
   it('clears the unsaved mark when it begins the next document', () => {
      const { form } = makeForm(() => Promise.resolve({ status: 'applied' } as SetFieldOutcome));
      form.setDirty(true);

      form.switchDocument();

      expect(form.headingOf().attributes['data-dirty']).toBeUndefined();
      expect(form.unsaved().textContent).toBe('');
   });

   it.each([
      [
         'conflicts',
         () => Promise.resolve({ status: 'conflict' } as SetFieldOutcome),
         PROPERTIES_PREVIOUS_WRITE_CONFLICT.code,
         undefined,
         { field: 'customerName', uri: 'file:///before.process' }
      ],
      [
         'ran out of writes',
         () => Promise.resolve({ status: 'ran-out' } as SetFieldOutcome),
         PROPERTIES_PREVIOUS_WRITE_RAN_OUT.code,
         undefined,
         { field: 'customerName', uri: 'file:///before.process' }
      ],
      [
         'is unavailable',
         () => Promise.resolve({ status: 'unavailable' } as SetFieldOutcome),
         PROPERTIES_PREVIOUS_WRITE_UNAVAILABLE.code,
         undefined,
         { field: 'customerName', uri: 'file:///before.process' }
      ],
      [
         'fails',
         () => Promise.reject(new Error('refused')),
         PROPERTIES_WRITE_FAILED.code,
         expect.any(Error),
         { field: 'customerName', uri: 'file:///before.process' }
      ]
   ])(
      'reports through the error sink, not the status line, a write of the document before that %s after the switch',
      async (_ending, settle, code, error, params) => {
         const answered = new Deferred<void>();
         const { form, reported } = makeForm(() => answered.promise.then(settle));
         form.switchDocument('file:///before.process');
         const writing = form.write('customerName', 'Ada');

         form.switchDocument('file:///next.process');
         form.report('loading');
         answered.resolve();
         await writing;

         expect(form.statusLine()).toBe('loading');
         expect(reported.map(entry => entry.reported.code)).toEqual([code]);
         expect(reported[0].reported.params).toMatchObject(params);
         expect(reported[0].error).toEqual(error);
      }
   );

   it.each(['applied', 'merged', 'unchanged'] as const)(
      'reports nothing of a write of the document before that is %s after the switch',
      async status => {
         const answered = new Deferred<void>();
         const { form, reported } = makeForm(() => answered.promise.then(() => ({ status }) as SetFieldOutcome));
         const writing = form.write('customerName', 'Ada');

         form.switchDocument();
         answered.resolve();
         await writing;

         expect(reported).toEqual([]);
      }
   );

   it('clears the fields of the document before when it switches to none while the next one loads', () => {
      const { form } = makeForm(() => Promise.resolve({ status: 'applied' } as SetFieldOutcome));
      form.setFields([{ name: 'customerName', value: 'Ada' }]);
      form.switchDocument();
      form.setLoading(true);

      form.switchDocument();
      form.setFields([]);

      expect(() => form.fieldOf('customerName')).toThrow();
      // The line for no fields, which a load still under way would hold back.
      expect(form.fieldsShown()).toBe(1);
   });

   it('clears the fields of the document before as soon as it switches', () => {
      const { form } = makeForm(() => Promise.resolve({ status: 'applied' } as SetFieldOutcome));
      form.setFields([{ name: 'customerName', value: 'Ada' }]);

      form.switchDocument();

      expect(() => form.fieldOf('customerName')).toThrow();
      expect(form.fieldsShown()).toBe(0);
   });

   it('clears the problems of the document before as soon as it switches', () => {
      const { form } = makeForm(() => Promise.resolve({ status: 'applied' } as SetFieldOutcome));
      form.setDiagnostics([{ type: 'validation-error', element: '', message: 'broken', severity: 'error' }]);

      form.switchDocument();

      expect(form.problemsShown()).toBe(0);
   });

   it('clears the loading line of the document before when it switches to none', () => {
      const { form } = makeForm(() => Promise.resolve({ status: 'applied' } as SetFieldOutcome));
      form.switchDocument();
      form.setLoading(true);
      form.report('loading');

      form.switchDocument();

      expect(form.statusLine()).toBe('');
   });

   it('writes nothing to the next document of an edit typed in the one before', () => {
      const written: string[] = [];
      const { form } = makeForm((name, value) => {
         written.push(`${name}=${value}`);
         return Promise.resolve({ status: 'applied' } as SetFieldOutcome);
      });
      form.setFields([{ name: 'customerName', value: 'Ada' }]);
      const input = form.inputOf('customerName');
      documentStub.activeElement = input;
      input.value = 'Grace';
      input.emit('input');

      form.switchDocument();
      form.setFields([{ name: 'customerName', value: 'Linus' }]);
      input.emit('change');
      documentStub.activeElement = null;

      expect(written).toEqual([]);
      expect(form.inputOf('customerName').value).toBe('Linus');
   });

   it('reports the outcome of a write that answers while the same document loads again', async () => {
      const answered = new Deferred<void>();
      const { form } = makeForm(() => answered.promise.then(() => ({ status: 'conflict' }) as SetFieldOutcome));
      const writing = form.write('customerName', 'Ada');

      form.setLoading(true);
      form.report('loading');
      answered.resolve();
      await writing;

      expect(form.statusLine()).not.toBe('loading');
   });
});

describe('PropertiesForm.write failures', () => {
   let failure: Error;

   beforeEach(() => {
      failure = new Error('the data server went away');
   });

   it('reports a failed write through the error sink with the write-failed identity', async () => {
      const { form, reported } = makeForm(() => Promise.reject(failure));

      await form.write('customerName', 'Ada');

      expect(reported).toHaveLength(1);
      expect(reported[0].error).toBe(failure);
      // On the code, not the sentence: the code is the contract and the English
      // default is a fallback that may be reworded.
      expect(reported[0].reported.code).toBe(PROPERTIES_WRITE_FAILED.code);
   });

   it('carries the field name, the document and the cause as params, which is what a translating host renders from', () => {
      // A host with a catalogue renders from `params`, not from `text`, so a
      // message that arrived with `detail` dropped would read fine in English and
      // lose the cause in every other language.
      const { form, reported } = makeForm(() => Promise.reject(failure));
      form.switchDocument('file:///a.process');

      return form.write('customerName', 'Ada').then(() => {
         expect(reported[0].reported.params).toEqual({
            field: 'customerName',
            uri: 'file:///a.process',
            detail: 'the data server went away'
         });
      });
   });

   it('also says something in the status line, so the failure is visible without a host toast', async () => {
      const { form } = makeForm(() => Promise.reject(failure));

      await form.write('customerName', 'Ada');

      expect(form.statusLine()).toBe('the data server went away');
   });

   it('says a write whose writes ran out was not saved and can be tried again, coloured as a conflict', async () => {
      const { form, reported } = makeForm(() => Promise.resolve({ status: 'ran-out' } as SetFieldOutcome));

      await form.write('customerName', 'Ada');

      expect({ status: form.statusLine(), kind: form.statusKind(), reported }).toEqual({
         status: PROPERTIES_WRITE_RAN_OUT.text,
         kind: 'conflict',
         reported: []
      });
   });

   it('reports nothing when the write succeeds', async () => {
      const { form, reported } = makeForm(() => Promise.resolve({ status: 'applied' } as SetFieldOutcome));

      await form.write('customerName', 'Ada');

      expect(reported).toEqual([]);
   });
});

/**
 * `setFields` reads `document.activeElement` to decide whether a field is being
 * typed in. One property, stubbed here rather than pulling in a DOM: the rule
 * under test is which VALUE the marker compares against, and that is decided by
 * whether the form wrote the input, not by how the element renders.
 */
const documentStub: { activeElement: unknown } = { activeElement: null };
(globalThis as unknown as { document: unknown }).document = documentStub;

describe('PropertiesForm pending marker', () => {
   const applied = (): Promise<SetFieldOutcome> => Promise.resolve({ status: 'applied' } as SetFieldOutcome);

   beforeEach(() => {
      documentStub.activeElement = null;
   });

   it('marks a field whose input no longer holds what was drawn into it', () => {
      const { form } = makeForm(applied);
      form.setFields([{ name: 'customerName', value: 'Ada' }]);
      expect(form.fieldOf('customerName').attributes['data-pending']).toBeUndefined();

      const input = form.inputOf('customerName');
      input.value = 'Grace';
      input.emit('input');

      expect(form.fieldOf('customerName').attributes['data-pending']).toBe('');
      // The note carries the instruction, so the marker itself needs no words.
      expect(form.fieldOf('customerName').querySelector('.field-hint')?.hidden).toBe(false);
   });

   it('clears the marker when the value is typed back to what was drawn', () => {
      const { form } = makeForm(applied);
      form.setFields([{ name: 'customerName', value: 'Ada' }]);
      const input = form.inputOf('customerName');

      input.value = 'Grace';
      input.emit('input');
      input.value = 'Ada';
      input.emit('input');

      expect(form.fieldOf('customerName').attributes['data-pending']).toBeUndefined();
      expect(form.fieldOf('customerName').querySelector('.field-hint')?.hidden).toBe(true);
   });

   it("leaves a field unmarked when someone ELSE's edit moves it, the reader having changed nothing", () => {
      const { form } = makeForm(applied);
      form.setFields([{ name: 'customerName', value: 'Ada' }]);

      // A foreign edit: the model moves and the field is not focused, so the
      // form redraws it. Marking here would accuse the reader of an edit they
      // did not make — which is what comparing against the MODEL rather than
      // against what was drawn would do.
      form.setFields([{ name: 'customerName', value: 'Grace' }]);

      expect(form.inputOf('customerName').value).toBe('Grace');
      expect(form.fieldOf('customerName').attributes['data-pending']).toBeUndefined();
   });

   it('leaves the FOCUSED field alone on a foreign edit, rather than marking the stale value', () => {
      const { form } = makeForm(applied);
      form.setFields([{ name: 'customerName', value: 'Ada' }]);
      const input = form.inputOf('customerName');
      documentStub.activeElement = input;

      // The form refuses to write into a focused input, so the displayed value
      // goes stale. It must not be marked for that: the reader still has not
      // typed anything.
      form.setFields([{ name: 'customerName', value: 'Grace' }]);

      expect(input.value).toBe('Ada');
      expect(form.fieldOf('customerName').attributes['data-pending']).toBeUndefined();
   });
});

describe('PropertiesForm warning on a change under a draft', () => {
   const applied = (): Promise<SetFieldOutcome> => Promise.resolve({ status: 'applied' } as SetFieldOutcome);
   const WARNING = PROPERTIES_CHANGED_UNDER_DRAFT.text.replace('{field}', 'customerName');

   beforeEach(() => {
      documentStub.activeElement = null;
   });

   function withDraft(setField = applied, fields: { name: string; value: string }[] = []): { form: TestableForm; input: StubElement } {
      const { form } = makeForm(setField);
      form.setFields([{ name: 'customerName', value: 'Ada' }, ...fields], 'changed');
      const input = form.inputOf('customerName');
      input.value = 'Grace';
      input.emit('input');
      return { form, input };
   }

   function warning(form: TestableForm, name = 'customerName'): string | undefined {
      const note = form.fieldOf(name).querySelector('.field-changed');
      return note && !note.hidden ? (note.textContent ?? '') : undefined;
   }

   it('warns on the field when another client changes it under a draft, and keeps the draft', () => {
      const { form, input } = withDraft();

      form.setFields([{ name: 'customerName', value: 'Linus' }], 'changed');

      expect({ warning: warning(form), marked: form.fieldOf('customerName').attributes['data-changed'], draft: input.value }).toEqual({
         warning: WARNING,
         marked: '',
         draft: 'Grace'
      });
   });

   it('describes the input with only the notes that show', () => {
      const { form } = makeForm(applied);
      form.setFields([{ name: 'customerName', value: 'Ada' }], 'changed');
      const input = form.inputOf('customerName');
      const described = (): string | undefined => input.attributes['aria-describedby'];
      const untouched = described();
      input.value = 'Grace';
      input.emit('input');
      const drafted = described();
      form.setFields([{ name: 'customerName', value: 'Linus' }], 'changed');
      const warned = described();
      input.value = 'Ada';
      input.emit('input');

      expect({ untouched, drafted, warned, typedBack: described() }).toEqual({
         untouched: undefined,
         drafted: 'field-customerName-hint',
         warned: 'field-customerName-hint field-customerName-changed',
         typedBack: undefined
      });
   });

   it.each(['edited', 'written'] as const)('does not warn for a change the copy calls %s', reason => {
      const { form } = withDraft();

      form.setFields([{ name: 'customerName', value: 'Linus' }], reason);

      expect(warning(form)).toBeUndefined();
   });

   it('does not warn when a changed field holds no draft, or a field with a draft keeps its value', () => {
      const { form } = withDraft(applied, [{ name: 'city', value: 'Graz' }]);

      form.setFields(
         [
            { name: 'customerName', value: 'Ada' },
            { name: 'city', value: 'Wien' }
         ],
         'changed'
      );

      expect([warning(form), warning(form, 'city')]).toEqual([undefined, undefined]);
   });

   it('does not warn when another client sets the value the draft holds, since applying it replaces nothing', () => {
      const { form } = withDraft();

      form.setFields([{ name: 'customerName', value: 'Grace' }], 'changed');

      expect(warning(form)).toBeUndefined();
   });

   it('warns when another client moves the field back to the value drawn', () => {
      const { form, input } = withDraft();
      form.setFields([{ name: 'customerName', value: 'Grace' }], 'changed');
      input.value = 'Alan';
      input.emit('input');

      form.setFields([{ name: 'customerName', value: 'Ada' }], 'changed');

      expect(warning(form)).toBe(WARNING);
   });

   it('does not warn for a draft typed after the input showed the new value', () => {
      const { form, input } = withDraft();
      form.setFields([{ name: 'customerName', value: 'Linus' }], 'changed');
      input.value = 'Linus';
      input.emit('input');

      input.value = 'Alan';
      input.emit('input');

      expect(warning(form)).toBeUndefined();
   });

   it.each([
      ['merged', 'Grace', { status: 'merged' }, undefined],
      ['failed back to the value drawn', 'Ada', { status: 'unavailable' }, undefined],
      ['lost to a conflict', 'Linus', { status: 'conflict' }, WARNING]
   ] as const)(
      'warns for its own write %s, announced as changed, only where another value replaced it',
      async (_, shown, outcome, expected) => {
         const answered = new Deferred<SetFieldOutcome>();
         const { form } = withDraft(() => {
            // As the copy does: the edit shows at once, its answer before the outcome.
            form.setFields([{ name: 'customerName', value: 'Grace' }], 'edited');
            form.setFields([{ name: 'customerName', value: shown }], 'changed');
            return answered.promise;
         });
         form.inputOf('customerName').emit('change');
         expect(warning(form)).toBe(expected);

         answered.resolve(outcome);
         await answered.promise;
         await Promise.resolve();
         expect(warning(form)).toBe(expected);
      }
   );

   it('warns for a newer draft while its earlier write of the field is out, and after that write applied', async () => {
      const answered = new Deferred<SetFieldOutcome>();
      const { form, input } = withDraft(() => {
         form.setFields([{ name: 'customerName', value: 'Grace' }], 'edited');
         return answered.promise;
      });
      input.emit('change');
      input.value = 'Alan';
      input.emit('input');

      form.setFields([{ name: 'customerName', value: 'Linus' }], 'changed');
      expect(warning(form)).toBe(WARNING);

      answered.resolve({ status: 'applied' });
      await answered.promise;
      await Promise.resolve();
      expect({ warning: warning(form), draft: input.value }).toEqual({ warning: WARNING, draft: 'Alan' });
   });

   it('warns for a newer draft once its earlier write of the field applied, when another client moved the field back to the value drawn meanwhile', async () => {
      const answered = new Deferred<SetFieldOutcome>();
      const { form, input } = withDraft(() => {
         form.setFields([{ name: 'customerName', value: 'Grace' }], 'edited');
         return answered.promise;
      });
      input.emit('change');
      input.value = 'Alan';
      input.emit('input');

      form.setFields([{ name: 'customerName', value: 'Ada' }], 'changed');
      answered.resolve({ status: 'applied' });
      await answered.promise;
      await Promise.resolve();

      expect({ warning: warning(form), draft: input.value }).toEqual({ warning: WARNING, draft: 'Alan' });
   });

   it('does not warn for a draft typed after its own write failed back to the value drawn', async () => {
      const answered = new Deferred<SetFieldOutcome>();
      const { form, input } = withDraft(() => {
         form.setFields([{ name: 'customerName', value: 'Grace' }], 'edited');
         form.setFields([{ name: 'customerName', value: 'Ada' }], 'changed');
         return answered.promise;
      });
      input.emit('change');
      answered.resolve({ status: 'unavailable' });
      await answered.promise;
      await Promise.resolve();

      input.value = 'Alan';
      input.emit('input');

      expect(warning(form)).toBeUndefined();
   });

   it("keeps warning on a field when another field's write applies", async () => {
      const { form } = withDraft(applied, [{ name: 'city', value: 'Graz' }]);
      form.setFields(
         [
            { name: 'customerName', value: 'Linus' },
            { name: 'city', value: 'Graz' }
         ],
         'changed'
      );
      const city = form.inputOf('city');
      city.value = 'Wien';

      city.emit('change');
      await Promise.resolve();
      await Promise.resolve();

      expect(warning(form)).toBe(WARNING);
   });

   it('stops warning once the draft is applied, also for a draft typed after it', async () => {
      const { form, input } = withDraft(() => {
         form.setFields([{ name: 'customerName', value: 'Grace' }], 'edited');
         return applied();
      });
      form.setFields([{ name: 'customerName', value: 'Linus' }], 'changed');

      input.emit('change');
      await Promise.resolve();
      await Promise.resolve();
      expect(warning(form)).toBeUndefined();
      input.value = 'Alan';
      input.emit('input');

      expect(warning(form)).toBeUndefined();
   });

   it('does not warn for a draft typed after a redraw that added a field showed the new value', () => {
      const { form } = makeForm(applied);
      form.setFields([{ name: 'customerName', value: 'Ada' }], 'changed');

      form.setFields(
         [
            { name: 'customerName', value: 'Linus' },
            { name: 'city', value: 'Graz' }
         ],
         'changed'
      );
      const input = form.inputOf('customerName');
      input.value = 'Grace';
      input.emit('input');

      expect(warning(form)).toBeUndefined();
   });

   it('does not warn for a draft typed after its own write, announced as changed, showed the value the server computed', async () => {
      const answered = new Deferred<SetFieldOutcome>();
      const { form, input } = withDraft(() => {
         form.setFields([{ name: 'customerName', value: 'Grace' }], 'edited');
         form.setFields([{ name: 'customerName', value: 'GRACE' }], 'changed');
         return answered.promise;
      });
      documentStub.activeElement = input;
      input.emit('change');
      answered.resolve({ status: 'merged' });
      await answered.promise;
      await Promise.resolve();
      expect(input.value).toBe('GRACE');

      input.value = 'GRACE!';
      input.emit('input');

      expect(warning(form)).toBeUndefined();
   });

   it("keeps warning when the copy's own write of another field moves the field again", () => {
      const { form } = withDraft();
      form.setFields([{ name: 'customerName', value: 'Linus' }], 'changed');

      form.setFields([{ name: 'customerName', value: 'Linus (computed)' }], 'written');

      expect(warning(form)).toBe(WARNING);
   });

   it('keeps a draft and its warning when the same change adds a field', () => {
      const { form } = withDraft();

      form.setFields(
         [
            { name: 'customerName', value: 'Linus' },
            { name: 'city', value: 'Graz' }
         ],
         'changed'
      );

      expect({
         draft: form.inputOf('customerName').value,
         pending: form.fieldOf('customerName').attributes['data-pending'],
         warning: warning(form)
      }).toEqual({
         draft: 'Grace',
         pending: '',
         warning: WARNING
      });
   });
});

describe('PropertiesForm.applyDrafts', () => {
   it.each(['added', 'removed'] as const)('keeps rebuilt inputs clean when another field is %s during a write', async change => {
      const answered = new Deferred<void>();
      const { form } = makeForm(async () => {
         await answered.promise;
         return { status: 'applied' };
      });
      const other = { name: 'other', value: 'Other' };
      form.setFields([{ name: 'name', value: 'Before' }, ...(change === 'removed' ? [other] : [])]);
      const original = form.inputOf('name');
      original.value = 'Submitted';
      const applying = form.applyDrafts();
      form.setFields([{ name: 'name', value: 'Latest' }, ...(change === 'added' ? [other] : [])]);
      expect(form.inputOf('name')).not.toBe(original);
      answered.resolve();
      expect(await applying).toBe(true);
      expect(form.inputOf('name').value).toBe('Latest');
      expect(form.hasDrafts).toBe(false);
      expect(form.fieldOf('name').attributes['data-pending']).toBeUndefined();
   });

   it('keeps a submitted draft through a rebuild when its write then conflicts', async () => {
      const answered = new Deferred<void>();
      const { form } = makeForm(async () => {
         await answered.promise;
         return { status: 'conflict' };
      });
      form.setFields([{ name: 'name', value: 'Before' }]);
      form.inputOf('name').value = 'Submitted';
      const applying = form.applyDrafts();
      form.setFields([
         { name: 'name', value: 'Theirs' },
         { name: 'other', value: 'Other' }
      ]);
      answered.resolve();
      expect(await applying).toBe(false);
      expect(form.inputOf('name').value).toBe('Submitted');
      expect(form.hasDrafts).toBe(true);
      expect(form.fieldOf('name').attributes['data-pending']).toBe('');
   });

   it('reconciles a submitted focused input after success', async () => {
      const answered = new Deferred<void>();
      const { form } = makeForm(async () => {
         await answered.promise;
         return { status: 'applied' };
      });
      form.setFields([{ name: 'name', value: 'Before' }]);
      const input = form.inputOf('name');
      documentStub.activeElement = input;
      input.value = 'Submitted';
      const writing = form.write('name', input.value);
      form.setFields([{ name: 'name', value: 'Latest' }]);
      expect(input.value).toBe('Submitted');
      answered.resolve();
      expect(await writing).toBe(true);
      expect(input.value).toBe('Latest');
      expect(documentStub.activeElement).toBe(input);
      expect(form.hasDrafts).toBe(false);
   });

   it.each(['applied', 'unchanged', 'merged'] as const)('refreshes a retained model value after a write is %s', async status => {
      const answered = new Deferred<void>();
      const { form } = makeForm(async () => {
         await answered.promise;
         return { status };
      });
      documentStub.activeElement = null;
      form.setFields([{ name: 'name', value: 'Before' }]);
      form.inputOf('name').value = 'Submitted';
      const applying = form.applyDrafts();
      form.setFields([{ name: 'name', value: 'Submitted' }]);
      form.setFields([{ name: 'name', value: 'Latest' }]);
      expect(form.inputOf('name').value).toBe('Submitted');
      answered.resolve();
      expect(await applying).toBe(true);
      expect(form.inputOf('name').value).toBe('Latest');
      expect(form.hasDrafts).toBe(false);
      expect(form.fieldOf('name').attributes['data-pending']).toBeUndefined();
   });

   it('waits for the focused draft to be applied', async () => {
      const answered = new Deferred<void>();
      const writes: string[] = [];
      const { form } = makeForm(async (_name, value) => {
         writes.push(value);
         await answered.promise;
         return { status: 'applied' };
      });
      form.setFields([{ name: 'name', value: 'Before' }]);
      form.inputOf('name').value = 'After';
      expect(form.hasDrafts).toBe(true);
      const applying = form.applyDrafts();
      expect(writes).toEqual(['After']);
      expect(form.hasDrafts).toBe(true);
      answered.resolve();
      expect(await applying).toBe(true);
      expect(form.hasDrafts).toBe(false);
      expect(form.inputOf('name').value).toBe('After');
   });

   it('keeps a refused draft unsaved', async () => {
      const { form } = makeForm(async () => ({ status: 'conflict' }));
      form.setFields([{ name: 'name', value: 'Before' }]);
      form.inputOf('name').value = 'After';
      expect(await form.applyDrafts()).toBe(false);
      expect(form.hasDrafts).toBe(true);
   });

   it.each(['conflict', 'failed'] as const)('retains an unfocused draft through a redraw when its write is %s', async status => {
      const answered = new Deferred<void>();
      const { form } = makeForm(async () => {
         await answered.promise;
         if (status === 'failed') {
            throw new Error('write refused');
         }
         return { status };
      });
      documentStub.activeElement = null;
      form.setFields([{ name: 'name', value: 'Before' }]);
      form.inputOf('name').value = 'After';
      const applying = form.applyDrafts();
      form.setFields([{ name: 'name', value: 'Latest' }]);
      answered.resolve();
      expect(await applying).toBe(false);
      expect(form.inputOf('name').value).toBe('After');
      expect(form.hasDrafts).toBe(true);
   });

   it('reports refusal even if the reader clears the draft while the write is pending', async () => {
      const answered = new Deferred<void>();
      const { form } = makeForm(async () => {
         await answered.promise;
         return { status: 'conflict' };
      });
      form.setFields([{ name: 'name', value: 'Before' }]);
      form.inputOf('name').value = 'After';
      const applying = form.applyDrafts();
      form.inputOf('name').value = 'Before';
      answered.resolve();
      expect(await applying).toBe(false);
   });

   it('does not claim a newer draft was applied with the previous one', async () => {
      const answered = new Deferred<void>();
      const { form } = makeForm(async () => {
         await answered.promise;
         return { status: 'applied' };
      });
      form.setFields([{ name: 'name', value: 'Before' }]);
      form.inputOf('name').value = 'First';
      documentStub.activeElement = form.inputOf('name');
      const applying = form.applyDrafts();
      form.inputOf('name').value = 'Second';
      form.setFields([{ name: 'name', value: 'Latest' }]);
      answered.resolve();
      expect(await applying).toBe(false);
      expect(form.inputOf('name').value).toBe('Second');
      expect(form.hasDrafts).toBe(true);
   });
});
