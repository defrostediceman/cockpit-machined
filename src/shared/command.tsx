/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* A command that the page shows instead of running it */

import React from 'react';
import cockpit from 'cockpit';

import { ClipboardCopy } from "@patternfly/react-core/dist/esm/components/ClipboardCopy";

const _ = cockpit.gettext;

export const Command = ({ id, children }: { id?: string, children: string }) => (
    <ClipboardCopy id={id} variant="inline-compact" isCode isBlock hoverTip={_("Copy")} clickTip={_("Copied")} copyAriaLabel={_("Copy")}>
        {children}
    </ClipboardCopy>
);
