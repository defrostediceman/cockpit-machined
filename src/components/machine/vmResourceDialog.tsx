/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useState } from 'react';
import cockpit from 'cockpit';

import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { HelperText, HelperTextItem } from "@patternfly/react-core/dist/esm/components/HelperText";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";

import type { Machine } from '../../types';
import { validCpus, validMemory } from '../../helpers';
import { vmConfigure } from '../../machinedApi/engine';
import { ActionDialog } from './vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

export const VmResourceDialog = ({ machine, what, current, onSaved } : {
    machine: Machine,
    what: "cpu" | "memory",
    /* vCPUs or bytes */
    current: number,
    onSaved: () => void,
}) => {
    const cpu = what == "cpu";
    const [value, setValue] = useState(String(cpu ? current : +(current / 1024 ** 3).toFixed(3)));

    const problem = cpu
        ? (validCpus(value) ? null : _("Enter a whole number from 1 to 512."))
        : (validMemory(value) ? null : _("Enter a size from 0.25 to 4096 GiB."));

    return (
        <ActionDialog id="vm-resource-dialog" title={cockpit.format(cpu ? _("Edit vCPUs of $0") : _("Edit memory of $0"), machine.name)}
                      failure={cpu ? _("vCPUs could not be saved") : _("Memory could not be saved")} actionLabel={_("Save")}
                      problem={problem} restart={machine} onDone={onSaved}
                      action={() => vmConfigure(machine.name, cpu ? { cpus: +value } : { memory: Math.round(+value * 1024) })}>
            <FormGroup label={cpu ? _("vCPUs") : _("Memory (GiB)")} fieldId="vm-resource-value">
                <TextInput id="vm-resource-value" type="number" value={value}
                           validated={problem ? "error" : "default"}
                           onChange={(_ev, v) => setValue(v)} />
                {problem && <HelperText><HelperTextItem variant="error">{problem}</HelperTextItem></HelperText>}
            </FormGroup>
        </ActionDialog>
    );
};
