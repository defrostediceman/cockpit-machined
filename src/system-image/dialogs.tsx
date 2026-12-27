/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Content } from "@patternfly/react-core/dist/esm/components/Content";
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
            <ModalHeader title={_("Restart this host?")} />
            <ModalBody>
                <Stack hasGutter>
                    {action.error && <ModalError dialogError={_("The host could not be restarted")} dialogErrorDetail={action.error} />}
                    <Content component="p">{next}</Content>
                    <Content component="p">{_("All users are disconnected, and all virtual machines and containers are stopped.")}</Content>
                    {children}
                </Stack>
            </ModalBody>
            <ModalFooter>
                <Button variant="warning" id="system-image-restart-dialog-apply" isDisabled={action.inProgress} isLoading={action.inProgress}
                        onClick={() => action.run(onApply)}>
                    {_("Restart")}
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
                       : host.staged ? _("The host starts with the staged version.") : _("The host starts with the booted version again.")}>
        {host.rollbackQueued &&
            <Alert isInline variant="warning" title={_("Changes in /etc are not carried over")}>
                {_("Each version has its own /etc. The rollback version starts with its /etc as it was, without the changes made since. Data in /var and /home is shared and is not changed.")}
            </Alert>}
    </RestartDialog>
);
