/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* What the dialogs for the network and for the firewall share */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { CodeBlock, CodeBlockCode } from "@patternfly/react-core/dist/esm/components/CodeBlock";
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { FormHelper } from 'cockpit-components-form-helper.jsx';

import { errorMessage } from './util';
import type { Persistence } from './rollback';

const _ = cockpit.gettext;

export const words = (value: string) => value.split(/[\s,]+/).filter(Boolean);

/* Where a change goes: for good, or until the next boot */
export const PersistenceGroup = ({
    id, value, onChange, permanent, transient, helperText
}: {
    id: string, value: Persistence, onChange: (p: Persistence) => void, permanent: string, transient: string, helperText?: string
}) => (
    <FormGroup label={_("Keep")} isInline hasNoPaddingTop fieldId={id + "-permanent"}>
        <Radio id={id + "-permanent"} name={id} label={_("Permanently")}
               isChecked={value == "permanent"} onChange={() => onChange("permanent")} />
        <Radio id={id + "-transient"} name={id} label={_("Until the next boot")}
               isChecked={value == "transient"} onChange={() => onChange("transient")} />
        <FormHelper helperText={helperText ?? cockpit.format(
            _("Written to $0. If the change cuts the connection to this host, it is undone after 30 seconds."),
            value == "permanent" ? permanent : transient)} />
    </FormGroup>
);

/* Show text that takes a moment to get */
export const Loaded = ({ load, deps }: { load: () => Promise<string>, deps: string }) => {
    const [text, setText] = useState<string | null>(null);
    useEffect(() => {
        let gone = false;
        load().then(t => { if (!gone) setText(t); }, ex => { if (!gone) setText(errorMessage(ex)); });
        return () => { gone = true };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [deps]);
    if (text === null)
        return <EmptyStatePanel loading />;
    return <CodeBlock><CodeBlockCode>{text}</CodeBlockCode></CodeBlock>;
};
