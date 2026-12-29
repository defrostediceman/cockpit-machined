/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* What the dialogs for the network and for the firewall share */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { CodeBlock, CodeBlockCode } from "@patternfly/react-core/dist/esm/components/CodeBlock";
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { FormHelper } from 'cockpit-components-form-helper.jsx';

import { errorMessage } from './util';
import type { Persistence } from './rollback';

const _ = cockpit.gettext;

export const words = (value: string) => value.split(/[\s,]+/).filter(Boolean);

/* Where a change goes: for good, or until the next reboot */
export const KeepGroup = ({ id, value, onChange, helperText }: {
    id: string, value: Persistence, onChange: (p: Persistence) => void, helperText: string
}) => (
    <FormGroup label={_("Keep")} role="radiogroup" hasNoPaddingTop fieldId={id}>
        <Flex columnGap={{ default: 'columnGapLg' }}>
            <Radio id={id + "-permanent"} name={id} label={_("Permanently")}
                   isChecked={value == "permanent"} onChange={() => onChange("permanent")} />
            <Radio id={id + "-transient"} name={id} label={_("Until the next reboot")}
                   isChecked={value == "transient"} onChange={() => onChange("transient")} />
        </Flex>
        <FormHelper helperText={helperText} />
    </FormGroup>
);

/* Show text that takes a moment to get */
export const Loaded = ({ load, deps }: { load: () => Promise<string>, deps: string }) => {
    const [text, setText] = useState<string | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    useEffect(() => {
        let gone = false;
        load().then(t => { if (!gone) { setProblem(null); setText(t) } }, ex => { if (!gone) setProblem(errorMessage(ex)); });
        return () => { gone = true };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [deps]);
    if (problem !== null)
        return <Alert variant="warning" isInline isPlain title={_("This could not be read")}>{problem}</Alert>;
    if (text === null)
        return <EmptyStatePanel loading />;
    return <CodeBlock><CodeBlockCode>{text}</CodeBlockCode></CodeBlock>;
};
