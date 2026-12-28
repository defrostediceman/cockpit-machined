/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The keys that the keyboard of a phone does not have, above a console.  Only shown on touch screens. */

import React, { useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';
import type RFB from '@novnc/novnc/lib/rfb';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, KeyboardIcon } from '@patternfly/react-icons';

import type { TerminalState } from "cockpit-components-terminal.jsx";

import { shiftedKey, typedKeys, withControl } from './keys';

import './consoleKeys.scss';

const _ = cockpit.gettext;

const ConsoleKeys = ({ ctrl, onCtrl, onKey, children }: {
    ctrl: boolean,
    onCtrl: (on: boolean) => void,
    /* With the name that KeyboardEvent.key has for it */
    onKey: (key: string, ctrl: boolean) => void,
    children?: React.ReactNode,
}) => {
    const key = (name: string, label: React.ReactNode, title = name) =>
        <Button variant="secondary" size="sm" aria-label={title} data-key={name} onClick={() => onKey(name, ctrl)}>{label}</Button>;

    return (
        // the console keeps the focus, or the keyboard of the phone would go away
        <div className="console-keys" role="toolbar" aria-label={_("Keys")} onMouseDown={ev => ev.preventDefault()}>
            {children}
            {key("Escape", "Esc")}
            {key("Tab", "Tab")}
            <Button variant={ctrl ? "primary" : "secondary"} size="sm" data-key="Control" aria-pressed={ctrl}
                    onClick={() => onCtrl(!ctrl)}>Ctrl</Button>
            {["C", "D"].map(letter =>
                <Button key={letter} variant="secondary" size="sm" data-key={"Ctrl+" + letter}
                        onClick={() => onKey(letter.toLowerCase(), true)}>{"Ctrl+" + letter}</Button>)}
            {key("ArrowLeft", <ArrowLeftIcon />, _("Left"))}
            {key("ArrowDown", <ArrowDownIcon />, _("Down"))}
            {key("ArrowUp", <ArrowUpIcon />, _("Up"))}
            {key("ArrowRight", <ArrowRightIcon />, _("Right"))}
        </div>
    );
};

const KEYCODES: Record<string, number> = { Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, c: 67, d: 68 };

/* A key that the terminal takes for one of a keyboard.  Many a phone keeps a word to itself while it is
 * typed.  Any key, also one without a name, makes the terminal send what there is of it before the key;
 * the phone has to forget the word then, or it would be sent again.
 */
function pressKey({ terminal }: TerminalState, key = "", ctrlKey = false) {
    const input = terminal.textarea;
    input?.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode: KEYCODES[key] ?? 0, ctrlKey, cancelable: true }));
    if (input && document.activeElement == input) {
        input.blur();
        input.focus();
    }
}

export const TerminalKeys = ({ state }: { state: TerminalState }) => {
    const [ctrl, setCtrl] = useState(false);

    // Ctrl is for the next character, which comes from the keyboard of the phone
    useEffect(() => {
        if (!ctrl)
            return;
        const channel = state.channel;
        const send = channel.send;
        channel.send = data => {
            if (typeof data == "string" && data.length == 1) {
                setCtrl(false);
                data = withControl(data);
            }
            send.call(channel, data);
        };
        const input = state.terminal.textarea;
        // the terminal takes note of the character in a timeout, too
        const onInput = (ev: Event) => { if ((ev as InputEvent).isComposing) setTimeout(() => pressKey(state)); };
        input?.addEventListener("input", onInput);
        return () => {
            channel.send = send;
            input?.removeEventListener("input", onInput);
        };
    }, [ctrl, state]);

    return (
        <ConsoleKeys ctrl={ctrl} onCtrl={on => { pressKey(state); setCtrl(on) }}
                     onKey={(key, withCtrl) => { setCtrl(false); pressKey(state, key, withCtrl) }} />
    );
};

/* X11 keysyms */
const KEYSYMS: Record<string, number> = {
    Backspace: 0xff08,
    Tab: 0xff09,
    Enter: 0xff0d,
    Escape: 0xff1b,
    ArrowLeft: 0xff51,
    ArrowUp: 0xff52,
    ArrowRight: 0xff53,
    ArrowDown: 0xff54,
};
const SHIFT = 0xffe1;
const CONTROL = 0xffe3;

function keysym(key: string): number {
    const code = key.codePointAt(0) ?? 0;
    return KEYSYMS[key] ?? (code < 0x100 ? code : 0x01000000 + code);
}

/* What the text field has in it, so that there is always something to delete */
const FILLER = "_".repeat(64);

export const VncKeys = ({ rfb }: { rfb: React.RefObject<RFB | undefined> }) => {
    const [ctrl, setCtrl] = useState(false);
    const input = useRef<HTMLTextAreaElement>(null);
    const typed = useRef(FILLER);

    function press(key: string, withCtrl: boolean) {
        const modifiers = [...withCtrl ? [CONTROL] : [], ...shiftedKey(key) ? [SHIFT] : []];
        modifiers.forEach(m => rfb.current?.sendKey(m, null, true));
        rfb.current?.sendKey(keysym(key), null);
        modifiers.reverse().forEach(m => rfb.current?.sendKey(m, null, false));
        setCtrl(false);
    }

    function reset() {
        typed.current = FILLER;
        if (input.current) {
            input.current.value = FILLER;
            input.current.setSelectionRange(FILLER.length, FILLER.length);
        }
    }

    return (
        <ConsoleKeys ctrl={ctrl} onCtrl={setCtrl} onKey={press}>
            <Button variant="secondary" size="sm" icon={<KeyboardIcon />} aria-label={_("Keyboard")} data-key="keyboard"
                    onClick={() => { input.current?.focus(); reset() }} />
            {/* a phone only has its keyboard open for a text field */}
            <textarea ref={input} className="console-keys-input" aria-label={_("Text for the console")} tabIndex={-1}
                      autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false}
                      defaultValue={FILLER} onBlur={reset}
                      onChange={ev => {
                          const text = ev.target.value;
                          typedKeys(typed.current, text).forEach((key, i) => press(key, ctrl && i == 0));
                          typed.current = text;
                          if (text.length < FILLER.length / 2)
                              reset();
                      }} />
        </ConsoleKeys>
    );
};
