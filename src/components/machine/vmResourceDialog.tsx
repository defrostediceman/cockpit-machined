/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { HelperText, HelperTextItem } from "@patternfly/react-core/dist/esm/components/HelperText";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { useDialogs } from 'dialogs.jsx';

import type { Machine } from '../../types';
import { errorMessage, validCpus, validMemory } from '../../helpers';
import { vmConfigure } from '../../machinedApi/engine';

const _ = cockpit.gettext;

export const VmResourceDialog = ({ machine, what, current, onSaved } : {
    machine: Machine,
    what: "cpu" | "memory",
    /* vCPUs or bytes */
    current: number,
    onSaved: () => void,
}) => {
    const Dialogs = useDialogs();
    const cpu = what == "cpu";
    const [value, setValue] = useState(String(cpu ? current : +(current / 1024 ** 3).toFixed(3)));
    const [inProgress, setInProgress] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const problem = cpu
        ? (validCpus(value) ? null : _("Enter a whole number"))
        : (validMemory(value) ? null : _("Enter at least 0.25 GiB"));

    async function onSave() {
        setInProgress(true);
        setError(null);
        try {
            await vmConfigure(machine.name, cpu ? { cpus: +value } : { memory: Math.round(+value * 1024) });
            onSaved();
            Dialogs.close();
        } catch (ex) {
            setError(errorMessage(ex));
            setInProgress(false);
        }
    }

    // Saving cannot be stopped, and closing the dialog would only hide how it ends
    const onClose = () => {
        if (!inProgress)
            Dialogs.close();
    };

    return (
        <Modal id="vm-resource-dialog" position="top" variant="small" isOpen onClose={onClose}>
            <ModalHeader title={cockpit.format(cpu ? _("$0 CPU details") : _("$0 memory adjustment"), machine.name)} />
            <ModalBody>
                {error &&
                    <Alert variant="danger" isInline title={cpu ? _("CPU settings could not be saved") : _("Memory could not be saved")}>
                        {error}
                    </Alert>}
                {machine.running &&
                    <Alert variant="warning" isInline title={_("Changes will take effect after shutting down the VM")} />}
                <Form isHorizontal onSubmit={event => { event.preventDefault(); if (!problem && !inProgress) onSave(); }}>
                    <FormGroup label={cpu ? _("vCPUs") : _("Memory (GiB)")} fieldId="vm-resource-value">
                        <TextInput id="vm-resource-value" type="number" value={value}
                                   validated={problem ? "error" : "default"}
                                   onChange={(_ev, v) => setValue(v)} />
                        {problem && <HelperText><HelperTextItem variant="error">{problem}</HelperTextItem></HelperText>}
                    </FormGroup>
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button id="vm-resource-save" variant="primary" isLoading={inProgress}
                        isDisabled={inProgress || !!problem} onClick={onSave}>{_("Save")}</Button>
                <Button variant="link" isDisabled={inProgress} onClick={onClose}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
