/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* A character as a terminal sends it with Ctrl: only letters and [ \ ] ^ _ have such a one */
export const withControl = (char: string) =>
    /^[A-Za-z[\\\]^_]$/.test(char) ? String.fromCharCode(char.toUpperCase().charCodeAt(0) & 0x1f) : char;

/* QEMU wants to be told of the Shift key that goes with a character on its (US) keyboard */
export const shiftedKey = (key: string) => /^[A-Z~!@#$%^&*()_+{}|:"<>?]$/.test(key);

/* The keys that make one text of another.  The keyboard of a phone has no
 * events for its keys, it changes the text, also of the word before.
 */
export function typedKeys(before: string, after: string): string[] {
    const old = [...before];
    const now = [...after];
    let same = 0;
    while (same < old.length && same < now.length && old[same] == now[same])
        same++;
    return [
        ...old.slice(same).map(() => "Backspace"),
        ...now.slice(same).map(c => c == "\n" ? "Enter" : c),
    ];
}
