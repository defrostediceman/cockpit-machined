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

import { type AutoUpdate, type HostImage, restartHost, setAutoUpdate, setRollback } from '../machinedApi/bootc';
import { useAction } from '../shared/action';

const _ = cockpit.gettext;

const ConfirmDialog = ({ id, title, apply, variant = "primary", problem, onApply, onDone, children }: {
    id: string,
    title: string,
    apply: string,
    variant?: "primary" | "warning",
    problem: string,
    onApply: () => Promise<void>,
    onDone: () => void,
    children: React.ReactNode
}) => {
    const action = useAction(onDone);
    return (
        <Modal id={id} isOpen position="top" variant="medium" onClose={action.close}>
            <ModalHeader title={title} />
            <ModalBody>
                <Stack hasGutter>
                    {action.error && <ModalError dialogError={problem} dialogErrorDetail={action.error} />}
                    {children}
                </Stack>
            </ModalBody>
            <ModalFooter>
                <Button variant={variant} id={id + "-apply"} isDisabled={action.inProgress} isLoading={action.inProgress}
                        onClick={() => action.run(onApply)}>
                    {apply}
                </Button>
                <Button variant="link" isDisabled={action.inProgress} onClick={action.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

/* Every version has an /etc of its own, whichever way one goes */
const OwnEtc = () => (
    <Alert isInline variant="warning" title={_("Changes in /etc are not carried over")}>
        {_("Each version has its own /etc. The rollback version starts with its /etc as it was, without the changes made since. Data in /var and /home is shared and is not changed.")}
    </Alert>
);

export const RestartDialog = ({ next, onApply, onDone, children }: {
    next: string, onApply: () => Promise<void>, onDone: () => void, children?: React.ReactNode
}) => (
    <ConfirmDialog id="system-image-restart-dialog" variant="warning" title={_("Restart this host?")} apply={_("Restart")}
                   problem={_("The host could not be restarted")} onApply={onApply} onDone={onDone}>
        <Content component="p">{next}</Content>
        <Content component="p">{_("All users are disconnected, and all virtual machines and containers are stopped.")}</Content>
        {children}
    </ConfirmDialog>
);

export const BootcRestartDialog = ({ host, onDone }: { host: HostImage, onDone: () => void }) => (
    <RestartDialog onApply={() => restartHost(host)} onDone={onDone}
                   next={host.rollbackQueued
                       ? _("The host starts with the rollback version.")
                       : host.staged ? _("The host starts with the staged version.") : _("The host starts with the booted version again.")}>
        {host.rollbackQueued && <OwnEtc />}
    </RestartDialog>
);

export const RollbackDialog = ({ host, auto, onDone }: { host: HostImage, auto: AutoUpdate | null, onDone: () => void }) => (
    <ConfirmDialog id="system-image-rollback-dialog" title={_("Roll back to the previous version?")} apply={_("Roll back")}
                   problem={_("The host could not be rolled back")} onApply={() => setRollback(true)} onDone={onDone}>
        <Content component="p">
            {_("The rollback version starts with the next restart. The booted version is kept, so that you can return to it.")}
        </Content>
        {host.staged && <Content component="p">{_("The staged version is discarded.")}</Content>}
        {auto?.active &&
            <Content component="p">{_("Automatic updates are on and can install the newer version again.")}</Content>}
        <OwnEtc />
    </ConfirmDialog>
);

export const AutoUpdateDialog = ({ auto, onDone }: { auto: AutoUpdate, onDone: () => void }) => (
    <ConfirmDialog id="system-image-auto-dialog" variant="warning" title={_("Turn on automatic updates?")} apply={_("Turn on")}
                   problem={_("Automatic updates could not be turned on")} onApply={() => setAutoUpdate(true)} onDone={onDone}>
        <Content component="p">
            {auto.restarts
                ? _("When there is a new version, the host installs it and restarts without asking. All virtual machines and containers are stopped.")
                : _("The update service of this host has been customised. It may restart the host without asking.")}
        </Content>
    </ConfirmDialog>
);
