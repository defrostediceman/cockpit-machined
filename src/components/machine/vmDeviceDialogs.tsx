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
import { appState } from '../../state';
import { errorMessage, isVm, logDebug, validDisk } from '../../helpers';
import {
    type ExtraDisk, type VmCards, type VmNetwork,
    getVmSettings, listVlanBridges, listVmBridges, networkdActive, validMachineName, vmAddDisk, vmConfigure, vmRestartPending, vmInsertCd, vmOwnsDisk, vmRemoveDisk,
} from '../../machinedApi/engine';
import { type VmVlan, freeCardId, normalizeMac, randomMac, validMac, validVlan } from '../../machinedApi/vmcards';
import { MAX_DELAY, type StartOrder, validDelay } from '../../machinedApi/vmorder';
import { DISKS, getFreeSpace, vmGrowDisk } from '../../machinedApi/vmstorage';
import { useProblemInView } from '../../shared/problem';
import { VmRestartDialog } from './restart.jsx';

const _ = cockpit.gettext;

/* The bridge and the VLAN of a running VM change without a restart */
const BridgeChange = () =>
    <Alert variant="warning" isInline title={_("Connections of the VM can be interrupted")}>
        {_("A change of the bridge or the VLAN takes effect immediately.")}
    </Alert>;

/* What is free where a disk goes.  Images are sparse, so one that can grow
 * by more bytes than that is allowed all the same.
 */
export const FreeSpace = ({ path, growth } : { path: string, growth: number }) => {
    const [free, setFree] = useState<number | null>(null);

    useEffect(() => {
        getFreeSpace(path).then(setFree, ex => logDebug("no free space for", path, ex));
    }, [path]);

    if (free === null)
        return null;
    const size = cockpit.format_bytes(free, { base2: true });
    return (
        <HelperText>
            <HelperTextItem id="vm-free-space" variant={growth > free ? "warning" : "default"}>
                {growth > free
                    ? cockpit.format(_("Only $0 is free on this file system, and the disk may need more. If the file system fills up, the VM stops until there is space."), size)
                    : cockpit.format(_("$0 is free on this file system."), size)}
            </HelperTextItem>
        </HelperText>
    );
};

export const secureBootLabel = () => _("Only start systems signed with Microsoft keys");
export const secureBootHelp = () => _("Fedora, Debian, Ubuntu and Windows are signed. Unsigned systems, such as Alpine, do not start.");

/* A dialog with one action, which closes when that worked.  "restart" is the VM
 * that can need a restart for the change.
 */
export const ActionDialog = ({ id, title, failure, action, actionLabel, danger, problem, restart, variant = "small", onDone, children } : {
    id: string,
    title: string,
    failure: string,
    action: () => Promise<void>,
    actionLabel: string,
    danger?: boolean,
    problem?: string | boolean | null,
    restart?: Machine,
    variant?: "small" | "medium",
    onDone: () => void,
    children: React.ReactNode,
}) => {
    const Dialogs = useDialogs();
    const [inProgress, setInProgress] = useState(false);
    const [error, setError] = useState<string | null>(null);
    useProblemInView(error);

    async function onAction() {
        setInProgress(true);
        setError(null);
        try {
            await action();
            onDone();
            // it can have powered off or started again since the dialog was opened
            const now = restart && appState.current(restart);
            const pending = !!now?.running && await vmRestartPending(now) !== false;
            Dialogs.close();
            if (pending)
                Dialogs.show(<VmRestartDialog machine={now} />);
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
        <Modal id={id} position="top" variant={variant} isOpen onClose={onClose}>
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

export const SecureBootDialog = ({ machine, current, onDone } : { machine: Machine, current: boolean, onDone: () => void }) => {
    const [secureBoot, setSecureBoot] = useState(current);

    return (
        <ActionDialog id="vm-secure-boot-dialog" title={cockpit.format(_("Edit Secure Boot of $0"), machine.name)}
                      failure={_("The setting could not be saved")} actionLabel={_("Save")} onDone={onDone}
                      problem={secureBoot == current}
                      action={() => vmConfigure(machine.name, { secureBoot })}>
            <Alert variant="warning" isInline title={_("A change resets the UEFI settings of the VM")}>
                {_("Boot entries and keys added in the VM are lost. Disks unlocked by a TPM, such as with BitLocker, can ask for their recovery key.")}
            </Alert>
            <Checkbox id="vm-secure-boot" label={secureBootLabel()} description={secureBootHelp()}
                      isChecked={secureBoot} onChange={(_ev, checked) => setSecureBoot(checked)} />
        </ActionDialog>
    );
};

export const StartOrderDialog = ({ machine, current, onDone } : { machine: Machine, current: StartOrder, onDone: () => void }) => {
    const [after, setAfter] = useState(current.after);
    const [delay, setDelay] = useState(String(current.delay));

    const others = appState.machines
            .filter(other => other.connectionName == "system" && other.image && isVm(other) && other.name != machine.name &&
                             validMachineName(other.name))
            .map(other => other.name);
    // one that was deleted can still be taken out
    const names = [...new Set([...others, ...current.after])].sort();
    const problem = delay.trim() && validDelay(+delay)
        ? null
        : cockpit.format(_("Enter a whole number from 0 to $0."), MAX_DELAY);

    return (
        <ActionDialog id="vm-start-order-dialog" title={cockpit.format(_("Edit start order of $0"), machine.name)}
                      failure={_("The start order could not be saved")} actionLabel={_("Save")} problem={problem} onDone={onDone}
                      action={() => vmConfigure(machine.name, { order: { after, delay: +delay } })}>
            <FormGroup label={_("Start after")} role="group" fieldId="vm-start-order-after" hasNoPaddingTop>
                {names.map(name =>
                    <Checkbox key={name} id={`vm-start-order-after-${name}`} label={name} isChecked={after.includes(name)}
                              onChange={(_ev, checked) => setAfter(checked ? [...after, name] : after.filter(other => other != name))} />)}
                <HelperText>
                    <HelperTextItem>
                        {names.length > 0
                            ? _("Applies to VMs with autostart when the host boots. The order is reversed when the host shuts down.")
                            : _("There are no other VMs.")}
                    </HelperTextItem>
                </HelperText>
            </FormGroup>
            <FormGroup label={_("Delay (seconds)")} fieldId="vm-start-order-delay">
                <TextInput id="vm-start-order-delay" type="number" value={delay} validated={problem ? "error" : "default"}
                           onChange={(_ev, value) => setDelay(value)} />
                <HelperText>
                    <HelperTextItem variant={problem ? "error" : "default"}>
                        {problem ?? _("How long the VMs that start after this one wait when the host boots.")}
                    </HelperTextItem>
                </HelperText>
            </FormGroup>
        </ActionDialog>
    );
};

export const AddDiskDialog = ({ machine, onDone } : { machine: Machine, onDone: () => void }) => {
    const [mode, setMode] = useState<"new" | "existing">("new");
    const [size, setSize] = useState("10");
    const [path, setPath] = useState("");

    const problem = mode == "new"
        ? (validDisk(size) ? null : _("Enter at least 1 GiB."))
        : (path ? null : _("Enter the path of a disk image or block device."));

    return (
        <ActionDialog id="vm-add-disk-dialog" title={cockpit.format(_("Add disk to $0"), machine.name)}
                      failure={_("Disk could not be added")} actionLabel={_("Add")} problem={problem} restart={machine} onDone={onDone}
                      action={() => vmAddDisk(machine.name, mode == "new" ? { size: Math.round(+size * 1024) } : { path })}>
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
                    <FreeSpace path={`${DISKS}/${machine.name}`} growth={+size * 1024 ** 3} />
                </FormGroup>
                : <FormGroup label={_("Disk image")} fieldId="vm-disk-path">
                    <FileAutoComplete id="vm-disk-path" superuser="try" onlyDirectories={false}
                                      placeholder={_("Path of a raw or qcow2 image or a block device")}
                                      onChange={value => setPath(value ?? "")} />
                </FormGroup>}
        </ActionDialog>
    );
};

export const CdDialog = ({ machine, change, onDone } : { machine: Machine, change: boolean, onDone: () => void }) => {
    const [path, setPath] = useState("");

    return (
        <ActionDialog id="vm-cd-dialog" title={cockpit.format(change ? _("Change CD of $0") : _("Insert CD into $0"), machine.name)}
                      failure={_("The CD could not be inserted")} actionLabel={change ? _("Change") : _("Insert")} restart={machine} onDone={onDone}
                      problem={!path.startsWith("/") || path.endsWith("/")}
                      action={() => vmInsertCd(machine.name, path)}>
            <FormGroup label={_("ISO image")} fieldId="vm-cd-path">
                <FileAutoComplete id="vm-cd-path" superuser="try" onlyDirectories={false}
                                  placeholder={_("Path of an ISO image on the host")}
                                  onChange={value => setPath(value ?? "")} />
                <HelperText>
                    <HelperTextItem>{_("Eject the CD before deleting the file. The VM does not start without the file.")}</HelperTextItem>
                </HelperText>
            </FormGroup>
        </ActionDialog>
    );
};

/* "size" and "used" are in bytes */
export const EjectCdDialog = ({ machine, path, onDone } : { machine: Machine, path: string, onDone: () => void }) => (
    <ActionDialog id="vm-eject-dialog" title={cockpit.format(_("Eject CD from $0?"), machine.name)}
                  failure={_("The CD could not be ejected")} actionLabel={_("Eject")} restart={machine} onDone={onDone}
                  action={() => vmConfigure(machine.name, { cdrom: null })}>
        <FormGroup label={_("Source")} hasNoPaddingTop>{path}</FormGroup>
    </ActionDialog>
);

/* Every VM that this page configures has one */
export const AddVncDialog = ({ machine } : { machine: Machine }) => (
    <ActionDialog id="vm-vnc-dialog" title={cockpit.format(_("Add graphical console to $0?"), machine.name)}
                  failure={_("The graphical console could not be added")} actionLabel={_("Add")} restart={machine} onDone={() => {}}
                  action={() => vmConfigure(machine.name, {})}>
        <p>{_("The console of the VM is then shown on this page.")}</p>
    </ActionDialog>
);

export const GrowDiskDialog = ({ machine, path, size, used, onDone } : {
    machine: Machine,
    path: string,
    size: number,
    used: number,
    onDone: () => void,
}) => {
    const current = size / 1024 ** 3;
    const [value, setValue] = useState(String(Math.ceil(current) + 10));
    const problem = Number.isFinite(+value) && +value > current ? null : _("Enter a size larger than the current size.");

    return (
        <ActionDialog id="vm-grow-disk-dialog" title={cockpit.format(_("Grow disk of $0"), machine.name)}
                      failure={_("Disk could not be grown")} actionLabel={_("Grow")} problem={problem} onDone={onDone}
                      action={() => vmGrowDisk(machine.name, path, Math.round(+value * 1024) * 1024 ** 2)}>
            <FormGroup label={_("Source")} hasNoPaddingTop>{path}</FormGroup>
            <FormGroup label={_("Current size")} hasNoPaddingTop>{cockpit.format_bytes(size, { base2: true })}</FormGroup>
            <FormGroup label={_("New size (GiB)")} fieldId="vm-grow-disk-size">
                <TextInput id="vm-grow-disk-size" type="number" value={value}
                           validated={problem ? "error" : "default"} onChange={(_ev, v) => setValue(v)} />
                <HelperText>
                    <HelperTextItem variant={problem ? "error" : "default"}>
                        {problem ?? (machine.running
                            ? _("The VM sees the new size immediately. Extend the partition and file system in the VM to use the space. A disk cannot be made smaller again.")
                            : _("A disk cannot be made smaller again. Many cloud images use the new space at the next start. Otherwise extend the partition and file system in the VM."))}
                    </HelperTextItem>
                </HelperText>
                <FreeSpace path={path} growth={+value * 1024 ** 3 - used} />
            </FormGroup>
        </ActionDialog>
    );
};

export const RemoveDiskDialog = ({ machine, disk, onDone } : { machine: Machine, disk: ExtraDisk, onDone: () => void }) => {
    const owned = vmOwnsDisk(machine.name, disk);
    const [deleteFile, setDeleteFile] = useState(false);

    return (
        <ActionDialog id="vm-remove-disk-dialog" title={cockpit.format(_("Remove disk from $0?"), machine.name)}
                      failure={_("Disk could not be removed")} actionLabel={_("Remove")} danger restart={machine} onDone={onDone}
                      action={() => vmRemoveDisk(machine.name, disk, deleteFile)}>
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
    tap: _("By default systemd-networkd gives the VM an address and NAT, and the host can reach the VM. If systemd-networkd does not manage VM interfaces, the VM has no network."),
    user: _("Outgoing connections only. The VM can reach everything that the host can reach."),
    none: _("No network interface."),
});

export const bridgeLabel = (bridge: string, vlan?: VmVlan) =>
    vlan === undefined
        ? cockpit.format(_("Bridge $0"), bridge)
        : vlan == "all"
            ? cockpit.format(_("Bridge $0, all VLANs"), bridge)
            : cockpit.format(_("Bridge $0, VLAN $1"), bridge, vlan);

export const bridgeHelp = () =>
    _("Connects the VM to a bridge of the host and to the networks of its ports. Create bridges on the Networking page.");

export const noBridges = () => _("The host has no bridge managed by systemd-networkd. Create one on the Networking page.");

/* A tap interface is only of use when systemd-networkd sets it up */
export const networkdWarning = () =>
    _("systemd-networkd is not running on the host, so the VM gets no address");

interface VmCardDialogProps {
    machine: Machine;
    settings: { network: VmNetwork } & VmCards;
    /* the number of the card, or null for a new one */
    id: number | null;
    onDone: () => void;
}

export const VmNetworkDialog = ({ machine, settings, id, added = id === null, onDone } : VmCardDialogProps & { added?: boolean }) => {
    // systemd-vmspawn makes the first card, and only that can be something else than a tap interface
    const first = id == 1;
    const [current] = useState(() => first ? settings : { bridge: null, mac: randomMac(), ...settings.cards.find(card => card.id == id) });
    const [network, setNetwork] = useState<VmNetwork>(first ? settings.network : "tap");
    const [bridge, setBridge] = useState<string | null>(current.bridge);
    const [bridges, setBridges] = useState<string[]>(current.bridge ? [current.bridge] : []);
    const [vlanBridges, setVlanBridges] = useState<string[] | null>(null);
    const [vlanMode, setVlanMode] = useState(typeof current.vlan == "number" ? "one" : current.vlan ?? "none");
    const [vlanText, setVlanText] = useState(typeof current.vlan == "number" ? String(current.vlan) : "");
    const [macText, setMacText] = useState(current.mac ?? "");
    const [networkd, setNetworkd] = useState(true);

    useEffect(() => {
        networkdActive().then(setNetworkd);
        listVmBridges().then(found => setBridges(!current.bridge || found.includes(current.bridge) ? found : [current.bridge, ...found]),
                             () => null);
        listVlanBridges().then(setVlanBridges, () => null);
    }, [current]);

    const radio = (type: VmNetwork) =>
        <Radio key={type} id={"vm-network-" + type} name="vm-network-type" label={networkLabels()[type]}
               description={networkHelp()[type]}
               isChecked={network == type && bridge === null} onChange={() => { setNetwork(type); setBridge(null) }} />;

    // a setting that has no effect is shown until it is taken back
    const separates = bridge !== null && !!vlanBridges?.includes(bridge);
    const showVlan = bridge !== null && (separates || (bridge == current.bridge && current.vlan !== undefined));
    const vlan: VmVlan | undefined = !showVlan || vlanMode == "none" ? undefined : vlanMode == "all" ? "all" : Number(vlanText);
    const noEffect = vlanBridges !== null && !separates && vlan !== undefined;
    const vlanProblem = typeof vlan == "number" && !validVlan(vlan) ? _("Enter a number from 1 to 4094.") : null;
    const vlanHelp: Record<string, string> = {
        none: _("The VM uses the untagged traffic of the bridge."),
        one: _("The VM only reaches this VLAN and does not see the tag."),
        all: _("For a router or firewall VM. It reaches every VLAN of the bridge."),
    };

    const mac = normalizeMac(macText);
    const macProblem = network == "tap" && !(first && mac == "") && !validMac(mac)
        ? _("Enter six pairs of hexadecimal digits, such as 52:54:00:12:34:56. The first pair must be an even number.")
        : null;

    // that is all in effect when it is saved
    const onlyBridge = !added && network == (first ? settings.network : "tap") && mac == normalizeMac(current.mac ?? "");

    async function save(): Promise<void> {
        if (first)
            return vmConfigure(machine.name, { network, bridge, vlan, mac: network == "tap" && mac ? mac : null });
        // as they are now: somebody else can have changed them
        const { cards } = await getVmSettings(machine);
        const free = id ?? freeCardId(cards);
        if (free === null)
            throw new Error(_("The VM already has the maximum of 8 network interfaces."));
        const card = { id: free, mac, bridge, vlan };
        return vmConfigure(machine.name, { cards: [...cards.filter(other => other.id != card.id), card].sort((a, b) => a.id - b.id) });
    }

    return (
        <ActionDialog id="vm-network-dialog"
                      title={cockpit.format(id === null ? _("Add network interface to $0") : _("Edit network interface of $0"), machine.name)}
                      failure={_("Network interface could not be saved")} actionLabel={id === null ? _("Add") : _("Save")}
                      problem={macProblem ?? vlanProblem} {...!onlyBridge && { restart: machine }} onDone={onDone} action={save}>
            {machine.running && !added && (bridge != current.bridge || vlan != current.vlan) && <BridgeChange />}
            {network == "tap" && !networkd &&
                <Alert id="vm-network-warning" variant="warning" isInline title={networkdWarning()} />}
            <FormGroup label={_("Type")} role="radiogroup" hasNoPaddingTop>
                {radio("tap")}
                <Radio id="vm-network-bridge" name="vm-network-type" label={_("Bridge")}
                       description={bridges.length > 0 ? bridgeHelp() : noBridges()} isDisabled={bridges.length == 0}
                       isChecked={bridge !== null} onChange={() => { setNetwork("tap"); setBridge(bridge ?? bridges[0]) }}
                       body={bridge !== null &&
                           <FormSelect id="vm-network-bridge-name" aria-label={_("Bridge")} value={bridge}
                                       onChange={(_ev, value) => setBridge(value)}>
                               {bridges.map(b => <FormSelectOption key={b} value={b} label={b} />)}
                           </FormSelect>} />
                {first && radio("user")}
                {first && radio("none")}
            </FormGroup>
            {showVlan &&
                <FormGroup label={_("VLAN")} fieldId="vm-network-vlan">
                    <FormSelect id="vm-network-vlan" value={vlanMode} onChange={(_ev, value) => setVlanMode(value)}>
                        <FormSelectOption value="none" label={_("Untagged")} />
                        <FormSelectOption value="one" label={_("One VLAN")} />
                        <FormSelectOption value="all" label={_("All VLANs, tagged")} />
                    </FormSelect>
                    {vlanMode == "one" &&
                        <TextInput id="vm-network-vlan-id" aria-label={_("VLAN ID")} value={vlanText} placeholder="10"
                                   validated={vlanProblem ? "error" : "default"} onChange={(_ev, value) => setVlanText(value)} />}
                    <HelperText>
                        <HelperTextItem variant={vlanProblem ? "error" : noEffect ? "warning" : "default"}>
                            {vlanProblem ?? (noEffect
                                ? cockpit.format(_("This has no effect, because $0 does not separate VLANs. Change this on the Networking page."), bridge)
                                : vlanHelp[vlanMode])}
                        </HelperTextItem>
                    </HelperText>
                </FormGroup>}
            {network == "tap" &&
                <FormGroup label={_("MAC address")} fieldId="vm-network-mac">
                    <TextInput id="vm-network-mac" value={macText} placeholder={first ? _("Automatic") : ""}
                               validated={macProblem ? "error" : "default"} onChange={(_ev, value) => setMacText(value)} />
                    <HelperText>
                        <HelperTextItem variant={macProblem ? "error" : "default"}>
                            {macProblem ?? (first
                                ? _("Leave empty for an address derived from the host and the name of the VM.")
                                : _("A DHCP server can use this to always assign the same IP address."))}
                        </HelperTextItem>
                    </HelperText>
                </FormGroup>}
        </ActionDialog>
    );
};

export const RemoveCardDialog = ({ machine, id, bridge, mac, onDone } : {
    machine: Machine, id: number, bridge: string | null, mac: string | null, onDone: () => void
}) => (
    <ActionDialog id="vm-remove-network-dialog" title={cockpit.format(_("Remove network interface from $0?"), machine.name)}
                  failure={_("Network interface could not be removed")} actionLabel={_("Remove")} danger restart={machine} onDone={onDone}
                  action={async () => vmConfigure(machine.name, { cards: (await getVmSettings(machine)).cards.filter(card => card.id != id) })}>
        {machine.running && bridge !== null && <BridgeChange />}
        <FormGroup label={_("MAC address")} hasNoPaddingTop>{mac}</FormGroup>
    </ActionDialog>
);
