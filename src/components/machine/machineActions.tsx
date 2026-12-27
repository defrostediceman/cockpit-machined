/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button, type ButtonProps } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { Divider } from "@patternfly/react-core/dist/esm/components/Divider";
import { DropdownItem } from "@patternfly/react-core/dist/esm/components/Dropdown";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { HelperText, HelperTextItem } from "@patternfly/react-core/dist/esm/components/HelperText";
import { Modal, ModalBody, ModalFooter, ModalHeader, type ModalHeaderProps } from '@patternfly/react-core/dist/esm/components/Modal';
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { Tooltip } from "@patternfly/react-core/dist/esm/components/Tooltip";

import { PowerOffIcon, RedoIcon } from '@patternfly/react-icons';

import { KebabDropdown } from "cockpit-components-dropdown.jsx";
import { useDialogs } from 'dialogs.jsx';
import { superuser } from 'superuser.js';
import { distanceToNow } from 'timeformat';
import { fmt_to_fragments } from 'utils.jsx';

import type { ConnectionName, Machine, Runner } from '../../types';
import { appState } from '../../state';
import { errorMessage, isActive, isVm, machineId } from '../../helpers';
import {
    type VmDiskFile,
    canConfigureVms, canReboot, canShutDown, getVmDiskFiles,
    imageClone, imageRemove, imageSetReadOnly,
    machinePowerOff, machineReboot, machineStart, machineTerminate,
    validMachineName, vmPause, vmResume, vmVersionProblem,
} from '../../machinedApi/engine';
import { IMAGES, ownsImage, vmSnapshots } from '../../machinedApi/vmstorage';
import { FreeSpace } from './vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

/* Notifications with this id show up on the details page of the machine */
export function machineResourceId(machine: Machine): string {
    return machine.connectionName + ":" + machine.id;
}

/* Why the machines of a connection cannot be run, stopped or changed here,
 * in one sentence; null when they can.  Those of the system need
 * administrative access, which is not known yet while the page loads.
 */
export function accessProblem(connectionName: ConnectionName): string | null {
    return connectionName == "system" && superuser.allowed === false
        ? _("Administrative access is needed to manage the virtual machines of the system.")
        : null;
}

/* The same for making a VM of the system and for changing what it has,
 * which also needs a systemd that is new enough.
 */
export function vmConfigProblem(): string | null {
    const version = appState.connections.system?.systemdVersion;
    return accessProblem("system") ?? (canConfigureVms(version) ? null : vmVersionProblem(version));
}

/* That sentence, once on a page */
export const ProblemAlert = ({ problem } : { problem: string | null }) => problem &&
    <Alert id="vm-problem" className="vm-problem" variant="info" isInline title={problem} />;

async function runOperation(machine: Machine, failure: string, operation: () => Promise<void>): Promise<boolean> {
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

const shutDown = (machine: Machine) => runOperation(machine, _("$0 failed to shut down"), () => machinePowerOff(machine));

export function startMachine(machine: Machine, runner: Runner): Promise<boolean> {
    return runOperation(machine, _("$0 failed to start"), () => machineStart(machine, runner));
}

interface ConfirmAction {
    id: string,
    name: string,
    variant: ButtonProps["variant"],
    handler: () => void,
}

const ConfirmDialog = ({
    idPrefix,
    actionsList,
    title,
    titleIcon,
    machine,
    children,
} : {
    idPrefix: string,
    actionsList: ConfirmAction[],
    title: React.ReactNode,
    titleIcon?: ModalHeaderProps["titleIconVariant"],
    machine: Machine,
    children?: React.ReactNode,
}) => {
    const Dialogs = useDialogs();
    const started = machine.running?.started;

    return (
        <Modal id={`${idPrefix}-confirm-action-modal`} position="top" variant="small" onClose={Dialogs.close} isOpen>
            <ModalHeader title={title} {...titleIcon && { titleIconVariant: titleIcon }} />
            <ModalBody>
                {children}
                {!!started &&
                    <DescriptionList isHorizontal isFluid>
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Started")}</DescriptionListTerm>
                            <DescriptionListDescription id="uptime">{distanceToNow(started / 1000)}</DescriptionListDescription>
                        </DescriptionListGroup>
                    </DescriptionList>}
            </ModalBody>
            <ModalFooter>
                {actionsList.map(action => (
                    <Button key={action.id}
                            id={`${idPrefix}-${action.id}-confirm`}
                            {...action.variant && { variant: action.variant }}
                            onClick={() => {
                                action.handler();
                                Dialogs.close();
                            }}>
                        {action.name}
                    </Button>
                ))}
                <Button variant="link" onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

const CloneDialog = ({ machine } : { machine: Machine }) => {
    // machined puts the copy there
    const target = machine.connectionName == "system" ? IMAGES : machine.image?.fsPath;
    const Dialogs = useDialogs();
    const [name, setName] = useState(machine.name + "-clone");
    const [inProgress, setInProgress] = useState(false);
    const [error, setError] = useState<string | null>(null);

    let problem = null;
    if (!validMachineName(name))
        problem = _("Use letters, digits, dashes, underscores and single dots, up to 64 characters");
    else if (appState.machines.some(m => m.connectionName == machine.connectionName && m.name == name))
        problem = _("This name is already in use");

    async function onClone() {
        setInProgress(true);
        setError(null);
        try {
            await imageClone(machine, name);
            appState.refresh(machine.connectionName);
            Dialogs.close();
        } catch (ex) {
            appState.refresh(machine.connectionName);
            setError(errorMessage(ex));
            setInProgress(false);
        }
    }

    // Copying cannot be stopped, and closing the dialog would only hide how it ends
    const onClose = () => {
        if (!inProgress)
            Dialogs.close();
    };

    return (
        <Modal id="machine-clone-dialog" position="top" variant="small" onClose={onClose} isOpen>
            <ModalHeader title={cockpit.format(isVm(machine) ? _("Create a clone VM based on $0") : _("Create a clone based on $0"), machine.name)} />
            <ModalBody>
                {error && <Alert variant="danger" isInline title={_("Failed to clone the image")}>{error}</Alert>}
                <Form isHorizontal onSubmit={event => { event.preventDefault(); if (!problem && !inProgress) onClone(); }}>
                    <FormGroup label={_("Name")} fieldId="machine-clone-name">
                        <TextInput id="machine-clone-name"
                                   value={name}
                                   validated={problem ? "error" : "default"}
                                   onChange={(_event, value) => setName(value)} />
                        {problem &&
                            <HelperText>
                                <HelperTextItem variant="error">{problem}</HelperTextItem>
                            </HelperText>}
                        {target && <FreeSpace path={target} growth={machine.image?.capacity ?? 0} />}
                    </FormGroup>
                </Form>
                {machine.connectionName == "system" && isVm(machine) && vmConfigProblem() === null &&
                    <p id="machine-clone-note">
                        {_("The clone gets the vCPUs, the memory and the network of this virtual machine. Its added disks, its CD, its shared directories and its USB devices are not copied.")}
                    </p>}
            </ModalBody>
            <ModalFooter>
                <Button id="machine-clone-confirm"
                        variant="primary"
                        isLoading={inProgress}
                        isDisabled={inProgress || !!problem}
                        onClick={onClone}>
                    {_("Clone")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={onClose}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

/* Deleting a machine deletes its image.  A VM of the system can also have
 * disks in a directory that this page keeps for it; each of them is named
 * and only deleted when its box stays ticked.
 */
const DeleteDialog = ({ machine, isDetailsPage } : { machine: Machine, isDetailsPage: boolean }) => {
    const Dialogs = useDialogs();
    const id = machineId(machine);
    const hasDisks = machine.connectionName == "system" && isVm(machine);
    const [disks, setDisks] = useState<VmDiskFile[] | null>(hasDisks ? null : []);
    const [kept, setKept] = useState<string[]>([]);
    const [snapshots, setSnapshots] = useState(0);
    const [error, setError] = useState<string | null>(null);
    const fsPath = machine.image?.fsPath;

    useEffect(() => {
        if (!hasDisks)
            return;
        getVmDiskFiles(machine.name).then(setDisks, ex => {
            setError(errorMessage(ex));
            setDisks([]);
        });
        if (ownsImage(machine))
            vmSnapshots(machine.name).then(found => setSnapshots(found.length), ex => console.warn("Failed to list snapshots:", errorMessage(ex)));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const offered = (disks ?? []).filter(disk => !disk.inUse);
    const inUse = (disks ?? []).filter(disk => disk.inUse);

    async function onDelete() {
        const remove = offered.map(disk => disk.path).filter(path => !kept.includes(path));
        Dialogs.close();
        let stayed: string[] = [];
        const ok = await runOperation(machine, _("Could not delete $0"), async () => { stayed = await imageRemove(machine, remove) });
        if (stayed.length > 0)
            appState.addNotification({
                text: cockpit.format(_("Disks of $0 were kept"), machine.name),
                detail: cockpit.format(_("Another unit uses them, or that could not be checked: $0"), stayed.join(", ")),
                resourceId: machineResourceId(machine),
            });
        if (ok && isDetailsPage)
            cockpit.location.go([]);
    }

    return (
        <Modal id={`${id}-delete-confirm-action-modal`} position="top" variant="small" onClose={Dialogs.close} isOpen>
            <ModalHeader title={fmt_to_fragments(_("Delete $0?"), <b>{machine.name}</b>)} titleIconVariant="warning" />
            <ModalBody>
                <p>
                    {fsPath
                        ? fmt_to_fragments(_("The image at $0 contains the machine. It is deleted with all its data."), <code>{fsPath}</code>)
                        : _("The image contains the machine. It is deleted with all its data.")}
                </p>
                {snapshots > 0 &&
                    <p id={`${id}-delete-snapshots`}>
                        {cockpit.format(cockpit.ngettext("$0 snapshot is deleted as well.", "$0 snapshots are deleted as well.", snapshots), snapshots)}
                    </p>}
                {error &&
                    <Alert variant="warning" isInline title={_("The disks of this machine could not be listed; none of them is deleted")}>
                        {error}
                    </Alert>}
                {offered.length > 0 &&
                    <Form onSubmit={event => event.preventDefault()}>
                        <FormGroup label={_("Delete its disks as well")} role="group" hasNoPaddingTop>
                            {offered.map((disk, index) => (
                                <Checkbox key={disk.path} id={`${id}-delete-disk-${index}`}
                                          label={<code>{disk.path}</code>}
                                          description={cockpit.format_bytes(disk.size, { base2: true })}
                                          isChecked={!kept.includes(disk.path)}
                                          onChange={(_ev, checked) => setKept(checked
                                              ? kept.filter(path => path != disk.path)
                                              : [...kept, disk.path])} />
                            ))}
                        </FormGroup>
                    </Form>}
                {inUse.length > 0 &&
                    <p id={`${id}-delete-disks-in-use`}>
                        {_("Not deleted, because other units use them, or that could not be checked:")}
                        {inUse.map(disk => <React.Fragment key={disk.path}><br /><code>{disk.path}</code></React.Fragment>)}
                    </p>}
            </ModalBody>
            <ModalFooter>
                <Button id={`${id}-delete-delete-confirm`} variant="danger" isDisabled={disks === null} onClick={onDelete}>
                    {_("Delete")}
                </Button>
                <Button variant="link" onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const MachineActions = ({
    machine,
    isDetailsPage = false,
} : {
    machine: Machine,
    isDetailsPage?: boolean,
}) => {
    const Dialogs = useDialogs();
    const id = machineId(machine);
    const vm = isVm(machine);
    const runner: Runner = vm ? "vmspawn" : "nspawn";
    const busy = appState.isOperationInProgress(machine);
    const canRun = appState.connections[machine.connectionName]?.runners[runner] ?? false;
    const access = accessProblem(machine.connectionName);

    const dropdownItems: React.ReactNode[] = [];
    const item = (key: string, label: string, onClick: () => void, className?: string) => dropdownItems.push(
        <DropdownItem key={key} id={`${id}-${key}`} {...className && { className }} onClick={onClick}>{label}</DropdownItem>
    );
    const divider = (key: string) => dropdownItems.push(<Divider key={"separator-" + key} />);

    const name = <b>{machine.name}</b>;
    const doShutdown: ConfirmAction = {
        variant: "primary",
        handler: () => shutDown(machine),
        name: _("Shut down"),
        id: "off",
    };
    const doReboot: ConfirmAction = {
        variant: "primary",
        handler: () => runOperation(machine, _("$0 failed to reboot"), () => machineReboot(machine)),
        name: _("Reboot"),
        id: "reboot",
    };
    const doForceOff: ConfirmAction = {
        variant: "primary",
        handler: () => runOperation(machine, _("$0 failed to force shut down"), () => machineTerminate(machine)),
        name: _("Force shut down"),
        id: "forceOff",
    };
    const confirm = (title: string, icon: ModalHeaderProps["titleIconVariant"], actionsList: ConfirmAction[]) => Dialogs.show(
        <ConfirmDialog idPrefix={id} machine={machine} title={fmt_to_fragments(title, name)} titleIcon={icon} actionsList={actionsList} />
    );

    const onResume = () => runOperation(machine, _("$0 failed to resume"), () => vmResume(machine));

    let primary = null;

    if (isActive(machine)) {
        if (vm && machine.running?.control) {
            if (machine.state == "running") {
                item("pause", _("Pause"), () => runOperation(machine, _("$0 failed to pause"), () => vmPause(machine)));
                divider("pause");
            } else if (machine.state == "paused" || machine.state == "io-error") {
                item("resume", _("Resume"), onResume);
                divider("resume");
            }
            if (machine.state == "io-error") {
                // also while a shutdown waits for the guest, which cannot go on without it
                primary = (
                    <Button id={`${id}-resume-button`} size="sm" variant="secondary" onClick={onResume}>
                        {_("Resume")}
                    </Button>
                );
            }
        }

        const onShutdown = () => confirm(_("Shut down $0?"), PowerOffIcon, [doShutdown]);
        const onForceOff = () => confirm(_("Force shut down $0?"), PowerOffIcon, [doForceOff]);

        if (canShutDown(machine) && (machine.state == "running" || (machine.guest && !machine.running))) {
            primary = (
                <Button id={`${id}-shutdown-button`}
                        size="sm"
                        variant="secondary"
                        isLoading={busy}
                        isDisabled={busy}
                        isAriaDisabled={!!access}
                        onClick={() => confirm(_("Shut down $0?"), PowerOffIcon,
                                               [doShutdown, ...(canReboot(machine) ? [{ ...doReboot, variant: "secondary" as const }] : [])])}>
                    {_("Shut down")}
                </Button>
            );
            if (access)
                primary = <Tooltip content={access}>{primary}</Tooltip>;
            item("off", _("Shut down"), onShutdown);
        }
        // a container is stopped on the page for containers, which knows its unit
        if (vm)
            item("forceOff", _("Force shut down"), onForceOff);

        if (canReboot(machine) && (machine.state == "running" || (machine.guest && !machine.running))) {
            divider("shutdown");
            item("reboot", _("Reboot"), () => confirm(_("Reboot $0?"), RedoIcon, [doReboot]));
        }
    } else if (machine.image || machine.guest) {
        const run = (
            <Button id={`${id}-run`}
                    size="sm"
                    variant={isDetailsPage ? "primary" : "secondary"}
                    isLoading={busy}
                    isDisabled={busy}
                    isAriaDisabled={!(canRun || machine.guest) || !!access}
                    onClick={() => startMachine(machine, runner)}>
                {_("Run")}
            </Button>
        );
        const reason = access ?? (canRun || machine.guest ? null : cockpit.format(_("The systemd-$0@.service unit is not available here"), runner));
        primary = reason ? <Tooltip content={reason}>{run}</Tooltip> : run;

        // containers and their images are cloned, changed and deleted on the page for containers
        if (vm && machine.image) {
            const { readOnly } = machine.image;
            item("clone", _("Clone"), () => Dialogs.show(<CloneDialog machine={machine} />));
            divider("clone");
            item("read-only", readOnly ? _("Make writable") : _("Make read-only"),
                 () => runOperation(machine, _("Failed to change $0"), () => imageSetReadOnly(machine, !readOnly)));
            divider("read-only");
            item("delete", _("Delete"), () => Dialogs.show(<DeleteDialog machine={machine} isDetailsPage={isDetailsPage} />),
                 "pf-m-danger");
        }
    }

    return (
        <div className="btn-group">
            {primary}
            {dropdownItems.length > 0 &&
                <KebabDropdown toggleButtonId={`${id}-action-kebab`}
                               position="right"
                               isDisabled={!!access}
                               dropdownItems={dropdownItems} />}
        </div>
    );
};
