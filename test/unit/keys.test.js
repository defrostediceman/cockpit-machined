/* The keys above a console on touch screens */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { shiftedKey, typedKeys, withControl } from '../../src/components/common/keys.ts';

describe("the keys above a console", () => {
    test("Ctrl changes letters and a few signs, and nothing else", () => {
        assert.equal(withControl("c"), "\x03");
        assert.equal(withControl("C"), "\x03");
        assert.equal(withControl("["), "\x1b");
        // the bridge cannot take a NUL byte
        for (const other of ["@", " ", "1", "é", "\r"])
            assert.equal(withControl(other), other);
    });

    test("what a phone does to the text becomes keys", () => {
        assert.deepEqual(typedKeys("__", "__a"), ["a"]);
        assert.deepEqual(typedKeys("__a", "__a\n"), ["Enter"]);
        assert.deepEqual(typedKeys("__", "_"), ["Backspace"]);
        // a word that was corrected
        assert.deepEqual(typedKeys("__teh", "__the "), ["Backspace", "Backspace", "h", "e", " "]);
        assert.deepEqual(typedKeys("__", "__😀"), ["😀"]);
    });

    test("Shift goes with what is above another key", () => {
        assert.ok(["A", "_", "?", "~"].every(shiftedKey));
        assert.ok(!["a", "-", "/", "1", "é", "Enter"].some(shiftedKey));
    });
});
