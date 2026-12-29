/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2016 Red Hat, Inc.
 */

import React, { useCallback, useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Breadcrumb, BreadcrumbItem } from "@patternfly/react-core/dist/esm/components/Breadcrumb";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from '@patternfly/react-core/dist/esm/components/Card';
import { Content, ContentVariants } from "@patternfly/react-core/dist/esm/components/Content";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { EmptyState, EmptyStateBody, EmptyStateFooter } from "@patternfly/react-core/dist/esm/components/EmptyState";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Gallery } from "@patternfly/react-core/dist/esm/layouts/Gallery";
import { Page, PageBreadcrumb, PageGroup, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { Progress, ProgressVariant } from "@patternfly/react-core/dist/esm/components/Progress";
import { ToggleGroup, ToggleGroupItem } from "@patternfly/react-core/dist/esm/components/ToggleGroup";
import { Switch } from "@patternfly/react-core/dist/esm/components/Switch";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingTable } from "cockpit-components-table.jsx";
import { Terminal, TerminalState } from "cockpit-components-terminal.jsx";
import { useDialogs, WithDialogs } from 'dialogs.jsx';
import { superuser } from 'superuser.js';

import type { Machine, Runner } from '../../types';
import { appState } from '../../state';
import { errorMessage, hasWebgl2, isVm, machineId, rephraseUI } from "../../helpers";
import {
    canSecureBoot, getAutostart, getDiskSizes, getVmLinks, getVmSettings, listVlanBridges, machineShellChannel, networkdActive, setAutostart,
    vmConfigure, vmConsoleChannel, vmOwnsDisk, vmSerialChannel, vmVncPath,
    type DiskSize, type ExtraDisk, type VmLink, type VmNetwork,
} from '../../machinedApi/engine';
import { type VmVlan, freeCardId } from '../../machinedApi/vmcards';
import type { StartOrder } from '../../machinedApi/vmorder';
import { ownsImage } from '../../machinedApi/vmstorage';
import { MachineStateLabel } from '../common/stateIcon.jsx';
import {
    AddDiskDialog, CdDialog, GrowDiskDialog, RemoveCardDialog, RemoveDiskDialog, SecureBootDialog, StartOrderDialog, VmNetworkDialog, bridgeLabel, networkLabels,
} from './vmDeviceDialogs.jsx';
import { VmResourceDialog } from './vmResourceDialog.jsx';
import { VncConsole } from './VncConsole.jsx';
import { TerminalKeys } from '../common/ConsoleKeys';
import { SharesCard } from './vmShares.jsx';
import { UsbCard } from './vmUsb.jsx';
import { SnapshotsCard } from './vmSnapshots.jsx';
import {
    MachineActions, ProblemAlert, accessProblem, machineResourceId, startMachine, vmConfigProblem,
} from './machineActions.jsx';

import './machineDetailsPage.scss';

const _ = cockpit.gettext;

const runnerFor = (machine: Machine): Runner => isVm(machine) ? "vmspawn" : "nspawn";

const Field = ({ id, term, children } : { id: string, term: string, children: React.ReactNode }) => {
    if (children === null || children === undefined || children === "" || children === false)
        return null;
    return (
        <DescriptionListGroup>
            <DescriptionListTerm>{term}</DescriptionListTerm>
            <DescriptionListDescription id={id}>{children}</DescriptionListDescription>
        </DescriptionListGroup>
    );
};

const Autostart = ({ machine } : { machine: Machine }) => {
    const [autostart, setState] = useState<boolean | null>(null);
    const { connectionName, name } = machine;

    const load = () => {
        getAutostart(machine, runnerFor(machine)).then(setState, ex => console.warn("Failed to get autostart:", errorMessage(ex)));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(load, [connectionName, name]);

    if (autostart === null)
        return null;

    async function onChange() {
        try {
            await setAutostart(machine, runnerFor(machine), !autostart);
        } catch (ex) {
            appState.addNotification({
                text: cockpit.format(_("Failed to change autostart of $0"), name),
                detail: errorMessage(ex),
                resourceId: machineResourceId(machine),
            });
        }
        load();
    }

    return (
        <Field id={`${machineId(machine)}-autostart`} term={_("Autostart")}>
            <Switch id={`${machineId(machine)}-autostart-switch`}
                    isChecked={autostart}
                    isDisabled={accessProblem(connectionName) !== null}
                    onChange={onChange}
                    label={_("Run when host boots")} />
        </Field>
    );
};

/* When a virtual machine starts by itself: the order at boot, and after a crash */
const VmStartSettings = ({ machine } : { machine: Machine }) => {
    const Dialogs = useDialogs();
    const id = machineId(machine);
    const [settings, setSettings] = useState<{ order: StartOrder, restart: boolean } | null>(null);

    const load = () => {
        getVmSettings(machine).then(setSettings, ex => console.warn("Failed to get VM settings:", errorMessage(ex)));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(load, [machine.name]);

    if (!settings)
        return null;
    const { order, restart } = settings;

    async function onRestart() {
        try {
            await vmConfigure(machine.name, { restart: !restart });
        } catch (ex) {
            appState.addNotification({
                text: cockpit.format(_("Failed to change what $0 does after a crash"), machine.name),
                detail: errorMessage(ex),
                resourceId: machineResourceId(machine),
            });
        }
        load();
    }

    const parts = [
        ...(order.after.length > 0 ? [cockpit.format(_("After $0"), order.after.join(", "))] : []),
        ...(order.delay ? [cockpit.format(cockpit.ngettext("Delay of $0 second", "Delay of $0 seconds", order.delay), order.delay)] : []),
    ];
    return (
        <>
            <Field id={`${id}-start-order`} term={_("Start order")}>
                <Flex spaceItems={{ default: 'spaceItemsSm' }}>
                    <FlexItem>{parts.join("; ") || _("None")}</FlexItem>
                    <Button id={`${id}-start-order-edit`} variant="link" isInline
                            isDisabled={vmConfigProblem() !== null}
                            onClick={() => Dialogs.show(<StartOrderDialog machine={machine} current={order} onDone={load} />)}>
                        {_("edit")}
                    </Button>
                </Flex>
            </Field>
            <Field id={`${id}-restart`} term={_("After a crash")}>
                <Switch id={`${id}-restart-switch`}
                        isChecked={restart}
                        isDisabled={vmConfigProblem() !== null}
                        onChange={onRestart}
                        label={_("Start again")} />
            </Field>
        </>
    );
};

/* CPUs and memory, which can be changed for the next start */
const VmResources = ({ machine } : { machine: Machine }) => {
    const Dialogs = useDialogs();
    const id = machineId(machine);
    const { running, state } = machine;
    const [settings, setSettings] = useState<Awaited<ReturnType<typeof getVmSettings>> | null>(null);
    const [hasSecureBoot, setHasSecureBoot] = useState(false);

    useEffect(() => { canSecureBoot().then(setHasSecureBoot) }, []);

    const load = () => {
        getVmSettings(machine).then(setSettings, ex => console.warn("Failed to get VM settings:", errorMessage(ex)));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(load, [machine.name, machine.connectionName, state]);

    const canEditFirmware = ownsImage(machine) && (hasSecureBoot || settings?.secureBoot);

    const field = (what: "cpu" | "memory", term: string, now: number | null | undefined, next: number | null | undefined,
        format: (n: number) => string) => {
        const value = running ? now : next;
        if (!value)
            return null;
        // only for what "Run" starts, and as the system configuration
        const canEdit = machine.connectionName == "system" && machine.image && next;
        return (
            <Field id={`${id}-${what == "cpu" ? "cpu" : "memory-count"}`} term={term}>
                <Flex spaceItems={{ default: 'spaceItemsSm' }}>
                    <FlexItem>{format(value)}</FlexItem>
                    {running && next && next != value &&
                        <FlexItem id={`${id}-${what}-pending`}>{cockpit.format(_("($0 after shutting down)"), format(next))}</FlexItem>}
                    {canEdit &&
                        <Button id={`${id}-${what}-edit`} variant="link" isInline
                                isDisabled={vmConfigProblem() !== null}
                                onClick={() => Dialogs.show(<VmResourceDialog machine={machine} what={what}
                                                                              current={next} onSaved={load} />)}>
                            {_("edit")}
                        </Button>}
                </Flex>
            </Field>
        );
    };

    return (
        <>
            {field("memory", _("Memory"), running?.memoryTotal, settings?.memoryTotal,
                   n => cockpit.format_bytes(n, { base2: true }))}
            {field("cpu", _("CPU"), running?.vcpus, settings?.vcpus,
                   n => cockpit.format(cockpit.ngettext("$0 vCPU", "$0 vCPUs", n), n))}
            {settings && machine.image && (!running || running.unit == `systemd-vmspawn@${machine.name}.service`) &&
                <Field id={`${id}-firmware`} term={_("Firmware")}>
                    <Flex spaceItems={{ default: 'spaceItemsSm' }}>
                        <FlexItem>{settings.secureBoot ? _("UEFI with Secure Boot, Microsoft's keys") : _("UEFI")}</FlexItem>
                        {running && canEditFirmware &&
                            <FlexItem>{_("(can be changed while shut off)")}</FlexItem>}
                        {!running && canEditFirmware &&
                            <Button id={`${id}-firmware-edit`} variant="link" isInline
                                    isDisabled={vmConfigProblem() !== null}
                                    onClick={() => Dialogs.show(<SecureBootDialog machine={machine} current={settings.secureBoot} onDone={load} />)}>
                                {_("edit")}
                            </Button>}
                    </Flex>
                </Field>}
        </>
    );
};

const OverviewCard = ({ machine } : { machine: Machine }) => {
    const id = machineId(machine);
    const running = machine.running;
    const vm = isVm(machine);

    // A machine that is not running has the unit that "Run" starts.  That is
    // where to look when it does not start.
    const unitName = running
        ? running.unit
        : machine.guest
            ? machine.guest.unit
            : machine.image && appState.connections[machine.connectionName]?.runners[runnerFor(machine)]
                ? `systemd-${runnerFor(machine)}@${machine.name}.service`
                : "";
    // The Services page shows the units of the system and of the user
    const unit = unitName && (
        <Button variant="link" isInline
                onClick={() => cockpit.jump("/system/services#/" + encodeURIComponent(unitName) +
                                            (machine.connectionName == "session" ? "?owner=user" : ""))}>
            {unitName}
        </Button>
    );

    return (
        <Card id={`${id}-overview`}>
            <CardHeader>
                <CardTitle component="h2">{_("Overview")}</CardTitle>
            </CardHeader>
            <CardBody>
                <Flex className="overview-tab" direction={{ default: "column" }}>
                    <FlexItem>
                        <DescriptionList isHorizontal>
                            <Content component={ContentVariants.h4}>{_("General")}</Content>
                            <Field id={`${id}-connection`} term={_("Connection")}>
                                {rephraseUI("connections", machine.connectionName)}
                            </Field>
                            <Field id={`${id}-state-field`} term={_("State")}>
                                <MachineStateLabel machine={machine} valueId={`${id}-state`} />
                            </Field>
                            {vm && <VmResources machine={machine} />}
                            {machine.image && <Autostart machine={machine} />}
                            {vm && machine.image && machine.connectionName == "system" && <VmStartSettings machine={machine} />}
                            {machine.guest &&
                                <Field id={`${id}-autostart`} term={_("Autostart")}>
                                    {machine.guest.enabled ? _("Runs when host boots") : _("Does not run when host boots")}
                                </Field>}
                        </DescriptionList>
                    </FlexItem>
                    <FlexItem>
                        <DescriptionList isHorizontal>
                            <Content component={ContentVariants.h4}>
                                {vm ? _("Hypervisor details") : _("Container details")}
                            </Content>
                            <Field id={`${id}-os`} term={_("Operating system")}>
                                {running?.osRelease.PRETTY_NAME || running?.osRelease.NAME}
                            </Field>
                            <Field id={`${id}-service`} term={_("Managed by")}>
                                {running ? running.service : "systemd-" + runnerFor(machine)}
                            </Field>
                            <Field id={`${id}-unit`} term={_("Unit")}>{unit}</Field>
                            {machine.guest && <>
                                <Field id={`${id}-unit-description`} term={_("Description")}>{machine.guest.description}</Field>
                                <Field id={`${id}-unit-file`} term={_("Set up in")}>
                                    {[machine.guest.file, ...machine.guest.documentation.map(address => address.replace(/^file:\/\//, ""))].join(", ")}
                                </Field>
                            </>}
                        </DescriptionList>
                    </FlexItem>
                </Flex>
            </CardBody>
        </Card>
    );
};

const UsageCard = ({ machine } : { machine: Machine }) => {
    const on = machine.state == "running";
    const memTotal = machine.running?.memoryTotal ?? 0;
    const vcpus = machine.running?.vcpus ?? 0;
    // the unit of a VM includes QEMU itself, and can use a bit more than what the VM has
    const memUsed = on ? Math.min(machine.running?.memoryCurrent ?? 0, memTotal || Infinity) : 0;
    const cpu = on ? Math.min((machine.running?.cpuUsage ?? 0) / (vcpus || 1), vcpus ? 100 : Infinity) : 0;

    const [memTotalFmt, memUnit] = cockpit.format_bytes(memTotal, { base2: true, separate: true });
    const memUsedFmt = cockpit.format_bytes(memUsed, memUnit, { base2: true, separate: true })[0];

    return (
        <Card id={`${machineId(machine)}-usage`} className="usage-card">
            <CardHeader>
                <CardTitle component="h2">{_("Usage")}</CardTitle>
            </CardHeader>
            <CardBody>
                {on && !memTotal
                    ? (
                        // a container without limits, so there is nothing to be a fraction of
                        <DescriptionList isHorizontal>
                            <Field id="usage-memory" term={_("Memory")}>{cockpit.format_bytes(memUsed, { base2: true })}</Field>
                            <Field id="usage-cpu" term={_("CPU")}>{cpu.toFixed(1) + "%"}</Field>
                        </DescriptionList>
                    )
                    : (
                        <Flex direction={{ default: 'column' }}>
                            <FlexItem className="memory-usage-chart">
                                <Progress value={memUsed}
                                    className="pf-m-sm"
                                    min={0} max={memTotal || 1}
                                    {...memUsed / memTotal > 0.9 && { variant: ProgressVariant.danger }}
                                    title={_("Memory")}
                                    label={on ? cockpit.format("$0 / $1 $2", memUsedFmt, memTotalFmt, memUnit) : "0"} />
                            </FlexItem>
                            <FlexItem className="vcpu-usage-chart">
                                <Progress value={cpu}
                                    className="pf-m-sm"
                                    min={0} max={100}
                                    {...cpu > 90 && { variant: ProgressVariant.danger }}
                                    title={_("CPU")}
                                    label={on
                                        ? cockpit.format(_("$0% of $1"), cpu.toFixed(1),
                                                         cockpit.format(cockpit.ngettext("$0 vCPU", "$0 vCPUs", vcpus), vcpus))
                                        : "0"} />
                            </FlexItem>
                        </Flex>
                    )}
            </CardBody>
        </Card>
    );
};

const GraphicalConsole = ({ machine } : { machine: Machine }) => {
    const [path, setPath] = useState<string | null>(null);
    const [lost, setLost] = useState(false);
    // a new function would make VncConsole connect again
    const onDisconnected = useCallback(() => setLost(true), []);
    const onInitFailed = useCallback((ex: unknown) => { console.error("VNC failed:", ex); setLost(true) }, []);
    const noCredentials = useCallback(() => Promise.resolve({ password: "" }), []);

    useEffect(() => {
        cockpit.transport.wait(() => setPath(vmVncPath(machine)));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [machine.name]);

    if (!path)
        return null;
    if (lost) {
        return (
            <EmptyState>
                <EmptyStateBody>{_("Disconnected")}</EmptyStateBody>
                <EmptyStateFooter>
                    <Button variant="primary" onClick={() => setLost(false)}>{_("Connect")}</Button>
                </EmptyStateFooter>
            </EmptyState>
        );
    }
    const encrypt = window.location.protocol === 'https:';
    return (
        <VncConsole host={window.location.hostname}
                    port={window.location.port || (encrypt ? '443' : '80')}
                    path={path}
                    encrypt={encrypt}
                    shared
                    scaleViewport
                    resizeSession={false}
                    consoleContainerId="vnc-display-container-minimized"
                    getCredentials={noCredentials}
                    onDisconnected={onDisconnected}
                    onInitFailed={onInitFailed}
                    onSecurityFailure={onDisconnected} />
    );
};

const ConsoleCard = ({ machine } : { machine: Machine }) => {
    const [terminal, setTerminal] = useState<TerminalState | null>(null);
    const vm = isVm(machine);
    const isUp = ["running", "paused", "io-error"].includes(machine.state);
    const supported = vm ? machine.running?.service == "systemd-vmspawn" : true;
    const id = machineId(machine) + "-consoles";
    const [type, setType] = useState<"graphical" | "serial">("graphical");
    const [adding, setAdding] = useState(false);
    const [added, setAdded] = useState(false);
    const sockets = machine.running?.consoles;
    // Without administrative access, nobody gets at the sockets of these
    const root = vm && !!superuser.allowed;
    const vnc = root && !!sockets?.vnc;
    const serial = root && !!sockets?.serial;
    const graphical = vnc && (type == "graphical" || !serial);
    const canAdd = vm && isUp && supported && !!machine.image && machine.connectionName == "system" &&
        !sockets?.vnc && !sockets?.serial;

    const connect = () => setTerminal(new TerminalState(
        serial ? vmSerialChannel(machine) : vm ? vmConsoleChannel(machine) : machineShellChannel(machine)));

    async function onAdd() {
        setAdding(true);
        try {
            await vmConfigure(machine.name, {});
            setAdded(true);
        } catch (ex) {
            appState.addNotification({
                text: cockpit.format(_("Failed to add VNC to VM $0"), machine.name),
                detail: errorMessage(ex),
                resourceId: machineResourceId(machine),
            });
        }
        setAdding(false);
    }

    // Close it when leaving the page, and when the machine stops
    useEffect(() => {
        return () => {
            if (terminal)
                terminal.close();
        };
    }, [terminal]);

    // Looking at a console is harmless and starts by itself, but not a root shell
    useEffect(() => {
        if (!isUp || graphical)
            setTerminal(null);
        else if (vm && supported)
            connect();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isUp, vm, supported, graphical, serial]);

    const empty = (text: string, action?: React.ReactNode) => (
        <EmptyState>
            <EmptyStateBody>{text}</EmptyStateBody>
            {action && <EmptyStateFooter>{action}</EmptyStateFooter>}
        </EmptyState>
    );

    let body;
    if (!isUp) {
        const runButton = (machine.image || machine.guest) && machine.state == "shut off" &&
            <Button variant="secondary" onClick={() => startMachine(machine, runnerFor(machine))}>{_("Run")}</Button>;
        body = empty(vm ? _("Start the virtual machine to access the console") : _("Start the container to open a shell in it"),
                     runButton);
    } else if (!supported) {
        body = empty(_("The console of this virtual machine is not available here"));
    } else if (graphical) {
        body = <GraphicalConsole machine={machine} />;
    } else if (!terminal) {
        const connectButton = <Button id={`${id}-connect`} variant="primary" onClick={connect}>{_("Connect")}</Button>;
        body = empty(_("Disconnected"), connectButton);
    } else if (!hasWebgl2()) {
        body = <EmptyStatePanel title={_("Terminal not available")} paragraph={_("This browser does not support WebGL2.")} />;
    } else {
        body = <Terminal state={terminal} parentId={id + "-terminal"} />;
    }

    return (
        <Card id={id} className="ct-card consoles-card">
            <CardHeader actions={{
                actions: <>
                    {vnc && serial && isUp &&
                        <ToggleGroup aria-label={_("Console type")}>
                            <ToggleGroupItem buttonId={`${id}-graphical`} text={_("Graphical")} isSelected={graphical}
                                             onChange={() => setType("graphical")} />
                            <ToggleGroupItem buttonId={`${id}-serial`} text={_("Serial")} isSelected={!graphical}
                                             onChange={() => setType("serial")} />
                        </ToggleGroup>}
                    {canAdd && (added
                        ? _("Restart this virtual machine to access its graphical console")
                        : (
                            <Button id={`${id}-add-vnc`} variant="secondary" isLoading={adding}
                                    isDisabled={adding || vmConfigProblem() !== null}
                                    onClick={onAdd}>{_("Add VNC")}</Button>
                        ))}
                    {terminal &&
                        <Button variant="secondary" onClick={() => setTerminal(null)}>{_("Disconnect")}</Button>}
                </>
            }}>
                <CardTitle component="h2">{vm && isUp && !serial && !graphical ? _("Console (view only)") : _("Console")}</CardTitle>
            </CardHeader>
            <CardBody>
                {isUp && terminal && (serial || !vm) && hasWebgl2() && <TerminalKeys state={terminal} />}
                <div id={id + "-terminal"} className="machine-terminal">
                    {body}
                </div>
            </CardBody>
        </Card>
    );
};

const DisksCard = ({ machine } : { machine: Machine }) => {
    const id = machineId(machine);
    const image = machine.image;
    const vm = isVm(machine);
    const Dialogs = useDialogs();
    const [cdrom, setCdrom] = useState<string | null>(null);
    const [disks, setDisks] = useState<ExtraDisk[]>([]);
    const [sizes, setSizes] = useState<Record<string, DiskSize>>({});
    const [ejecting, setEjecting] = useState(false);
    // only for what "Run" starts, and as the system configuration
    const canEdit = vm && !!image && machine.connectionName == "system";
    const blocked = vmConfigProblem() !== null;
    // systemd-machined does not announce that an image has grown
    const imageSize = (image?.fsPath && ownsImage(machine) ? sizes[image.fsPath]?.capacity : null) ?? image?.capacity ?? null;

    const load = () => {
        if (!vm)
            return;
        getVmSettings(machine).then(s => {
            setCdrom(s.cdrom);
            setDisks(s.disks);
            return getDiskSizes([...(image?.fsPath && ownsImage(machine) ? [image.fsPath] : []), ...s.disks.map(d => d.path)]).then(setSizes);
        }, ex => console.warn("Failed to get VM settings:", errorMessage(ex)));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(load, [machine.name, machine.connectionName, machine.state, vm]);

    async function onEject() {
        setEjecting(true);
        try {
            await vmConfigure(machine.name, { cdrom: null });
        } catch (ex) {
            appState.addNotification({
                text: cockpit.format(_("Disk $0 failed to get ejected from VM $1"), cdrom, machine.name),
                detail: errorMessage(ex),
                resourceId: machineResourceId(machine),
            });
        }
        setEjecting(false);
        load();
    }

    const growButton = (buttonId: string, path: string, size: number) =>
        <Button id={buttonId} variant="secondary" size="sm"
                onClick={() => Dialogs.show(<GrowDiskDialog machine={machine} path={path} size={size} used={sizes[path]?.usage ?? 0} onDone={load} />)}>
            {_("Grow")}
        </Button>;

    const ejectButton = canEdit &&
        <Button id={`${id}-eject`} variant="secondary" size="sm" isLoading={ejecting} isDisabled={ejecting || blocked}
                onClick={onEject}>
            {machine.running ? _("Eject after shutting down") : _("Eject")}
        </Button>;

    return (
        <Card id={`${id}-disks`} className="disks-card">
            <CardHeader actions={{
                actions: canEdit && <>
                    <Button id={`${id}-insert-cd`} variant="secondary" isDisabled={blocked}
                            onClick={() => Dialogs.show(<CdDialog machine={machine} change={!!cdrom} onDone={load} />)}>
                        {cdrom ? _("Change CD") : _("Insert CD")}
                    </Button>
                    <Button id={`${id}-disks-adddisk`} variant="secondary" isDisabled={blocked}
                            onClick={() => Dialogs.show(<AddDiskDialog machine={machine} onDone={load} />)}>
                        {_("Add disk")}
                    </Button>
                </>
            }}>
                <CardTitle component="h2">{vm ? _("Disks") : _("Storage")}</CardTitle>
            </CardHeader>
            <ListingTable variant="compact" aria-label={vm ? _("Disks") : _("Storage")}
                          emptyCaption={_("systemd-machined does not know about storage of this machine")}
                          columns={[_("Device"), _("Used"), _("Capacity"), _("Access"), _("Source"), { title: "", props: { "aria-label": _("Actions") } }]}
                          rows={[...(image
                              ? [{
                                  columns: [
                                      { title: rephraseUI("imageTypes", image.type) },
                                      { title: image.usage !== null ? cockpit.format_bytes(image.usage, { base2: true }) : "" },
                                      { title: imageSize !== null ? cockpit.format_bytes(imageSize, { base2: true }) : "" },
                                      { title: <span id={`${id}-image-read-only`}>{image.readOnly ? _("Read-only") : _("Writeable")}</span> },
                                      { title: <span id={`${id}-image-path`}>{image.fsPath ?? ""}</span> },
                                      {
                                          title: ownsImage(machine) && image.fsPath && imageSize !== null &&
                                              growButton(`${id}-image-grow`, image.fsPath, imageSize)
                                      },
                                  ],
                                  props: { key: "image" },
                              }]
                              : []),
                          ...(cdrom
                              ? [{
                                  columns: [
                                      { title: _("CD/DVD disc") },
                                      { title: "" },
                                      { title: "" },
                                      { title: _("Read-only") },
                                      { title: <span id={`${id}-cdrom-path`}>{cdrom}</span> },
                                      { title: ejectButton },
                                  ],
                                  props: { key: "cdrom" },
                              }]
                              : []),
                          ...disks.map((disk, index) => ({
                              columns: [
                                  { title: disk.format == "qcow2" ? _("QCOW2 disk image") : _("Raw disk image") },
                                  { title: sizes[disk.path] ? cockpit.format_bytes(sizes[disk.path].usage, { base2: true }) : "" },
                                  // the size of a qcow2 file is not the size of the disk in it
                                  {
                                      title: sizes[disk.path] && disk.format == "raw"
                                          ? cockpit.format_bytes(sizes[disk.path].capacity, { base2: true })
                                          : ""
                                  },
                                  { title: _("Writeable") },
                                  { title: <span id={`${id}-disk-${index}-path`}>{disk.path}</span> },
                                  {
                                      title: canEdit && <>
                                          {ownsImage(machine) && disk.format == "raw" && vmOwnsDisk(machine.name, disk) && sizes[disk.path] &&
                                              growButton(`${id}-disk-${index}-grow`, disk.path, sizes[disk.path].capacity)}
                                          {" "}
                                          <Button id={`${id}-disk-${index}-remove`} variant="secondary" size="sm"
                                                  isDisabled={blocked}
                                                  onClick={() => Dialogs.show(<RemoveDiskDialog machine={machine} disk={disk} onDone={load} />)}>
                                              {_("Remove")}
                                          </Button>
                                      </>
                                  },
                              ],
                              props: { key: disk.arg },
                          }))]} />
        </Card>
    );
};

const NetworksCard = ({ machine } : { machine: Machine }) => {
    const id = machineId(machine);
    const vm = isVm(machine);
    const isUp = !!machine.running;
    // of other VMs nothing is known about where they are on the host
    const vmspawn = machine.running?.service == "systemd-vmspawn";
    const Dialogs = useDialogs();
    const [settings, setSettings] = useState<Awaited<ReturnType<typeof getVmSettings>> | null>(null);
    // by the number of the card
    const [links, setLinks] = useState<Record<number, VmLink> | null>(null);
    const [networkd, setNetworkd] = useState(true);
    // null while that is not known
    const [vlanBridges, setVlanBridges] = useState<string[] | null>(null);
    const canEdit = vm && !!machine.image && machine.connectionName == "system";

    const loadSettings = () => {
        if (!vm || !machine.image)
            return;
        getVmSettings(machine).then(setSettings, ex => console.warn("Failed to get VM settings:", errorMessage(ex)));
        listVlanBridges().then(setVlanBridges, () => null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(loadSettings, [machine.name, machine.connectionName, machine.state, vm]);

    const cardIds = [1, ...(settings?.cards ?? []).map(card => card.id)];
    useEffect(() => {
        setLinks(null);
        if (!vm || !isUp || !vmspawn)
            return;
        let current = true;
        const load = () => {
            // the Networking page can have changed them
            listVlanBridges().then(setVlanBridges, () => null);
            getVmLinks(machine, cardIds).then(found => { if (current) setLinks(Object.fromEntries(found.map((link, i) => [cardIds[i], link]))); },
                                              () => { if (current) setLinks({}); });
        };
        load();
        networkdActive().then(setNetworkd);
        const timer = window.setInterval(load, 5000);
        return () => { current = false; window.clearInterval(timer) };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [machine.name, vm, isUp, vmspawn, cardIds.join()]);

    // What is said here is what was found: the interface is looked up on
    // the host, and systemd-networkd only gets the blame when it does not run
    const explain = (card: number, network: VmNetwork | undefined, link: VmLink | undefined): string => {
        if (!isUp)
            return "";
        if (!vmspawn)
            return _("The network interfaces of this machine are not known here");
        if (!links)
            return _("Looking for the network interface");
        if (link?.dev)
            return networkd
                ? _("No addresses found yet")
                : _("No addresses found. systemd-networkd does not run on this host, so nothing gives this machine one.");
        if (network == "user")
            return _("User mode networking: the address of this machine is not visible from the host.");
        // QEMU makes the interfaces after the first, and does not start without them
        if (card != 1)
            return _("Available when the virtual machine is started again");
        return _("The network interface of this machine was not found on the host");
    };

    const vmRow = (card: number, network: VmNetwork | undefined, bridge: string | null, mac: string | null, vlan?: VmVlan) => {
        const prefix = `${id}-network${card == 1 ? "" : "-" + card}`;
        const link = links?.[card];
        const neighbors = link?.neighbors ?? [];
        const addresses = neighbors.map(n => n.ip);
        // one that was set while the machine runs is for its next start
        const pending = mac && neighbors.length > 0 && !neighbors.some(n => n.mac == mac);
        const noEffect = bridge && vlan !== undefined && vlanBridges && !vlanBridges.includes(bridge);
        const edit = canEdit && settings &&
            <Flex spaceItems={{ default: 'spaceItemsSm' }} justifyContent={{ default: 'justifyContentFlexEnd' }} flexWrap={{ default: 'nowrap' }}>
                {card != 1 &&
                    <Button id={`${prefix}-remove`} variant="secondary" size="sm" isDanger isDisabled={vmConfigProblem() !== null}
                            onClick={() => Dialogs.show(<RemoveCardDialog machine={machine} id={card} bridge={bridge} mac={mac} onDone={loadSettings} />)}>
                        {_("Remove")}
                    </Button>}
                <Button id={`${prefix}-edit`} variant="secondary" size="sm" isDisabled={vmConfigProblem() !== null}
                        onClick={() => Dialogs.show(<VmNetworkDialog machine={machine} settings={settings} id={card} onDone={loadSettings} />)}>
                    {_("Edit")}
                </Button>
            </Flex>;
        return {
            columns: [
                {
                    title: <span id={`${prefix}-type`}>{bridge ? bridgeLabel(bridge, vlan) : network ? networkLabels()[network] : "tap"}
                        {noEffect && " " + _("(no effect: this bridge does not keep VLANs apart)")}</span>
                },
                {
                    title: <span id={`${prefix}-mac`}>{pending
                        ? neighbors[0].mac + " " + cockpit.format(_("($0 after shutting down)"), mac)
                        : mac ?? neighbors[0]?.mac ?? (network == "tap" ? _("Automatic") : "")}</span>
                },
                {
                    title: addresses.length > 0
                        ? <div id={card == 1 ? `${id}-addresses` : `${prefix}-addresses`}>{addresses.map(a => <div key={a}>{a}</div>)}</div>
                        : explain(card, network, link)
                },
                { title: <span id={`${prefix}-source`}>{link?.dev}</span> },
                { title: link?.state == "UP" ? _("Up") : link?.state == "DOWN" ? _("Down") : link?.state ?? "" },
                { title: edit, props: { className: "pf-v6-c-table__action" } },
            ],
            props: { key: card },
        };
    };

    let rows;
    if (vm)
        rows = [
            // a tool that runs a VM in its own way might give it an interface that is not in its settings
            ...(settings ? settings.network != "none" : isUp && vmspawn) || links?.[1]?.dev
                ? [vmRow(1, settings?.network, settings?.bridge ?? null, settings?.mac ?? null, settings?.vlan)]
                : [],
            ...(settings?.cards ?? []).map(card => vmRow(card.id, "tap", card.bridge, card.mac, card.vlan)),
        ];
    else
        rows = machine.running?.addresses.length
            ? [{
                columns: [
                    { title: "veth" },
                    { title: <div id={`${id}-addresses`}>{machine.running.addresses.map(a => <div key={a}>{a}</div>)}</div> },
                    { title: "ve-" + machine.name },
                    { title: _("Up") },
                ],
                props: { key: "nic" },
            }]
            : [];

    return (
        <Card id={`${id}-networks`} className="networks-card">
            <CardHeader actions={{
                actions: canEdit && settings &&
                    // the first card is only missing when it was set to "None"
                    <Button id={`${id}-network-add`} variant="secondary"
                            isDisabled={vmConfigProblem() !== null || (settings.network != "none" && freeCardId(settings.cards) === null)}
                            onClick={() => Dialogs.show(<VmNetworkDialog machine={machine} settings={settings.network == "none" ? { ...settings, network: "tap" } : settings}
                                                                         id={settings.network == "none" ? 1 : null} onDone={loadSettings} />)}>
                        {_("Add network interface")}
                    </Button>
            }}>
                <CardTitle component="h2">{_("Network interfaces")}</CardTitle>
            </CardHeader>
            <ListingTable variant="compact" aria-label={_("Network interfaces")}
                          emptyCaption={settings?.network == "none"
                              ? _("This machine has no network interface")
                              : isUp ? _("No addresses found") : _("No network interfaces while shut off")}
                          columns={[
                              _("Type"), ...(vm ? [_("MAC address")] : []), _("IP address"), _("Source"), _("State"),
                              ...(vm ? [{ title: "", props: { screenReaderText: _("Actions") } }] : []),
                          ]}
                          rows={rows} />
        </Card>
    );
};

export const MachineDetailsPage = ({ machine } : { machine: Machine }) => {
    return (
        <WithDialogs key="vm-details">
            <Page id="vm-details" className="vm-details pf-m-no-sidebar">
                <PageGroup>
                    <PageBreadcrumb hasBodyWrapper={false}>
                        <Breadcrumb className="machines-listing-breadcrumb">
                            <BreadcrumbItem to="#">{_("Virtual machines")}</BreadcrumbItem>
                            <BreadcrumbItem isActive>{machine.name}</BreadcrumbItem>
                        </Breadcrumb>
                    </PageBreadcrumb>
                    <PageSection hasBodyWrapper className="actions-pagesection" isWidthLimited>
                        <div className="vm-top-panel" data-vm-transient={!machine.image}>
                            <h2 className="vm-name">{machine.name}</h2>
                            <MachineActions machine={machine} isDetailsPage />
                        </div>
                        <ProblemAlert problem={machine.connectionName == "system" ? vmConfigProblem() : null} />
                        {machine.state == "io-error" &&
                            <Alert id="vm-disk-error" className="vm-problem" variant="danger" isInline
                                   title={_("A disk error stopped this virtual machine")}>
                                {_("The file system of the host that holds one of its disks, or the disk itself, is full or has failed. The virtual machine waits. Once there is space again, it goes on with Resume.")}
                            </Alert>}
                    </PageSection>
                </PageGroup>
                <PageSection hasBodyWrapper={false}>
                    <Gallery className="ct-vm-overview" hasGutter>
                        <OverviewCard machine={machine} />
                        <UsageCard machine={machine} />
                        <ConsoleCard machine={machine} />
                        <DisksCard machine={machine} />
                        <SharesCard machine={machine} />
                        <UsbCard machine={machine} />
                        <SnapshotsCard machine={machine} />
                        <NetworksCard machine={machine} />
                    </Gallery>
                </PageSection>
            </Page>
        </WithDialogs>
    );
};
