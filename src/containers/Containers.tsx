/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The "Containers" card of cockpit-podman, for the containers of systemd-nspawn */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Badge } from "@patternfly/react-core/dist/esm/components/Badge";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Content, ContentVariants } from "@patternfly/react-core/dist/esm/components/Content";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { Divider } from "@patternfly/react-core/dist/esm/components/Divider";
import { DropdownItem } from "@patternfly/react-core/dist/esm/components/Dropdown";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { LabelGroup } from "@patternfly/react-core/dist/esm/components/Label";
import { List, ListItem } from "@patternfly/react-core/dist/esm/components/List";
import { Modal, ModalBody, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { Spinner } from "@patternfly/react-core/dist/esm/components/Spinner";
import { Toolbar, ToolbarContent, ToolbarItem } from "@patternfly/react-core/dist/esm/components/Toolbar";
import { Tooltip } from "@patternfly/react-core/dist/esm/components/Tooltip";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { cellWidth, SortByDirection } from '@patternfly/react-table';

import { KebabDropdown } from "cockpit-components-dropdown.jsx";
import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingPanel } from 'cockpit-components-listing-panel.jsx';
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { Terminal, TerminalState } from "cockpit-components-terminal.jsx";
import { useDialogs } from 'dialogs.jsx';
import { useOn } from 'hooks';
import { distanceToNow } from 'timeformat';
import { superuser } from "superuser.js";

import type { Machine } from '../types';
import { appState } from '../state';
import { hasWebgl2, isActive } from '../helpers';
import { machinePowerOff, machineReboot } from '../machinedApi/engine';
import {
    type ContainerSettings,
    canUpdate, containerForceStop, containerLogsChannel, containerRestart, containerShellChannel, containerStart, containerStop,
    hasShell, hasUnit, quoteWords, unitOf,
} from '../machinedApi/containers';
import { TerminalKeys } from '../components/common/ConsoleKeys';
import { containerState } from './state';
import { ContainerDeleteModal, ContainerNetworkModal, ContainerRenameModal, ContainerVersionModal, runAction } from './dialogs';
import { ImageRunModal } from './ImageRunModal';
import { Owner, sortRows } from './util';

const _ = cockpit.gettext;

const settingsOf = (container: Machine): ContainerSettings | undefined =>
    container.connectionName == "system" && !container.guest ? containerState.store.containers[container.name] : undefined;

/* The states that cockpit-podman shows, in the order that it sorts them */
const STATES = ["Running", "Starting", "Stopping", "Exited"];

function stateOf(container: Machine): string {
    return { running: "Running", paused: "Running", "io-error": "Running", opening: "Starting", closing: "Stopping", "shut off": "Exited" }[container.state];
}

/* In the language of the page, which is only known once it shows something */
const stateLabel = (state: string): string =>
    ({ Running: _("Running"), Starting: _("Starting"), Stopping: _("Stopping"), Exited: _("Exited") })[state] ?? state;

const failedRun = (container: Machine) =>
    container.connectionName == "system" && !container.running &&
        (container.guest ? !!container.failed : containerState.store.failed.includes(container.name));

/* The shell of the "Console" tab, for the menu */
const ContainerConsoleModal = ({ connection, name }: { connection: Machine["connectionName"], name: string }) => {
    const Dialogs = useDialogs();
    useOn(appState, "changed");
    const container = containerState.containers().find(c => c.connectionName == connection && c.name == name);

    return (
        <Modal isOpen id="container-console-dialog" position="top" variant="large" onClose={Dialogs.close}
               // Escape and Tab belong to the programs in the terminal
               onEscapePress={() => null} disableFocusTrap>
            <ModalHeader title={cockpit.format(_("Console of $0"), name)} />
            <ModalBody>
                {container?.running
                    ? <ContainerTerminal container={container} shell inDialog />
                    : <EmptyStatePanel title={_("Container is not running")} />}
            </ModalBody>
        </Modal>
    );
};

const ContainerActions = ({ container }: { container: Machine }) => {
    const Dialogs = useDialogs();
    const isRunning = isActive(container);
    const own = hasUnit(container);
    // a unit runs it, of these pages or of somebody else
    const hasService = own || !!container.guest;
    const allowed = container.connectionName != "system" || !!superuser.allowed;
    // one thing at a time: what is being deleted cannot be started
    const busy = appState.isOperationInProgress(container);

    const actions = [];

    if (hasShell(container)) {
        actions.push(
            <DropdownItem key="console"
                          onClick={() => Dialogs.show(<ContainerConsoleModal connection={container.connectionName} name={container.name} />)}>
                {_("Open console")}
            </DropdownItem>,
            <Divider key="separator-console" />,
        );
    }
    if (isRunning) {
        actions.push(
            <DropdownItem key="stop"
                          onClick={() => runAction(_("Failed to stop container $0"), container,
                                                   () => hasService ? containerStop(container) : machinePowerOff(container))}>
                {_("Stop")}
            </DropdownItem>,
            <DropdownItem key="force-stop"
                          onClick={() => runAction(_("Failed to stop container $0"), container, () => containerForceStop(container))}>
                {_("Force stop")}
            </DropdownItem>,
            <DropdownItem key="restart"
                          onClick={() => runAction(_("Failed to restart container $0"), container,
                                                   () => hasService ? containerRestart(container, false) : machineReboot(container))}>
                {_("Restart")}
            </DropdownItem>,
        );
        if (hasService) {
            actions.push(
                <DropdownItem key="force-restart"
                              onClick={() => runAction(_("Failed to restart container $0"), container,
                                                       () => containerRestart(container, true))}>
                    {_("Force restart")}
                </DropdownItem>
            );
        }
    } else if (hasService) {
        actions.push(
            <DropdownItem key="start"
                          onClick={() => runAction(_("Failed to start container $0"), container, () => containerStart(container))}>
                {_("Start")}
            </DropdownItem>
        );
    }
    if (own && !isRunning) {
        actions.push(
            <DropdownItem key="rename"
                          onClick={() => Dialogs.show(<ContainerRenameModal container={container} />)}>
                {_("Rename")}
            </DropdownItem>,
        );
    }

    const { store } = containerState;
    const image = store.containers[container.name]?.image;
    if (image && canUpdate(container, store)) {
        const version = (action: "update" | "back" | "forget", label: string) =>
            <DropdownItem key={action}
                          onClick={() => Dialogs.show(<ContainerVersionModal container={container} image={image} action={action} />)}>
                {label}
            </DropdownItem>;
        const versions = [
            ...(store.outdated.includes(container.name) ? [version("update", _("Update"))] : []),
            ...(store.previous.includes(container.name)
                ? [version("back", _("Go back to previous version")), version("forget", _("Delete previous version"))]
                : []),
        ];
        if (versions.length > 0)
            actions.push(<Divider key="separator-version" />, ...versions);
    }

    if (container.image) {
        actions.push(
            <Divider key="separator-delete" />,
            <DropdownItem key="delete"
                          className="pf-m-danger"
                          onClick={() => Dialogs.show(<ContainerDeleteModal container={container} />)}>
                {_("Delete")}
            </DropdownItem>
        );
    }

    return <KebabDropdown position="right" dropdownItems={actions} isDisabled={!allowed || busy || actions.length == 0} />;
};

const ContainerDetails = ({ container }: { container: Machine }) => {
    const Dialogs = useDialogs();
    const settings = settingsOf(container);
    const running = container.running;
    const unit = running?.unit || (hasUnit(container) || container.guest ? unitOf(container) : "");
    const system = container.connectionName == "system";

    return (
        <Flex>
            <FlexItem>
                <DescriptionList className='container-details-basic'>
                    {settings?.image &&
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Image")}</DescriptionListTerm>
                            <DescriptionListDescription>{settings.image}</DescriptionListDescription>
                        </DescriptionListGroup>}
                    {settings &&
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Command")}</DescriptionListTerm>
                            <DescriptionListDescription>
                                {settings.command.length ? quoteWords(settings.command) : _("Boots its operating system")}
                            </DescriptionListDescription>
                        </DescriptionListGroup>}
                    {unit &&
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("systemd service")}</DescriptionListTerm>
                            <DescriptionListDescription>
                                <Button variant="link" isInline
                                        onClick={() => cockpit.jump(`/system/services#/${unit}${system ? "" : "?owner=user"}`)}>
                                    {cockpit.format(_("View $0"), unit)}
                                </Button>
                            </DescriptionListDescription>
                        </DescriptionListGroup>}
                </DescriptionList>
            </FlexItem>
            <FlexItem>
                <DescriptionList className='container-details-networking'>
                    {settings &&
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Network")}</DescriptionListTerm>
                            <DescriptionListDescription className="container-network">
                                {settings.network == "host"
                                    ? _("Shared with the host")
                                    : settings.bridge
                                        ? cockpit.format(_("Private, with a link to bridge $0"), settings.bridge)
                                        : _("Private, with a link to the host")}
                                {" "}
                                <Button variant="link" isInline id={"container-network-edit-" + container.name}
                                        isDisabled={!superuser.allowed}
                                        onClick={() => Dialogs.show(<ContainerNetworkModal container={container} settings={settings} />)}>
                                    {_("edit")}
                                </Button>
                            </DescriptionListDescription>
                        </DescriptionListGroup>}
                    {settings && container.image?.type == "mstack" &&
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Isolation")}</DescriptionListTerm>
                            <DescriptionListDescription className="container-isolation">
                                {_("Not isolated from the host by a user namespace")}
                            </DescriptionListDescription>
                        </DescriptionListGroup>}
                    {!!running?.addresses.length &&
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("IP address")}</DescriptionListTerm>
                            <DescriptionListDescription className="container-ip-address">
                                <List isPlain>
                                    {running.addresses.map(a => <ListItem key={a}>{a}</ListItem>)}
                                </List>
                            </DescriptionListDescription>
                        </DescriptionListGroup>}
                </DescriptionList>
            </FlexItem>
            <FlexItem>
                <DescriptionList className='container-details-state'>
                    {!!container.image?.created &&
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Created")}</DescriptionListTerm>
                            <DescriptionListDescription className="container-created">
                                {distanceToNow(container.image.created / 1000)}
                            </DescriptionListDescription>
                        </DescriptionListGroup>}
                    <DescriptionListGroup>
                        <DescriptionListTerm>{_("State")}</DescriptionListTerm>
                        <DescriptionListDescription>
                            {running?.started
                                ? cockpit.format(_("Up since $0"), distanceToNow(running.started / 1000))
                                : failedRun(container) ? _("Exited, the last run failed") : stateLabel(stateOf(container))}
                        </DescriptionListDescription>
                    </DescriptionListGroup>
                    {settings &&
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Restart policy")}</DescriptionListTerm>
                            <DescriptionListDescription className="container-restart-policy">
                                {{ no: _("No"), "on-failure": _("On failure"), always: _("Always") }[settings.restart]}
                            </DescriptionListDescription>
                        </DescriptionListGroup>}
                </DescriptionList>
            </FlexItem>
        </Flex>
    );
};

const ContainerIntegration = ({ container }: { container: Machine }) => {
    const settings = settingsOf(container);
    if (!settings) {
        return (
            <EmptyStatePanel title={container.connectionName == "system" && !containerState.store.readable
                ? _("Administrative access is needed to see the settings of this container")
                : _("This container was not created here, so its settings are not known")} />
        );
    }

    return (
        <DescriptionList isAutoColumnWidths columnModifier={{ md: '3Col' }} className='container-integration'>
            {settings.ports.length > 0 &&
                <DescriptionListGroup>
                    <DescriptionListTerm>{_("Ports")}</DescriptionListTerm>
                    <DescriptionListDescription className="container-integration-ports">
                        <List isPlain>
                            {settings.ports.map(p => (
                                <ListItem key={p.protocol + p.hostPort}>
                                    0.0.0.0:{p.hostPort} &rarr; {p.containerPort}/{p.protocol}
                                </ListItem>
                            ))}
                        </List>
                    </DescriptionListDescription>
                </DescriptionListGroup>}
            {settings.volumes.length > 0 &&
                <DescriptionListGroup>
                    <DescriptionListTerm>{_("Volumes")}</DescriptionListTerm>
                    <DescriptionListDescription className="container-integration-volumes">
                        <List isPlain>
                            {settings.volumes.map(v => (
                                <ListItem key={v.hostPath + v.containerPath}>
                                    {v.hostPath}
                                    {v.readOnly
                                        ? <Tooltip content={_("Read-only access")}><span> &rarr; </span></Tooltip>
                                        : <Tooltip content={_("Read-write access")}><span> &harr; </span></Tooltip>}
                                    {v.containerPath}
                                </ListItem>
                            ))}
                        </List>
                    </DescriptionListDescription>
                </DescriptionListGroup>}
            {settings.env.length > 0 &&
                <DescriptionListGroup>
                    <DescriptionListTerm>{_("Environment variables")}</DescriptionListTerm>
                    <DescriptionListDescription className="container-integration-envs">
                        <List isPlain>
                            {settings.env.map(e => <ListItem key={e}>{e}</ListItem>)}
                        </List>
                    </DescriptionListDescription>
                </DescriptionListGroup>}
            {settings.ports.length + settings.volumes.length + settings.env.length == 0 &&
                <DescriptionListGroup>
                    <DescriptionListDescription>{_("No ports, volumes or environment variables")}</DescriptionListDescription>
                </DescriptionListGroup>}
        </DescriptionList>
    );
};

/* A terminal in an expanded row: the journal of the container, or a shell in it */
const ContainerTerminal = ({ container, shell, inDialog = false }: { container: Machine, shell: boolean, inDialog?: boolean }) => {
    const [terminal, setTerminal] = useState<TerminalState | null>(null);
    const up = container.state == "running";
    const leader = container.running?.leader;
    const id = `container-${container.connectionName}-${container.name}-${shell ? "console" : "logs"}${inDialog ? "-dialog" : ""}`;

    useEffect(() => {
        if (shell && (!up || (container.connectionName == "system" && !superuser.allowed))) {
            setTerminal(null);
            return;
        }
        const state = new TerminalState(shell ? containerShellChannel(container) : containerLogsChannel(container));
        setTerminal(state);
        return () => state.close();
        // a new shell for every run of the container, and one journal for all
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [shell, up, shell ? leader : null, container.name]);

    if (shell && !up)
        return <EmptyStatePanel title={_("Container is not running")} />;
    if (shell && container.connectionName == "system" && !superuser.allowed)
        return <EmptyStatePanel title={_("Administrative access is needed for a shell in this container")} />;
    if (!hasWebgl2())
        return <EmptyStatePanel title={_("Terminal not available")} paragraph={_("This browser does not support WebGL2.")} />;

    return (
        <>
            {shell && terminal && <TerminalKeys state={terminal} />}
            <div id={id} className={"container-terminal " + (shell ? "container-console" : "container-logs")}>
                {terminal && <Terminal state={terminal} parentId={id} />}
            </div>
        </>
    );
};

function renderRow(container: Machine): ListingTableRowProps {
    const settings = settingsOf(container);
    const running = container.running;
    const state = stateOf(container);
    const memTotal = containerState.memTotal;

    let proc: React.ReactNode = "";
    let mem: React.ReactNode = "";
    if (running && container.state == "running") {
        if (running.cpuUsage !== null)
            proc = <div className="ct-numeric-column">{running.cpuUsage.toFixed(2) + "%"}</div>;
        if (running.memoryCurrent !== null && memTotal) {
            // the primary view is how much of the host's memory a container uses, for comparability
            const items = [
                <span key="pct">{cockpit.format("$0%", Math.round(running.memoryCurrent / memTotal * 100))}</span>,
                <small key="abs">{cockpit.format_bytes(running.memoryCurrent)}</small>,
            ];
            if (settings?.memoryMax) {
                items.push(
                    <small key="limit">
                        {cockpit.format(_("$0% of $1 limit"),
                                        Math.round(running.memoryCurrent / settings.memoryMax * 100),
                                        cockpit.format_bytes(settings.memoryMax))}
                    </small>
                );
            }
            mem = <div className="container-block ct-numeric-column">{items}</div>;
        }
    }

    const info = (
        <div className="container-block">
            <Flex alignItems={{ default: 'alignItemsCenter' }}>
                <span className="container-name">{container.name}</span>
                {hasUnit(container) && settings?.restart == "always" && <Badge className='ct-badge-service'>{_("service")}</Badge>}
            </Flex>
            <small>{container.guest?.description ?? settings?.image ?? running?.service}</small>
            <small>{settings?.command.length ? quoteWords(settings.command) : ""}</small>
        </div>
    );

    const tabs: NonNullable<React.ComponentProps<typeof ListingPanel>["tabRenderers"]> = [
        { name: _("Details"), renderer: ContainerDetails, data: { container } },
        { name: _("Integration"), renderer: ContainerIntegration, data: { container } },
    ];
    if (hasUnit(container) || container.guest)
        tabs.push({ name: _("Logs"), renderer: ContainerTerminal, data: { container, shell: false } });
    // not for what somebody else has registered as a machine of the system
    if (!isActive(container) || hasShell(container))
        tabs.push({ name: _("Console"), renderer: ContainerTerminal, data: { container, shell: true } });

    const key = container.connectionName + ":" + container.name;
    return {
        columns: [
            { title: info, sortKey: container.name },
            { title: <Owner machine={container} />, props: { modifier: "nowrap" }, sortKey: container.connectionName },
            { title: proc, props: { modifier: "nowrap" }, sortKey: String(running?.cpuUsage ?? -1) },
            { title: mem, props: { modifier: "nowrap" }, sortKey: String(running?.memoryCurrent ?? -1) },
            {
                title: (
                    <LabelGroup isVertical>
                        <Badge isRead className={"ct-badge-container-" + state.toLowerCase()}>
                            {appState.isOperationInProgress(container) &&
                                <Spinner size="sm" isInline className="container-busy" aria-label={_("Working")} />}
                            {stateLabel(state)}
                        </Badge>
                        {failedRun(container) &&
                            <Badge isRead className="ct-badge-container-unhealthy">{_("Failed")}</Badge>}
                        {canUpdate(container, containerState.store) && containerState.store.outdated.includes(container.name) &&
                            <Badge isRead className="ct-badge-container-outdated">{_("Update available")}</Badge>}
                    </LabelGroup>
                ),
                sortKey: String(STATES.indexOf(state)),
            },
            { title: <ContainerActions container={container} />, props: { className: "pf-v6-c-table__action" } },
        ],
        expandedContent: <ListingPanel tabRenderers={tabs} />,
        props: {
            key,
            ...({ "data-row-id": key, "data-row-name": container.name, "data-started-at": running?.started } as object),
        },
    };
}

export const Containers = ({
    containers,
    filter,
    onFilterChange,
    textFilter,
}: {
    containers: Machine[],
    filter: string,
    onFilterChange: (value: string) => void,
    textFilter: string,
}) => {
    const Dialogs = useDialogs();

    const columnTitles = [
        { title: _("Container"), transforms: [cellWidth(20)], sortable: true },
        { title: _("Owner"), sortable: true },
        { title: _("CPU"), sortable: true, props: { className: 'ct-numeric-column' } },
        { title: _("Memory"), sortable: true, props: { className: 'ct-numeric-column' } },
        { title: _("State"), sortable: true },
        { title: "", props: { screenReaderText: _("Actions") } },
    ];

    const text = textFilter.toLowerCase();
    const filtered = containers.filter(c =>
        (filter != "running" || isActive(c)) &&
        (c.name.toLowerCase().includes(text) ||
         (settingsOf(c)?.image ?? "").toLowerCase().includes(text) ||
         quoteWords(settingsOf(c)?.command ?? []).toLowerCase()
                 .includes(text)));

    let emptyCaption = _("No containers");
    if (!containerState.loaded)
        emptyCaption = _("Loading...");
    else if (textFilter.length > 0)
        emptyCaption = _("No containers that match the current filter");
    else if (filter == "running")
        emptyCaption = _("No running containers");

    const toolbar = (
        <Toolbar>
            <ToolbarContent className="containers-containers-toolbarcontent">
                <ToolbarItem alignSelf="center" variant="label" htmlFor="containers-containers-filter">
                    {_("Show")}
                </ToolbarItem>
                <ToolbarItem>
                    <FormSelect id="containers-containers-filter" value={filter} onChange={(_event, value) => onFilterChange(value)}>
                        <FormSelectOption value='all' label={_("All")} />
                        <FormSelectOption value='running' label={_("Only running")} />
                    </FormSelect>
                </ToolbarItem>
                <Divider orientation={{ default: "vertical" }} />
                <ToolbarItem>
                    <Button variant="primary"
                            id="containers-containers-create-container-btn"
                            isDisabled={!superuser.allowed}
                            onClick={() => Dialogs.show(<ImageRunModal />)}>
                        {_("Create container")}
                    </Button>
                </ToolbarItem>
            </ToolbarContent>
        </Toolbar>
    );

    return (
        <Card id="containers-containers" className="containers-containers">
            <CardHeader actions={{ actions: toolbar }}>
                <CardTitle><Content component={ContentVariants.h1}>{_("Containers")}</Content></CardTitle>
            </CardHeader>
            <CardBody>
                <ListingTable variant='compact'
                              aria-label={_("Containers")}
                              emptyCaption={emptyCaption}
                              columns={columnTitles}
                              sortMethod={(rows, direction, idx) => sortRows(rows, direction, idx, [2, 3])}
                              rows={filtered.map(renderRow)}
                              sortBy={{ index: 0, direction: SortByDirection.asc }}
                              id="table-containers" />
            </CardBody>
        </Card>
    );
};
