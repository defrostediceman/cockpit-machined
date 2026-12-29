/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { ModalError } from 'cockpit-components-inline-notification.jsx';

import { type HostImage, restartHost } from '../machinedApi/bootc';
import { useAction } from '../shared/action';

const _ = cockpit.gettext;

export const RestartDialog = ({ next, onApply, onDone, children }: {
    next: string, onApply: () => Promise<void>, onDone: () => void, children?: React.ReactNode
}) => {
    const action = useAction(onDone);
    return (
        <Modal id="system-image-restart-dialog" isOpen position="top" variant="medium" onClose={action.close}>
            <ModalHeader title={_("Reboot the host?")} />
            <ModalBody>
                <Stack hasGutter>
                    {action.error && <ModalError dialogError={_("The host could not be rebooted")} dialogErrorDetail={action.error} />}
                    <p>{next}</p>
                    <p>{_("This disconnects all users and stops all VMs and containers.")}</p>
                    {children}
                </Stack>
            </ModalBody>
            <ModalFooter>
                <Button variant="warning" id="system-image-restart-dialog-apply" isDisabled={action.inProgress} isLoading={action.inProgress}
                        onClick={() => action.run(onApply)}>
                    {_("Reboot now")}
                </Button>
                <Button variant="link" isDisabled={action.inProgress} onClick={action.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const BootcRestartDialog = ({ host, onDone }: { host: HostImage, onDone: () => void }) => (
    <RestartDialog onApply={() => restartHost(host)} onDone={onDone}
                   next={host.rollbackQueued
                       ? _("The host starts with the rollback version.")
                       : host.staged ? (host.staged.downloadOnly ? _("The host starts with the downloaded version.") : _("The host starts with the staged version.")) : _("The host starts with the booted version again.")}>
        {host.rollbackQueued &&
            <Alert isInline variant="warning" title={_("Changes in /etc are not carried over")}>
                {_("The rollback version has its own /etc, without the changes made since it last ran. Data in /var and /home is kept.")}
            </Alert>}
    </RestartDialog>
);
