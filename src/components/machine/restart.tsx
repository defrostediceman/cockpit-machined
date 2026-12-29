/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert";

import type { Machine } from '../../types';
import { appState } from '../../state';
import { errorMessage } from '../../helpers';
import { canReboot, machineReboot, vmRestartPending } from '../../machinedApi/engine';
import { RestartDialog } from '../../shared/restart.jsx';

const _ = cockpit.gettext;

/* Notifications with this id show up on the details page of the machine */
export function machineResourceId(machine: Machine): string {
    return machine.connectionName + ":" + machine.id;
}

export async function runOperation(machine: Machine, failure: string, operation: () => Promise<void>): Promise<boolean> {
    let ok = true;
    appState.setOperationInProgress(machine, true);
    try {
        await operation();
    } catch (ex) {
        ok = false;
        appState.addNotification({
            text: cockpit.format(failure, machine.name),
            detail: errorMessage(ex),
            resourceId: machineResourceId(machine),
        });
    }
    appState.setOperationInProgress(machine, false);
    // images have no change signals, and it does not hurt for the rest
    appState.refresh(machine.connectionName);
    return ok;
}

export const restartMachine = (machine: Machine) =>
    runOperation(machine, _("$0 could not be rebooted"), () => machineReboot(machine));

const canRestart = (machine: Machine) => machine.state == "running" && canReboot(machine);

/* The settings of a VM are options of QEMU, so it has to go off and start again */
export const VmRestartDialog = ({ machine } : { machine: Machine }) => {
    return (
        <RestartDialog name={machine.name} reboot
            {...canRestart(machine) && { onRestart: () => restartMachine(machine) }}>
            <p>{_("A reboot from inside the VM is not enough.")}</p>
        </RestartDialog>
    );
};

/* The same for as long as the VM runs without a change that was saved */
export const VmRestartAlert = ({ machine } : { machine: Machine }) => {
    const [pending, setPending] = useState(false);

    // each refresh of the list gives a new machine
    useEffect(() => {
        let current = true;
        vmRestartPending(machine).then(result => { if (current) setPending(result === true); });
        return () => { current = false };
    }, [machine]);

    return pending && (
        <Alert id="vm-restart-pending" className="vm-problem" variant="info" isInline title={_("Reboot required")}
               actionLinks={canRestart(machine) &&
                   <AlertActionLink id="vm-restart-now" isDisabled={appState.isOperationInProgress(machine)}
                                    onClick={() => restartMachine(machine)}>
                       {_("Reboot now")}
                   </AlertActionLink>}>
            {_("Saved changes take effect after a reboot. A reboot from inside the VM is not enough.")}
        </Alert>
    );
};
