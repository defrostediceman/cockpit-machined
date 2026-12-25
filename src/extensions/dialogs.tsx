/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { List, ListItem } from "@patternfly/react-core/dist/esm/components/List";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";

import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { useDialogs } from 'dialogs.jsx';

import { errorMessage } from '../helpers';
import {
    type Duration, type Extension, type ExtensionClass, type Verification,
    OWN_NAME, downloadExtension, extensionNameFor, filesOf, maskDurations, removeExtension, turnOff, validExtensionName, validExtensionUrl,
} from '../machinedApi/extensions';

const _ = cockpit.gettext;

/* Run what a dialog is for: it closes when that worked, and says why not otherwise */
export function useAction(onDone: () => void) {
    const Dialogs = useDialogs();
    const [error, setError] = useState<string | null>(null);
    const [inProgress, setInProgress] = useState(false);

    async function run(action: () => Promise<void>) {
        setError(null);
        setInProgress(true);
        try {
            await action();
            Dialogs.close();
        } catch (ex) {
            setError(errorMessage(ex));
            setInProgress(false);
        }
        onDone();
    }

    return { error, inProgress, run, close: () => { if (!inProgress) Dialogs.close(); } };
}

const isOwn = (extension: Extension) => extension.class == "sysext" && extension.name == OWN_NAME && extension.merged;

/* Whoever turns this page off needs to know the way back */
const OwnWarning = ({ children }: { children: string }) => (
    <Alert id="extensions-own-warning" isInline variant="warning" className="extensions-dialog-alert"
           title={_("This page is part of this extension and is removed with it")}>
        {children}
    </Alert>
);

export const TurnOffDialog = ({ extension, onDone }: { extension: Extension, onDone: () => void }) => {
    const durations = maskDurations(extension);
    const [duration, setDuration] = useState<Duration>(durations[0]);
    const action = useAction(onDone);
    const mask = `${duration == "permanent" ? "/etc/extensions" : extension.class == "sysext" ? "/run/extensions" : "/run/confexts"}/${extension.name}`;

    return (
        <Modal id="extensions-off-dialog" isOpen position="top" variant="medium" onClose={action.close}>
            <ModalHeader title={cockpit.format(_("Turn off $0?"), extension.name)} />
            <ModalBody>
                {action.error && <ModalError dialogError={_("The extension could not be turned off")} dialogErrorDetail={action.error} />}
                {isOwn(extension) &&
                    <OwnWarning>
                        {cockpit.format(_("To get it back, run this on the host: $0"), `sudo rmdir ${mask} && sudo systemd-sysext refresh`)}
                    </OwnWarning>}
                <Form isHorizontal onSubmit={ev => ev.preventDefault()}>
                    <FormGroup label={_("Turn off")} isInline hasNoPaddingTop fieldId={`extensions-off-dialog-${durations[0]}`}>
                        {durations.map(d => (
                            <Radio key={d} id={`extensions-off-dialog-${d}`} name="extensions-off-dialog-duration"
                                   label={d == "permanent" ? _("Permanently") : _("Until the next boot")}
                                   isChecked={duration == d} onChange={() => setDuration(d)} />
                        ))}
                        <FormHelper helperText={cockpit.format(
                            _("Its files are removed from the system immediately, but the image is kept. Services that run from it may stop working. The empty directory $0 turns it off."), mask)} />
                    </FormGroup>
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="warning" id="extensions-off-dialog-apply" isDisabled={action.inProgress} isLoading={action.inProgress}
                        onClick={() => action.run(() => turnOff(extension, duration))}>
                    {_("Turn off")}
                </Button>
                <Button variant="link" isDisabled={action.inProgress} onClick={action.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const RemoveDialog = ({ extension, onDone }: { extension: Extension, onDone: () => void }) => {
    const action = useAction(onDone);
    return (
        <Modal id="extensions-remove-dialog" isOpen position="top" variant="medium" onClose={action.close}>
            <ModalHeader title={cockpit.format(_("Remove $0?"), extension.name)} titleIconVariant="warning" />
            <ModalBody>
                {action.error && <ModalError dialogError={_("The extension could not be removed")} dialogErrorDetail={action.error} />}
                {isOwn(extension) && <OwnWarning>{_("To get it back, the extension has to be installed again.")}</OwnWarning>}
                {_("These files are deleted, and their contents are removed from the system:")}
                <List>
                    {filesOf(extension).map(file => <ListItem key={file} className="extensions-path">{file}</ListItem>)}
                </List>
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" id="extensions-remove-dialog-apply" isDisabled={action.inProgress} isLoading={action.inProgress}
                        onClick={() => action.run(() => removeExtension(extension))}>
                    {_("Remove")}
                </Button>
                <Button variant="link" isDisabled={action.inProgress} onClick={action.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const AddDialog = ({ onDone }: { onDone: () => void }) => {
    const [url, setUrl] = useState("");
    const [name, setName] = useState<string | null>(null);
    const [extensionClass, setExtensionClass] = useState<ExtensionClass>("sysext");
    const [verify, setVerify] = useState<Verification>("signature");
    const [tried, setTried] = useState(false);
    const action = useAction(onDone);

    const source = url.trim();
    const actualName = name ?? extensionNameFor(source);
    const urlError = tried && !validExtensionUrl(source) ? _("This is not a valid image address") : null;
    const nameError = tried && !validExtensionName(actualName) ? _("This is not a valid extension name") : null;

    function onAdd() {
        setTried(true);
        if (!action.inProgress && validExtensionUrl(source) && validExtensionName(actualName))
            action.run(() => downloadExtension(source, actualName, extensionClass, verify));
    }

    return (
        <Modal id="extensions-add-dialog" isOpen position="top" variant="medium" onClose={action.close}>
            <ModalHeader title={_("Add extension")} />
            <ModalBody>
                {action.error && <ModalError dialogError={_("The extension could not be added")} dialogErrorDetail={action.error} />}
                <Form isHorizontal onSubmit={ev => { ev.preventDefault(); onAdd() }}>
                    <FormGroup fieldId="extensions-add-dialog-url" label={_("Address")}>
                        <TextInput id="extensions-add-dialog-url" value={url} placeholder="https://example.com/tools-1.0.raw"
                                   validated={urlError ? "error" : "default"} onChange={(_event, value) => setUrl(value)} />
                        <FormHelper helperText={_("A disk image, with a SHA256SUMS file next to it")} helperTextInvalid={urlError} />
                    </FormGroup>
                    <FormGroup fieldId="extensions-add-dialog-name" label={_("Name")}>
                        <TextInput id="extensions-add-dialog-name" value={actualName}
                                   validated={nameError ? "error" : "default"} onChange={(_event, value) => setName(value)} />
                        <FormHelper helperText={_("This must match the name that the image itself uses")} helperTextInvalid={nameError} />
                    </FormGroup>
                    <FormGroup fieldId="extensions-add-dialog-class" label={_("Type")}>
                        <FormSelect id="extensions-add-dialog-class" value={extensionClass}
                                    onChange={(_event, value) => setExtensionClass(value as ExtensionClass)}>
                            <FormSelectOption value="sysext" label={_("System: /usr and /opt")} />
                            <FormSelectOption value="confext" label={_("Configuration: /etc")} />
                        </FormSelect>
                        {extensionClass == "confext" &&
                            <FormHelper variant="warning" helperText={_("/etc is read-only for as long as a configuration extension is merged, unless this host keeps changes to it apart, as Mutable= in confext.conf says")} />}
                    </FormGroup>
                    <FormGroup fieldId="extensions-add-dialog-verify" label={_("Verification")}>
                        <FormSelect id="extensions-add-dialog-verify" value={verify}
                                    onChange={(_event, value) => setVerify(value as Verification)}>
                            <FormSelectOption value="signature" label={_("Signature")} />
                            <FormSelectOption value="checksum" label={_("Checksum")} />
                        </FormSelect>
                        <FormHelper variant={verify == "checksum" ? "warning" : "default"}
                                    helperText={verify == "signature"
                                        ? _("SHA256SUMS.gpg has to be signed with a key that this host trusts, in /etc/systemd/import-pubring.pgp")
                                        : _("This shows that the download is complete, not who created it. Its files become part of the system.")} />
                    </FormGroup>
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" id="extensions-add-dialog-apply" isDisabled={!source || action.inProgress} isLoading={action.inProgress}
                        onClick={onAdd}>
                    {_("Add")}
                </Button>
                <Button variant="link" isDisabled={action.inProgress} onClick={action.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
