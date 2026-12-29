/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* A command that the page shows instead of running it */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { ClipboardCopy } from "@patternfly/react-core/dist/esm/components/ClipboardCopy";

import { withRun0 } from './util';

const _ = cockpit.gettext;

/* Some hosts have no sudo, but systemd always brings run0 */
let sudo: Promise<boolean> | undefined;
function hasSudo(): Promise<boolean> {
    sudo ??= cockpit.spawn(["sh", "-c", "command -v sudo"], { err: "ignore" }).then(() => true, () => false);
    return sudo;
}

export const Command = ({ id, children }: { id?: string, children: string }) => {
    const [known, setKnown] = useState<boolean | null>(null);
    useEffect(() => { hasSudo().then(setKnown) }, []);
    return known !== null && (
        <ClipboardCopy id={id} className="command" variant="inline-compact" isCode isBlock hoverTip={_("Copy")} clickTip={_("Copied")} copyAriaLabel={_("Copy")}>
            {known ? children : withRun0(children)}
        </ClipboardCopy>
    );
};
