/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The small dialogs of cockpit-podman, for systemd-nspawn */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { List, ListItem } from "@patternfly/react-core/dist/esm/components/List";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";

import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { useDialogs } from 'dialogs.jsx';

import type { Machine } from '../types';
import { appState } from '../state';
import { errorMessage } from '../helpers';
import { machineReboot } from '../machinedApi/engine';
import {
    type ContainerNetwork, type ContainerSettings, type DownloadSupport, type ImageVerification,
    containerDelete, containerForgetPrevious, containerGoBack, containerRename, containerRestart, containerSetNetwork, containerUpdate, hasUnit, imageDelete, imageNameFor, isUrl, listBridges, validateContainerName,
} from '../machinedApi/containers';
import { useProblemInView } from '../shared/problem';
import { RestartDialog } from '../shared/restart.jsx';
import { FixedAddressFields, NO_ADDRESS } from './FixedAddress';
import { containerState } from './state';

const _ = cockpit.gettext;

/* Run something for a container or image, and say so when it fails */
export async function runAction(failure: string, machine: Machine, action: () => Promise<void>): Promise<void> {
    appState.setOperationInProgress(machine, true);
    try {
        await action();
    } catch (ex) {
        appState.addNotification({ text: cockpit.format(failure, machine.name), detail: errorMessage(ex) });
    }
    appState.setOperationInProgress(machine, false);
    await containerState.refreshAll();
}

/* A container that has a unit, of these pages or of somebody else, restarts with it */
export const restartContainer = (container: Machine) =>
    runAction(_("Container $0 could not be restarted"), container,
              () => hasUnit(container) || container.guest ? containerRestart(container, false) : machineReboot(container));

/* Why this host cannot download images, or not all kinds of them; null when it can */
function downloadProblem(support: DownloadSupport): string | null {
    if (!support.tar) {
        return support.version
            ? cockpit.format(_("Image downloads need systemd-pull from systemd 256 or later; the host has systemd $0"), support.version)
            : _("Image downloads need systemd-pull from systemd 256 or later");
    }
    if (!support.oci) {
        return support.version
            ? cockpit.format(_("Registry images need systemd 260 or later; the host has systemd $0 and can only download tar archives"), support.version)
            : _("Registry images need systemd 260 or later, so only tar archives can be downloaded");
    }
    return null;
}

/* Why an image cannot be downloaded from an address; null when it can */
export function sourceProblem(source: string): string | null {
    if (/\s/.test(source) || source.startsWith("-"))
        return _("The address must not contain spaces or start with a dash.");
    // say now what the download would fail with later
    const { support } = containerState;
    return support && !(isUrl(source) ? support.tar : support.oci) ? downloadProblem(support) : null;
}

/* What the verification of an archive is worth; only a signature says who made it */
export function verificationHint(source: string, verify: ImageVerification): { text: string, warning: boolean } {
    if (verify == "signature")
        return { text: _("Needs a SHA256SUMS file next to the archive, signed in SHA256SUMS.gpg with a key that systemd trusts."), warning: false };
    if (source.startsWith("http://")) {
        return {
            text: verify == "checksum"
                ? _("The address is not encrypted, so the archive and its checksum can be replaced in transit. Use an https address.")
                : _("The address is not encrypted, so the archive can be replaced in transit. The download is not checked."),
            warning: true,
        };
    }
    if (verify == "checksum")
        return { text: _("Needs a SHA256SUMS file next to the archive. Detects a damaged download, not a forged archive."), warning: true };
    return { text: _("The download is not checked."), warning: true };
}

/* Another version of a container: that of its image now, or the one from before */
export const ContainerVersionModal = ({ container, image, action }: {
    container: Machine,
    image: string,
    action: "update" | "back" | "forget",
}) => {
    const Dialogs = useDialogs();
    const texts = {
        update: {
            title: _("Update $0?"),
            confirm: _("Update"),
            failure: _("Container $0 could not be updated"),
            run: () => containerUpdate(container, image),
        },
        back: {
            title: _("Go back to the previous version of $0?"),
            confirm: _("Go back"),
            failure: _("The previous version of container $0 could not be restored"),
            run: () => containerGoBack(container),
        },
        forget: {
            title: _("Delete the previous version of $0?"),
            confirm: _("Delete"),
            failure: _("The previous version of container $0 could not be deleted"),
            run: () => containerForgetPrevious(container),
        },
    }[action];
    const volumes = containerState.store.containers[container.name]?.volumes ?? [];

    return (
        <Modal isOpen id="container-version-dialog" position="top" variant="small" onClose={Dialogs.close}>
            <ModalHeader title={cockpit.format(texts.title, container.name)} {...(action == "forget" && { titleIconVariant: "warning" })} />
            <ModalBody>
                {action == "update" && <>
                    <p>{cockpit.format(_("The container is recreated from the current version of image $0. Its settings, command and environment variables stay the same."), image)}</p>
                    <Alert isInline variant="warning" title={_("Only data in volumes is carried over")}>
                        {volumes.length > 0
                            ? <List isPlain>{volumes.map(v => <ListItem key={v.containerPath}>{v.containerPath}</ListItem>)}</List>
                            : _("This container has no volumes.")}
                    </Alert>
                    <p>
                        {containerState.store.previous.includes(container.name)
                            ? _("The current version and its data are kept as the previous version. The older version kept until now is deleted.")
                            : _("The current version and its data are kept as the previous version.")}
                    </p>
                </>}
                {action == "back" &&
                    <p>{_("The container returns to the version and data from before the update. Data in volumes does not change. The current version is kept.")}</p>}
                {action == "forget" &&
                    <p>{_("The version from before the update is deleted with its data. Going back is no longer possible. The container does not change.")}</p>}
                {action != "forget" && container.running && <p>{_("The container is restarted.")}</p>}
            </ModalBody>
            <ModalFooter>
                <Button id="btn-ctr-version" variant={action == "forget" ? "danger" : "primary"}
                        onClick={() => { Dialogs.close(); runAction(texts.failure, container, texts.run) }}>
                    {texts.confirm}
                </Button>
                <Button variant="link" onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const ImagePullModal = () => {
    const Dialogs = useDialogs();
    const [source, setSource] = useState("");
    const [name, setName] = useState<string | null>(null);
    const [verify, setVerify] = useState<ImageVerification>("checksum");
    const [sourceError, setSourceError] = useState<string | null>(null);
    const [nameError, setNameError] = useState<string | null>(null);

    const imageName = name ?? imageNameFor(source);
    const support = containerState.support;
    const unsupported = support ? downloadProblem(support) : null;
    const hint = verificationHint(source.trim(), verify);

    function onDownload() {
        const from = source.trim();
        const problem = sourceProblem(from);
        if (problem) {
            setSourceError(problem);
            return;
        }
        const error = validateContainerName(imageName, appState.machines) ||
            (containerState.isDownloading(imageName) ? _("An image with this name is being downloaded.") : null);
        if (error) {
            setNameError(error);
            return;
        }
        Dialogs.close();
        containerState.pull(from, imageName, verify);
    }

    return (
        <Modal isOpen position="top" variant="medium" onClose={Dialogs.close}>
            <ModalHeader title={_("Download image")} />
            <ModalBody>
                <Form isHorizontal onSubmit={ev => { ev.preventDefault(); if (source.trim() && support?.tar !== false) onDownload(); }}>
                    {unsupported &&
                        <Alert id="pull-image-dialog-unsupported" isInline variant={support?.tar ? "info" : "warning"} title={unsupported} />}
                    <FormGroup fieldId="pull-image-dialog-source" label={_("Image")}>
                        <TextInput id="pull-image-dialog-source"
                                   value={source}
                                   placeholder="docker.io/library/alpine:latest"
                                   validated={sourceError ? "error" : "default"}
                                   onChange={(_event, value) => { setSource(value); setSourceError(null); setNameError(null) }} />
                        <FormHelper helperText={_("A registry image as host/name:tag, or the URL of a tar archive with an operating system.")}
                                    helperTextInvalid={sourceError} />
                    </FormGroup>
                    <FormGroup fieldId="pull-image-dialog-name" label={_("Name")}>
                        <TextInput id="pull-image-dialog-name"
                                   value={imageName}
                                   validated={nameError ? "error" : "default"}
                                   onChange={(_event, value) => { setName(value); setNameError(null) }} />
                        <FormHelper helperTextInvalid={nameError} />
                    </FormGroup>
                    {isUrl(source.trim()) &&
                        <FormGroup fieldId="pull-image-dialog-verify" label={_("Verification")}>
                            <FormSelect id="pull-image-dialog-verify"
                                        value={verify}
                                        onChange={(_event, value) => setVerify(value as ImageVerification)}>
                                <FormSelectOption value="signature" label={_("Signature")} />
                                <FormSelectOption value="checksum" label={_("Checksum")} />
                                <FormSelectOption value="no" label={_("None")} />
                            </FormSelect>
                            <FormHelper fieldId="pull-image-dialog-verify" helperText={hint.text}
                                        variant={hint.warning ? "warning" : "default"} />
                        </FormGroup>}
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" id="pull-image-dialog-download"
                        isDisabled={!source.trim() || support?.tar === false} onClick={onDownload}>
                    {_("Download")}
                </Button>
                <Button variant="link" className="btn-cancel" onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const ContainerDeleteModal = ({ container }: { container: Machine }) => {
    const Dialogs = useDialogs();
    const running = !!container.running;

    function onDelete() {
        Dialogs.close();
        runAction(_("Container $0 could not be deleted"), container, () => containerDelete(container));
    }

    return (
        <Modal isOpen position="top" variant="medium" onClose={Dialogs.close}>
            <ModalHeader title={cockpit.format(running ? _("Delete running container $0?") : _("Delete $0?"), container.name)}
                         titleIconVariant="warning" />
            <ModalBody>
                {running
                    ? _("The container is stopped by force and deleted with all its data. Data in volumes is kept.")
                    : _("The container is deleted with all its data. Data in volumes is kept.")}
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" className="btn-ctr-delete" id="btn-ctr-delete" onClick={onDelete}>
                    {running ? _("Force delete") : _("Delete")}
                </Button>
                <Button variant="link" onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const ContainerRenameModal = ({ container }: { container: Machine }) => {
    const Dialogs = useDialogs();
    const [name, setName] = useState(container.name);
    const [nameError, setNameError] = useState<string | null>(null);
    const [dialogError, setDialogError] = useState<string | null>(null);
    const [inProgress, setInProgress] = useState(false);

    async function onRename() {
        if (inProgress)
            return;
        const error = validateContainerName(name, appState.machines);
        if (error) {
            setNameError(error);
            return;
        }
        setInProgress(true);
        try {
            await containerRename(container, name);
            await containerState.refreshAll();
            Dialogs.close();
        } catch (ex) {
            setDialogError(errorMessage(ex));
            setInProgress(false);
        }
    }

    return (
        <Modal isOpen position="top" variant="medium" onClose={() => { if (!inProgress) Dialogs.close(); }}>
            <ModalHeader title={cockpit.format(_("Rename container $0"), container.name)} />
            <ModalBody>
                {dialogError &&
                    <ModalError dialogError={cockpit.format(_("Container $0 could not be renamed"), container.name)}
                                dialogErrorDetail={dialogError} />}
                <Form isHorizontal onSubmit={ev => { ev.preventDefault(); onRename() }}>
                    <FormGroup fieldId="rename-dialog-container-name" label={_("New name")}>
                        <TextInput id="rename-dialog-container-name"
                                   value={name}
                                   validated={nameError ? "error" : "default"}
                                   onChange={(_event, value) => { setName(value); setNameError(null) }} />
                        <FormHelper helperTextInvalid={nameError} />
                    </FormGroup>
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" className="btn-ctr-rename" id="btn-rename-dialog-container"
                        isDisabled={inProgress || !!nameError} isLoading={inProgress} onClick={onRename}>
                    {_("Rename")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const PruneUnusedImagesModal = ({ images }: { images: Machine[] }) => {
    const Dialogs = useDialogs();

    async function onPrune() {
        Dialogs.close();
        await containerState.refreshAll();
        for (const image of images) {
            // a container may have been made from it since the dialog opened
            const now = containerState.images().find(i => i.connectionName == image.connectionName && i.name == image.name);
            if (now && containerState.prunable(now))
                await runAction(_("Image $0 could not be deleted"), now, () => imageDelete(now, true));
        }
    }

    return (
        <Modal isOpen position="top" variant="medium" onClose={Dialogs.close}>
            <ModalHeader title={_("Delete unused images?")} titleIconVariant="warning" />
            <ModalBody>
                <p>{_("These images were downloaded here and are not used by any container:")}</p>
                <List>
                    {images.map(i => <ListItem key={i.connectionName + i.name}>{i.name}</ListItem>)}
                </List>
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" id="btn-img-prune" onClick={onPrune}>{_("Delete")}</Button>
                <Button variant="link" onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const ImageDeleteModal = ({ image }: { image: Machine }) => {
    const Dialogs = useDialogs();
    const usedBy = containerState.usedBy(image);
    const downloaded = image.connectionName == "system" && !!containerState.store.sources[image.name];

    function onDelete() {
        Dialogs.close();
        // a download of it was started meanwhile
        if (containerState.isDownloading(image.name))
            return;
        runAction(_("Image $0 could not be deleted"), image, () => imageDelete(image));
    }

    return (
        <Modal isOpen position="top" variant="medium" onClose={Dialogs.close}>
            <ModalHeader title={cockpit.format(_("Delete image $0?"), image.name)} titleIconVariant="warning" />
            <ModalBody>
                <p>{_("The image is deleted. New containers cannot be created from it.")}</p>
                {!downloaded &&
                    <p>{_("It was not downloaded here, so this page cannot download it again.")}</p>}
                {usedBy.length > 0 && <>
                    <p>
                        {image.image?.type == "mstack"
                            ? _("These containers use the image and continue to work:")
                            : _("These containers are copies of the image and continue to work:")}
                    </p>
                    <List>
                        {usedBy.map(c => <ListItem key={c.name}>{c.name}</ListItem>)}
                    </List>
                </>}
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" id="btn-img-delete" onClick={onDelete}>{_("Delete")}</Button>
                <Button variant="link" onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const ContainerNetworkModal = ({ container, settings }: { container: Machine, settings: ContainerSettings }) => {
    const Dialogs = useDialogs();
    const [network, setNetwork] = useState<ContainerNetwork>(settings.network);
    const oldBridge = settings.network == "veth" ? settings.bridge : null;
    const [bridge, setBridge] = useState(oldBridge);
    const [fixed, setFixed] = useState(settings.fixed ?? NO_ADDRESS);
    const [bridges, setBridges] = useState<string[]>(settings.bridge ? [settings.bridge] : []);
    const [dialogError, setDialogError] = useState<string | null>(null);
    const [inProgress, setInProgress] = useState(false);

    useEffect(() => {
        const current = settings.bridge;
        listBridges().then(found => setBridges(!current || found.includes(current) ? found : [current, ...found]), () => null);
    }, [settings.bridge]);

    useProblemInView(dialogError);

    async function onSave() {
        if (inProgress)
            return;
        const address = bridge && fixed.address.trim() ? fixed : null;
        if (network == settings.network && bridge == oldBridge && JSON.stringify(address) == JSON.stringify(settings.fixed)) {
            Dialogs.close();
            return;
        }
        setInProgress(true);
        try {
            await containerSetNetwork(container, network, network == "veth" ? bridge : null, address);
            await containerState.refreshAll();
            Dialogs.close();
            // it can have stopped since the dialog was opened
            const now = appState.current(container);
            if (now?.running)
                Dialogs.show(<RestartDialog name={now.name} onRestart={() => restartContainer(now)} />);
        } catch (ex) {
            setDialogError(errorMessage(ex));
            setInProgress(false);
        }
    }

    return (
        <Modal isOpen position="top" variant="medium" onClose={() => { if (!inProgress) Dialogs.close(); }}>
            <ModalHeader title={cockpit.format(_("Edit network of $0"), container.name)} />
            <ModalBody>
                {dialogError &&
                    <ModalError dialogError={cockpit.format(_("The network of $0 could not be changed"), container.name)}
                                dialogErrorDetail={dialogError} />}
                <Form isHorizontal onSubmit={ev => { ev.preventDefault(); onSave() }}>
                    <FormGroup fieldId="container-network-dialog-network" label={_("Network")}>
                        <FormSelect id="container-network-dialog-network"
                                    value={bridge ? "bridge:" + bridge : network}
                                    onChange={(_ev, value) => {
                                        setBridge(value.startsWith("bridge:") ? value.slice(7) : null);
                                        setNetwork(value == "host" ? "host" : "veth");
                                    }}>
                            <FormSelectOption value='veth' label={_("Private, with a link to the host")} />
                            {bridges.map(b =>
                                <FormSelectOption key={b} value={"bridge:" + b}
                                                  label={cockpit.format(_("Private, with a link to bridge $0"), b)} />)}
                            <FormSelectOption value='host' label={_("Share the network of the host")} />
                        </FormSelect>
                        {network == "host" && settings.ports.length > 0 &&
                            <FormHelper fieldId="container-network-dialog-network" variant="warning"
                                        helperText={_("The published ports of this container are removed. The network of the host does not use them.")} />}
                    </FormGroup>
                    {bridge && settings.command.length > 0 &&
                        <FixedAddressFields id="container-network-dialog" value={fixed} onChange={setFixed} />}
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" id="container-network-dialog-save"
                        isDisabled={inProgress} isLoading={inProgress} onClick={onSave}>
                    {_("Save")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
