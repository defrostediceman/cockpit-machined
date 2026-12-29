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
    machinePowerOff, machineStart, machineTerminate,
    validMachineName, vmPause, vmResume, vmVersionProblem,
} from '../../machinedApi/engine';
import { IMAGES, ownsImage, vmSnapshots } from '../../machinedApi/vmstorage';
import { ActionsMenu } from '../../shared/menu.jsx';
import { useProblemInView } from '../../shared/problem';
import { machineResourceId, restartMachine, runOperation } from './restart.jsx';
import { FreeSpace } from './vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

/* Why the machines of a connection cannot be run, stopped or changed here,
 * in one sentence; null when they can.  Those of the system need
 * administrative access, which is not known yet while the page loads.
 */
export function accessProblem(connectionName: ConnectionName): string | null {
    return connectionName == "system" && superuser.allowed === false
        ? _("Administrative access is needed to manage system VMs")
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

const shutDown = (machine: Machine) => runOperation(machine, _("$0 could not be powered off"), () => machinePowerOff(machine));

export function startMachine(machine: Machine, runner: Runner): Promise<boolean> {
    return runOperation(machine, _("$0 could not be started"), () => machineStart(machine, runner));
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
    useProblemInView(error);

    let problem = null;
    if (!validMachineName(name))
        problem = _("Use letters, digits, dashes, underscores and single dots, up to 64 characters.");
    else if (appState.machines.some(m => m.connectionName == machine.connectionName && m.name == name))
        problem = _("This name is already in use.");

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
            <ModalHeader title={cockpit.format(_("Clone $0"), machine.name)} />
            <ModalBody>
                {error && <Alert variant="danger" isInline title={_("The clone could not be created")}>{error}</Alert>}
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
                        {_("The clone gets the vCPUs, memory and network of the VM. Added disks, the CD, shared directories and USB devices are not copied.")}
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
        const ok = await runOperation(machine, _("$0 could not be deleted"), async () => { stayed = await imageRemove(machine, remove) });
        if (stayed.length > 0)
            appState.addNotification({
                text: cockpit.format(_("Disks of $0 were kept"), machine.name),
                detail: cockpit.format(_("Another unit may use them: $0"), stayed.join(", ")),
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
                        ? fmt_to_fragments(_("The image $0 and all its data are deleted."), <code>{fsPath}</code>)
                        : _("The image and all its data are deleted.")}
                </p>
                {snapshots > 0 &&
                    <p id={`${id}-delete-snapshots`}>
                        {cockpit.format(cockpit.ngettext("$0 snapshot is also deleted.", "$0 snapshots are also deleted.", snapshots), snapshots)}
                    </p>}
                {error &&
                    <Alert variant="warning" isInline title={_("The added disks could not be listed and are kept")}>
                        {error}
                    </Alert>}
                {offered.length > 0 &&
                    <Form onSubmit={event => event.preventDefault()}>
                        <FormGroup label={_("Also delete these disks")} role="group" hasNoPaddingTop>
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
                        {_("Not deleted, because other units may use them:")}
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
        name: _("Power off"),
        id: "off",
    };
    const doReboot: ConfirmAction = {
        variant: "primary",
        handler: () => restartMachine(machine),
        name: _("Reboot"),
        id: "reboot",
    };
    const doForceOff: ConfirmAction = {
        variant: "danger",
        handler: () => runOperation(machine, _("$0 could not be forced to power off"), () => machineTerminate(machine)),
        name: _("Force power off"),
        id: "forceOff",
    };
    const confirm = (title: string, icon: ModalHeaderProps["titleIconVariant"], actionsList: ConfirmAction[], text?: string) => Dialogs.show(
        <ConfirmDialog idPrefix={id} machine={machine} title={fmt_to_fragments(title, name)} titleIcon={icon} actionsList={actionsList}>
            {text && <p>{text}</p>}
        </ConfirmDialog>
    );

    const onResume = () => runOperation(machine, _("$0 could not be resumed"), () => vmResume(machine));

    let primary = null;

    if (isActive(machine)) {
        if (vm && machine.running?.control) {
            if (machine.state == "running") {
                item("pause", _("Pause"), () => runOperation(machine, _("$0 could not be paused"), () => vmPause(machine)));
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

        const onShutdown = () => confirm(_("Power off $0?"), PowerOffIcon, [doShutdown]);
        const onForceOff = () => confirm(_("Force power off $0?"), PowerOffIcon, [doForceOff], _("Data that is not saved in the VM is lost."));

        if (canShutDown(machine) && (machine.state == "running" || (machine.guest && !machine.running))) {
            primary = (
                <Button id={`${id}-shutdown-button`}
                        size="sm"
                        variant="secondary"
                        isLoading={busy}
                        isDisabled={busy}
                        isAriaDisabled={!!access}
                        onClick={() => confirm(_("Power off $0?"), PowerOffIcon,
                                               [doShutdown, ...(canReboot(machine) ? [{ ...doReboot, variant: "secondary" as const }] : [])])}>
                    {_("Power off")}
                </Button>
            );
            if (access)
                primary = <Tooltip content={access}>{primary}</Tooltip>;
            item("off", _("Power off"), onShutdown);
        }
        // a container is stopped on the page for containers, which knows its unit
        if (vm)
            item("forceOff", _("Force power off"), onForceOff);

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
                {_("Start")}
            </Button>
        );
        const reason = access ?? (canRun || machine.guest ? null : cockpit.format(_("The host has no systemd-$0@.service unit"), runner));
        primary = reason ? <Tooltip content={reason}>{run}</Tooltip> : run;

        // containers and their images are cloned, changed and deleted on the page for containers
        if (vm && machine.image) {
            const { readOnly } = machine.image;
            item("clone", _("Clone"), () => Dialogs.show(<CloneDialog machine={machine} />));
            divider("clone");
            item("read-only", readOnly ? _("Make writable") : _("Make read-only"),
                 () => runOperation(machine, _("$0 could not be changed"), () => imageSetReadOnly(machine, !readOnly)));
            divider("read-only");
            item("delete", _("Delete"), () => Dialogs.show(<DeleteDialog machine={machine} isDetailsPage={isDetailsPage} />),
                 "pf-m-danger");
        }
    }

    return (
        <div className="btn-group">
            {primary}
            {dropdownItems.length > 0 &&
                <ActionsMenu id={`${id}-action-kebab`} label={cockpit.format(_("Actions of $0"), machine.name)} isDisabled={!!access}>
                    {dropdownItems}
                </ActionsMenu>}
        </div>
    );
};
