/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { HelperText, HelperTextItem } from "@patternfly/react-core/dist/esm/components/HelperText";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { FileAutoComplete } from "cockpit-components-file-autocomplete";
import { useDialogs } from 'dialogs.jsx';

import type { Machine } from '../../types';
import { errorMessage, validDisk } from '../../helpers';
import {
    type ExtraDisk, type VmNetwork,
    listBridges, networkdActive, vmAddDisk, vmConfigure, vmOwnsDisk, vmRemoveDisk,
} from '../../machinedApi/engine';
import { vmGrowDisk } from '../../machinedApi/vmstorage';

const _ = cockpit.gettext;

const AfterShutdown = ({ machine } : { machine: Machine }) => machine.running &&
    <Alert variant="warning" isInline title={_("Changes will take effect after shutting down the VM")} />;

/* A dialog with one action, which closes when that worked */
export const ActionDialog = ({ id, title, failure, action, actionLabel, danger, problem, onDone, children } : {
    id: string,
    title: string,
    failure: string,
    action: () => Promise<void>,
    actionLabel: string,
    danger?: boolean,
    problem?: string | null,
    onDone: () => void,
    children: React.ReactNode,
}) => {
    const Dialogs = useDialogs();
    const [inProgress, setInProgress] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function onAction() {
        setInProgress(true);
        setError(null);
        try {
            await action();
            onDone();
            Dialogs.close();
        } catch (ex) {
            setError(errorMessage(ex));
            setInProgress(false);
            // a part of it might be done
            onDone();
        }
    }

    // The action cannot be stopped, and closing the dialog would only hide how it ends
    const onClose = () => {
        if (!inProgress)
            Dialogs.close();
    };

    return (
        <Modal id={id} position="top" variant="small" isOpen onClose={onClose}>
            <ModalHeader title={title} />
            <ModalBody>
                {error && <Alert variant="danger" isInline title={failure}>{error}</Alert>}
                <Form isHorizontal onSubmit={event => { event.preventDefault(); if (!problem && !inProgress) onAction(); }}>
                    {children}
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button id={id + "-apply"} variant={danger ? "danger" : "primary"} isLoading={inProgress}
                        isDisabled={inProgress || !!problem} onClick={onAction}>{actionLabel}</Button>
                <Button variant="link" isDisabled={inProgress} onClick={onClose}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const AddDiskDialog = ({ machine, onDone } : { machine: Machine, onDone: () => void }) => {
    const [mode, setMode] = useState<"new" | "existing">("new");
    const [size, setSize] = useState("10");
    const [path, setPath] = useState("");

    const problem = mode == "new"
        ? (validDisk(size) ? null : _("Enter a size of at least 1 GiB"))
        : (path ? null : _("Enter the path of a disk image or block device"));

    return (
        <ActionDialog id="vm-add-disk-dialog" title={cockpit.format(_("Add disk to $0"), machine.name)}
                      failure={_("Disk could not be added")} actionLabel={_("Add")} problem={problem} onDone={onDone}
                      action={() => vmAddDisk(machine.name, mode == "new" ? { size: Math.round(+size * 1024) } : { path })}>
            <AfterShutdown machine={machine} />
            <FormGroup label={_("Source")} role="radiogroup" isInline hasNoPaddingTop>
                <Radio id="vm-disk-new" name="vm-disk-source" label={_("Create new")}
                       isChecked={mode == "new"} onChange={() => setMode("new")} />
                <Radio id="vm-disk-existing" name="vm-disk-source" label={_("Use existing")}
                       isChecked={mode == "existing"} onChange={() => setMode("existing")} />
            </FormGroup>
            {mode == "new"
                ? <FormGroup label={_("Size (GiB)")} fieldId="vm-disk-size">
                    <TextInput id="vm-disk-size" type="number" value={size}
                               validated={problem ? "error" : "default"} onChange={(_ev, v) => setSize(v)} />
                    {problem && <HelperText><HelperTextItem variant="error">{problem}</HelperTextItem></HelperText>}
                </FormGroup>
                : <FormGroup label={_("Disk image")} fieldId="vm-disk-path">
                    <FileAutoComplete id="vm-disk-path" superuser="try" onlyDirectories={false}
                                      placeholder={_("Raw or qcow2 image, or block device, on the host")}
                                      onChange={value => setPath(value ?? "")} />
                </FormGroup>}
        </ActionDialog>
    );
};

/* "size" is in bytes */
export const GrowDiskDialog = ({ machine, path, size, onDone } : { machine: Machine, path: string, size: number, onDone: () => void }) => {
    const current = size / 1024 ** 3;
    const [value, setValue] = useState(String(Math.ceil(current) + 10));
    const problem = Number.isFinite(+value) && +value > current ? null : _("Enter a size larger than the current one");

    return (
        <ActionDialog id="vm-grow-disk-dialog" title={cockpit.format(_("Grow disk of $0"), machine.name)}
                      failure={_("Disk could not be made larger")} actionLabel={_("Grow")} problem={problem} onDone={onDone}
                      action={() => vmGrowDisk(machine.name, path, Math.round(+value * 1024) * 1024 ** 2)}>
            <FormGroup label={_("Source")} hasNoPaddingTop>{path}</FormGroup>
            <FormGroup label={_("Current size")} hasNoPaddingTop>{cockpit.format_bytes(size, { base2: true })}</FormGroup>
            <FormGroup label={_("New size (GiB)")} fieldId="vm-grow-disk-size">
                <TextInput id="vm-grow-disk-size" type="number" value={value}
                           validated={problem ? "error" : "default"} onChange={(_ev, v) => setValue(v)} />
                <HelperText>
                    <HelperTextItem variant={problem ? "error" : "default"}>
                        {problem ?? _("A disk cannot be made smaller again. Many cloud images use the new space at the next start; otherwise, extend the partition and file system in the virtual machine.")}
                    </HelperTextItem>
                </HelperText>
            </FormGroup>
        </ActionDialog>
    );
};

export const RemoveDiskDialog = ({ machine, disk, onDone } : { machine: Machine, disk: ExtraDisk, onDone: () => void }) => {
    const owned = vmOwnsDisk(machine.name, disk);
    const [deleteFile, setDeleteFile] = useState(false);

    return (
        <ActionDialog id="vm-remove-disk-dialog" title={cockpit.format(_("Remove disk from $0?"), machine.name)}
                      failure={_("Disk could not be removed")} actionLabel={_("Remove")} danger onDone={onDone}
                      action={() => vmRemoveDisk(machine.name, disk, deleteFile)}>
            <AfterShutdown machine={machine} />
            <FormGroup label={_("Source")} hasNoPaddingTop>
                <span id="vm-remove-disk-path">{disk.path}</span>
            </FormGroup>
            {owned && !machine.running &&
                <Checkbox id="vm-remove-disk-delete" label={_("Delete the disk image and its data")}
                          isChecked={deleteFile} onChange={(_ev, checked) => setDeleteFile(checked)} />}
        </ActionDialog>
    );
};

/* Functions, as the translations are loaded after the code of the page */
export const networkLabels = (): Record<VmNetwork, string> => ({
    tap: _("Tap interface on the host"),
    user: _("User mode (NAT by QEMU)"),
    none: _("None"),
});

export const networkHelp = (): Record<VmNetwork, string> => ({
    tap: _("systemd-networkd sets up the interface by its rules for virtual machines: by default with an address, DHCP and NAT, and the VM is reachable from the host. If those rules do not manage the interfaces of virtual machines, the VM has no network."),
    user: _("Outgoing connections only, made by the host itself: needs nothing on the host, but the VM can reach whatever the host can."),
    none: _("No network interface."),
});

export const bridgeLabel = (bridge: string) => cockpit.format(_("Bridge $0"), bridge);

export const bridgeHelp = () =>
    _("The VM is connected to a bridge of the host. If a physical interface is a port of the bridge, the VM is on that network. Bridges are created on the Networking page.");

export const noBridges = () => _("This host has no bridges. Create one on the Networking page.");

/* A tap interface is only of use when systemd-networkd sets it up */
export const networkdWarning = () =>
    _("systemd-networkd does not run on this host. Nothing else sets up the interface on the host, so the virtual machine gets no address.");

interface VmNetworkDialogProps {
    machine: Machine;
    current: VmNetwork;
    currentBridge: string | null;
    onDone: () => void;
}

export const VmNetworkDialog = ({ machine, current, currentBridge, onDone } : VmNetworkDialogProps) => {
    const [network, setNetwork] = useState<VmNetwork>(current);
    const [bridge, setBridge] = useState<string | null>(currentBridge);
    const [bridges, setBridges] = useState<string[]>(currentBridge ? [currentBridge] : []);
    const [networkd, setNetworkd] = useState(true);

    useEffect(() => {
        networkdActive().then(setNetworkd);
        listBridges().then(found => setBridges(found.includes(currentBridge ?? "") || !currentBridge ? found : [currentBridge, ...found]),
                           () => null);
    }, [currentBridge]);

    const inBridge = network == "tap" && bridge !== null;
    const radio = (type: VmNetwork) =>
        <Radio key={type} id={"vm-network-" + type} name="vm-network-type" label={networkLabels()[type]}
               description={networkHelp()[type]}
               isChecked={network == type && bridge === null} onChange={() => { setNetwork(type); setBridge(null) }} />;

    return (
        <ActionDialog id="vm-network-dialog" title={cockpit.format(_("$0 network interface"), machine.name)}
                      failure={_("Network interface could not be saved")} actionLabel={_("Save")} onDone={onDone}
                      action={() => vmConfigure(machine.name, { network, bridge: inBridge ? bridge : null })}>
            <AfterShutdown machine={machine} />
            {network == "tap" && !networkd &&
                <Alert id="vm-network-warning" variant="warning" isInline title={networkdWarning()} />}
            <FormGroup label={_("Type")} role="radiogroup" hasNoPaddingTop>
                {radio("tap")}
                <Radio id="vm-network-bridge" name="vm-network-type" label={_("Bridge")}
                       description={bridges.length > 0 ? bridgeHelp() : noBridges()} isDisabled={bridges.length == 0}
                       isChecked={inBridge} onChange={() => { setNetwork("tap"); setBridge(bridge ?? bridges[0]) }}
                       body={inBridge &&
                           <FormSelect id="vm-network-bridge-name" aria-label={_("Bridge")} value={bridge}
                                       onChange={(_ev, value) => setBridge(value)}>
                               {bridges.map(b => <FormSelectOption key={b} value={b} label={b} />)}
                           </FormSelect>} />
                {radio("user")}
                {radio("none")}
            </FormGroup>
        </ActionDialog>
    );
};
