// Copyright 2020 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import sinon from 'sinon';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';

import { EmojiCompletion } from '../../../quill/emoji/completion.dom.tsx';
import type {
  EmojiCompletionOptions,
  InsertEmojiOptionsType,
} from '../../../quill/emoji/completion.dom.tsx';
import { Emoji } from '@signalapp/emoji';
import { EmojiSearch } from '@signalapp/emoji/search';

const SMILE = Emoji.assertParent('😄');
const SMILE_CAT = Emoji.assertParent('😸');

describe('emojiCompletion', () => {
  let emojiCompletion: EmojiCompletion;
  // oxlint-disable-next-line typescript/no-explicit-any
  let mockQuill: any;

  beforeEach(() => {
    mockQuill = {
      getLeaf: sinon.stub(),
      getText: sinon.stub(),
      getSelection: sinon.stub(),
      keyboard: {
        addBinding: sinon.stub(),
      },
      on: sinon.stub(),
      setSelection: sinon.stub(),
      updateContents: sinon.stub(),
    };

    const options: EmojiCompletionOptions = {
      onSelectEmoji: sinon.stub(),
      setEmojiPickerElement: sinon.stub(),
      emojiSkinToneDefault: Emoji.SkinTone.None,
    };

    emojiCompletion = new EmojiCompletion(mockQuill, options);

    // Stub rendering to avoid missing DOM until we bring in Enzyme
    emojiCompletion.render = sinon.stub();
  });

  describe('getCurrentLeafTextPartitions', () => {
    it('returns left and right text', () => {
      mockQuill.getSelection.returns({ index: 0, length: 0 });
      const blot = {
        value: () => ':smile:',
      };
      mockQuill.getLeaf.returns([blot, 2]);
      const [leftLeafText, rightLeafText] =
        emojiCompletion.getCurrentLeafTextPartitions();
      assert.equal(leftLeafText, ':s');
      assert.equal(rightLeafText, 'mile:');
    });
  });

  describe('onTextChange', () => {
    let insertEmojiStub: sinon.SinonStub<[InsertEmojiOptionsType], void>;

    beforeEach(() => {
      emojiCompletion.results = [SMILE];
      emojiCompletion.index = 5;
      insertEmojiStub = sinon
        .stub(emojiCompletion, 'insertEmoji')
        .callThrough();
    });

    afterEach(() => {
      insertEmojiStub.restore();
    });

    describe('given an emoji is not starting (no colon)', () => {
      beforeEach(() => {
        mockQuill.getSelection.returns({
          index: 3,
          length: 0,
        });

        const blot = {
          value: () => 'smi',
        };
        mockQuill.getLeaf.returns([blot, 3]);

        emojiCompletion.onTextChange();
      });

      it('does not show results', () => {
        assert.equal(emojiCompletion.results.length, 0);
      });
    });

    describe('given a colon in a string (but not an emoji)', () => {
      beforeEach(() => {
        mockQuill.getSelection.returns({
          index: 5,
          length: 0,
        });

        const blot = {
          value: () => '10:30',
        };
        mockQuill.getLeaf.returns([blot, 5]);

        emojiCompletion.onTextChange();
      });

      it('does not show results', () => {
        assert.equal(emojiCompletion.results.length, 0);
      });
    });

    describe('given an emoji is starting but does not have 2 characters', () => {
      beforeEach(() => {
        mockQuill.getSelection.returns({
          index: 2,
          length: 0,
        });

        const blot = {
          value: () => ':s',
        };
        mockQuill.getLeaf.returns([blot, 2]);

        emojiCompletion.onTextChange();
      });

      it('does not show results', () => {
        assert.equal(emojiCompletion.results.length, 0);
      });
    });

    describe('given an emoji is starting but does not match a short name', () => {
      beforeEach(() => {
        mockQuill.getSelection.returns({
          index: 4,
          length: 0,
        });

        const blot = {
          value: () => ':smy',
        };
        mockQuill.getLeaf.returns([blot, 4]);

        emojiCompletion.onTextChange();
      });

      it('does not show results', () => {
        assert.equal(emojiCompletion.results.length, 0);
      });
    });

    describe('given an emoji is starting and matches short names', () => {
      beforeEach(() => {
        mockQuill.getSelection.returns({
          index: 4,
          length: 0,
        });

        const blot = {
          value: () => ':soc',
        };
        mockQuill.getLeaf.returns([blot, 4]);

        emojiCompletion.onTextChange();
      });

      it('stores the results and renders', () => {
        assert.equal(emojiCompletion.results.length, 2);
        assert.equal((emojiCompletion.render as sinon.SinonStub).called, true);
      });
    });

    describe('given an emoji was just completed', () => {
      beforeEach(() => {
        mockQuill.getSelection.returns({
          index: 7,
          length: 0,
        });
      });

      describe('and given it matches a short name', () => {
        const text = ':smile:';

        beforeEach(() => {
          const blot = {
            value: () => text,
          };
          mockQuill.getLeaf.returns([blot, 7]);

          emojiCompletion.onTextChange();
        });

        it('inserts the emoji at the current cursor position', () => {
          const firstArgs = insertEmojiStub.args[0];
          assert.exists(firstArgs);

          const [{ emoji, index, range }] = firstArgs;

          assert.equal(emoji, SMILE);
          assert.equal(index, 0);
          assert.equal(range, 7);
        });

        it('does not show results', () => {
          assert.equal(emojiCompletion.results.length, 0);
        });
      });

      describe('and given it matches a short name inside a larger string', () => {
        const text = 'have a :smile: nice day';

        beforeEach(() => {
          const blot = {
            value: () => text,
          };
          mockQuill.getSelection.returns({
            index: 13,
            length: 0,
          });
          mockQuill.getLeaf.returns([blot, 13]);

          emojiCompletion.onTextChange();
        });

        it('inserts the emoji at the current cursor position', () => {
          const firstArgs = insertEmojiStub.args[0];
          assert.exists(firstArgs);

          const [{ emoji, index, range }] = firstArgs;

          assert.equal(emoji, SMILE);
          assert.equal(index, 7);
          assert.equal(range, 7);
        });

        it('does not show results', () => {
          assert.equal(emojiCompletion.results.length, 0);
        });

        it('sets the quill selection to the right cursor position', () => {
          const [index, range] = mockQuill.setSelection.args[0];

          assert.equal(index, 8);
          assert.equal(range, 0);
        });
      });

      describe('and given it does not match a short name', () => {
        const text = ':smyle:';

        beforeEach(() => {
          const blot = {
            value: () => text,
          };
          mockQuill.getLeaf.returns([blot, 7]);

          emojiCompletion.onTextChange();
        });

        it('does not show results', () => {
          assert.equal(emojiCompletion.results.length, 0);
        });
      });
    });

    describe('given an emoji was just completed from inside the colons', () => {
      const validEmoji = ':smile:';
      const invalidEmoji = ':smyle:';
      const middleCursorIndex = validEmoji.length - 3;

      beforeEach(() => {
        mockQuill.getSelection.returns({
          index: middleCursorIndex,
          length: 0,
        });
      });

      describe('and given it matches a short name', () => {
        beforeEach(() => {
          const blot = {
            value: () => validEmoji,
          };
          mockQuill.getLeaf.returns([blot, middleCursorIndex]);

          emojiCompletion.onTextChange();
        });

        it('inserts the emoji at the current cursor position', () => {
          const firstArgs = insertEmojiStub.args[0];
          assert.exists(firstArgs);

          const [{ emoji, index, range }] = firstArgs;

          assert.equal(emoji, SMILE);
          assert.equal(index, 0);
          assert.equal(range, validEmoji.length);
        });

        it('does not show results', () => {
          assert.equal(emojiCompletion.results.length, 0);
        });
      });

      describe('and given it does not match a short name', () => {
        beforeEach(() => {
          const blot = {
            value: () => invalidEmoji,
          };
          mockQuill.getLeaf.returns([blot, middleCursorIndex]);

          emojiCompletion.onTextChange();
        });

        it('does not show results', () => {
          assert.equal(emojiCompletion.results.length, 0);
        });
      });
    });

    describe('given a completeable emoji and colon was just pressed', () => {
      beforeEach(() => {
        mockQuill.getSelection.returns({
          index: 6,
          length: 0,
        });
      });

      describe('and given it matches a short name', () => {
        const text = ':smile';

        beforeEach(() => {
          const blot = {
            value: () => text,
          };
          mockQuill.getLeaf.returns([blot, 6]);

          emojiCompletion.onTextChange(true);
        });

        it('inserts the emoji at the current cursor position', () => {
          const firstArgs = insertEmojiStub.args[0];
          assert.exists(firstArgs);

          const [{ emoji, index, range }] = firstArgs;

          assert.equal(emoji, SMILE);
          assert.equal(index, 0);
          assert.equal(range, 6);
        });

        it('does not show results', () => {
          assert.equal(emojiCompletion.results.length, 0);
        });
      });
    });
  });

  // WEB-FORK: emoji search ranking and the scrolling suggestions
  describe('onTextChange with suggestions shown', () => {
    let insertEmojiStub: sinon.SinonStub<[InsertEmojiOptionsType], void>;

    beforeEach(() => {
      insertEmojiStub = sinon.stub(emojiCompletion, 'insertEmoji');
    });

    afterEach(() => {
      insertEmojiStub.restore();
    });

    function type(text: string, justPressedColon: boolean) {
      mockQuill.getSelection.returns({ index: text.length, length: 0 });
      mockQuill.getLeaf.returns([{ value: () => text }, text.length]);
      return emojiCompletion.onTextChange(justPressedColon);
    }

    it('shows up to 50 suggestions', () => {
      type(':face', false);
      assert.equal(emojiCompletion.results.length, 50);
      assert.equal(emojiCompletion.resultsQuery, 'face');
    });

    it('a colon inserts the highlighted suggestion', () => {
      type(':smil', false);
      assert.isAbove(emojiCompletion.results.length, 1);
      emojiCompletion.index = 1;
      const highlighted = emojiCompletion.results[1];

      assert.isFalse(type(':smil', true));

      const firstArgs = insertEmojiStub.args[0];
      assert.exists(firstArgs);
      const [{ emoji, index, range, justPressedColon, query }] = firstArgs;
      assert.equal(emoji, highlighted);
      assert.equal(index, 0);
      assert.equal(range, 5);
      assert.isTrue(justPressedColon);
      assert.equal(query, 'smil');
    });

    it('a colon after an exact name inserts that emoji', () => {
      emojiCompletion.results = [SMILE_CAT, SMILE];
      emojiCompletion.resultsQuery = 'smile';
      emojiCompletion.index = 0;

      assert.isFalse(type(':smile', true));

      const firstArgs = insertEmojiStub.args[0];
      assert.exists(firstArgs);
      const [{ emoji, range }] = firstArgs;
      assert.equal(emoji, SMILE);
      assert.equal(range, 6);
    });

    it('a colon typed faster than the suggestions inserts the best one for the text', () => {
      emojiCompletion.results = [SMILE_CAT];
      emojiCompletion.resultsQuery = 'sm';
      emojiCompletion.index = 0;

      assert.isFalse(type(':soc', true));

      const firstArgs = insertEmojiStub.args[0];
      assert.exists(firstArgs);
      const [{ emoji }] = firstArgs;
      assert.equal(emoji, EmojiSearch.search('soc', 1)[0]);
    });

    it('a colon without suggestions shown is just a colon', () => {
      emojiCompletion.results = [];

      assert.isTrue(type(':smil', true));
      assert.isFalse(insertEmojiStub.called);
    });

    it('a colon the key binding did not see picks the highlighted suggestion', () => {
      // Keyboard layouts where it isn't Shift+;: the colon is in the text
      type(':smil', false);
      emojiCompletion.index = 1;
      const highlighted = emojiCompletion.results[1];

      type(':smil:', false);

      const firstArgs = insertEmojiStub.args[0];
      assert.exists(firstArgs);
      const [{ emoji, index, range, justPressedColon, query }] = firstArgs;
      assert.equal(emoji, highlighted);
      assert.equal(index, 0);
      assert.equal(range, 6);
      assert.isFalse(justPressedColon);
      assert.equal(query, 'smil');
    });

    it('a colon the key binding did not see, typed faster than the suggestions, picks the best one for the text', () => {
      type(':sm', false);
      assert.isAbove(emojiCompletion.results.length, 0);

      type(':smil:', false);

      const firstArgs = insertEmojiStub.args[0];
      assert.exists(firstArgs);
      const [{ emoji, range }] = firstArgs;
      assert.equal(emoji, EmojiSearch.search('smil', 1)[0]);
      assert.equal(range, 6);
    });

    it('pasted :text: is replaced only if it is an exact name', () => {
      type(':face', false);
      assert.isAbove(emojiCompletion.results.length, 0);

      assert.isTrue(type(':smil:', false));
      assert.isFalse(insertEmojiStub.called);
      assert.equal(emojiCompletion.results.length, 0);
    });
  });

  describe('onSelectionChange', () => {
    beforeEach(() => {
      emojiCompletion.results = [SMILE, SMILE_CAT];
      emojiCompletion.index = 1;
    });

    it('keeps the suggestions while typing moves the caret', () => {
      emojiCompletion.onSelectionChange(
        { index: 5, length: 0 },
        { index: 4, length: 0 }
      );
      emojiCompletion.onSelectionChange(
        { index: 4, length: 0 },
        { index: 5, length: 0 }
      );
      assert.equal(emojiCompletion.results.length, 2);
      assert.equal(emojiCompletion.index, 1);
    });

    it('closes them when the caret moves elsewhere', () => {
      emojiCompletion.onSelectionChange(
        { index: 12, length: 0 },
        { index: 4, length: 0 }
      );
      assert.equal(emojiCompletion.results.length, 0);
    });

    it('closes them for a selection', () => {
      emojiCompletion.onSelectionChange(
        { index: 2, length: 3 },
        { index: 4, length: 0 }
      );
      assert.equal(emojiCompletion.results.length, 0);
    });

    it('closes them when the composer loses focus', () => {
      emojiCompletion.onSelectionChange(null);
      assert.equal(emojiCompletion.results.length, 0);
    });
  });

  describe('render', () => {
    let container: HTMLDivElement;
    let style: HTMLStyleElement;
    let root: Root;

    beforeEach(() => {
      container = document.body.appendChild(document.createElement('div'));
      // Layout of the app's stylesheet that matters here
      style = document.head.appendChild(document.createElement('style'));
      style.textContent = `
        .module-composition-input__suggestions { overflow: hidden; }
        .module-composition-input__suggestions--scroller {
          max-height: 300px;
          overflow-y: auto;
        }
        .module-composition-input__suggestions__row {
          display: flex;
          height: 34px;
          width: 100%;
        }
      `;
      root = createRoot(container);
      emojiCompletion.options.setEmojiPickerElement = element => {
        flushSync(() => root.render(element));
      };
      emojiCompletion.render = EmojiCompletion.prototype.render;
    });

    afterEach(() => {
      flushSync(() => root.unmount());
      container.remove();
      style.remove();
    });

    function getList(): HTMLElement {
      const list = document.querySelector<HTMLElement>('[role="listbox"]');
      assert.exists(list);
      return list;
    }

    function isSelectedRowVisible(): boolean {
      const list = getList();
      const row = list.querySelector('[aria-selected="true"]');
      assert.exists(row);
      const rowRect = (row as HTMLElement).getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      return rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom;
    }

    it('shows the rows as before, in a list that scrolls', () => {
      emojiCompletion.results = EmojiSearch.search('face', 50);
      emojiCompletion.index = 0;
      emojiCompletion.render();

      const list = getList();
      assert.isTrue(
        list.classList.contains('module-composition-input__suggestions')
      );
      assert.isTrue(
        list.classList.contains(
          'module-composition-input__suggestions--scroller'
        )
      );
      const rows = list.querySelectorAll(
        '.module-composition-input__suggestions__row'
      );
      assert.equal(rows.length, 50);
      const [first] = emojiCompletion.results;
      assert.exists(first);
      assert.equal(
        rows[0]?.querySelector(
          '.module-composition-input__suggestions__row__short-name'
        )?.textContent,
        `:${Emoji.getCompletionLabel(first)}:`
      );
      assert.isAbove(list.scrollHeight, list.clientHeight);
    });

    it('arrow keys keep the selected row in view', () => {
      emojiCompletion.results = EmojiSearch.search('face', 50);
      emojiCompletion.index = 0;
      emojiCompletion.render();
      const list = getList();
      assert.equal(list.scrollTop, 0);

      emojiCompletion.changeIndex(-1);
      assert.equal(emojiCompletion.index, 49);
      assert.isAbove(list.scrollTop, 0);
      assert.isTrue(isSelectedRowVisible());

      emojiCompletion.changeIndex(1);
      assert.equal(emojiCompletion.index, 0);
      assert.equal(list.scrollTop, 0);
      assert.isTrue(isSelectedRowVisible());

      for (let i = 0; i < 12; i += 1) {
        emojiCompletion.changeIndex(1);
        assert.isTrue(isSelectedRowVisible(), `row ${i + 1}`);
      }
      assert.isAbove(list.scrollTop, 0);
    });
  });

  describe('completeEmoji', () => {
    let insertEmojiStub: sinon.SinonStub<[InsertEmojiOptionsType], void>;

    beforeEach(() => {
      emojiCompletion.results = [SMILE, SMILE_CAT];
      emojiCompletion.index = 1;
      insertEmojiStub = sinon.stub(emojiCompletion, 'insertEmoji');
    });

    describe('given a valid token', () => {
      const text = ':smi';
      const index = text.length;

      beforeEach(() => {
        mockQuill.getSelection.returns({
          index,
          length: 0,
        });

        const blot = {
          value: () => text,
        };
        mockQuill.getLeaf.returns([blot, index]);

        emojiCompletion.completeEmoji();
      });

      it('inserts the currently selected emoji at the current cursor position', () => {
        const firstArgs = insertEmojiStub.args[0];
        assert.exists(firstArgs);

        const [{ emoji, index: insertIndex, range }] = firstArgs;

        assert.equal(emoji, SMILE_CAT);
        assert.equal(insertIndex, 0);
        assert.equal(range, text.length);
      });
    });

    describe('given a valid token is not present', () => {
      const text = 'smi';
      const index = text.length;

      beforeEach(() => {
        mockQuill.getSelection.returns({
          index,
          length: 0,
        });

        const blot = {
          value: () => text,
        };
        mockQuill.getLeaf.returns([blot, index]);

        emojiCompletion.completeEmoji();
      });

      it('does not insert anything', () => {
        assert.equal(insertEmojiStub.called, false);
      });
    });
  });
});
