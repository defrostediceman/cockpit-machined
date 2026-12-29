/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React from 'react';
import cockpit from 'cockpit';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { useDialogs } from 'dialogs.jsx';

const _ = cockpit.gettext;

/* After a change was saved that something only gets with its next start: VMs and
 * the host reboot, a container restarts.  Without "onRestart" that cannot be
 * done from here.
 */
export const RestartDialog = ({ name, reboot = false, onRestart, children } : {
    name: string,
    reboot?: boolean,
    onRestart?: () => void,
    children?: React.ReactNode,
}) => {
    const Dialogs = useDialogs();

    return (
        <Modal id="restart-dialog" position="top" variant="small" isOpen onClose={Dialogs.close}>
            <ModalHeader title={onRestart
                ? cockpit.format(reboot ? _("Reboot $0 now?") : _("Restart $0 now?"), name)
                : reboot ? _("Reboot required") : _("Restart required")} />
            <ModalBody>
                <p>{cockpit.format(reboot
                    ? _("The change is saved. It takes effect after a reboot of $0.")
                    : _("The change is saved. It takes effect after a restart of $0."), name)}</p>
                {children}
            </ModalBody>
            <ModalFooter>
                {onRestart
                    ? <>
                        <Button id="restart-dialog-now" variant="primary" onClick={() => { Dialogs.close(); onRestart() }}>
                            {reboot ? _("Reboot now") : _("Restart now")}
                        </Button>
                        <Button id="restart-dialog-later" variant="secondary" onClick={Dialogs.close}>
                            {reboot ? _("Reboot later") : _("Restart later")}
                        </Button>
                    </>
                    : <Button id="restart-dialog-later" variant="primary" onClick={Dialogs.close}>{_("Close")}</Button>}
            </ModalFooter>
        </Modal>
    );
};
