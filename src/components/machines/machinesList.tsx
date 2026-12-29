/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2016 Red Hat, Inc.
 */

import React, { useState } from 'react';
import cockpit from 'cockpit';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardHeader, CardTitle } from '@patternfly/react-core/dist/esm/components/Card';
import { Gallery } from "@patternfly/react-core/dist/esm/layouts/Gallery";
import { MenuToggle, type MenuToggleElement } from "@patternfly/react-core/dist/esm/components/MenuToggle";
import { Progress, ProgressVariant } from "@patternfly/react-core/dist/esm/components/Progress";
import { Select, SelectList, SelectOption } from "@patternfly/react-core/dist/esm/components/Select";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { Toolbar, ToolbarContent, ToolbarItem } from "@patternfly/react-core/dist/esm/components/Toolbar";
import { WithDialogs } from 'dialogs.jsx';

import { ListingTable } from "cockpit-components-table.jsx";

import type { Machine, MachineState } from '../../types';
import { isVm, machineHref, machineId, rephraseUI } from "../../helpers";
import { CreateVmButtons } from './createVmDialog.jsx';
import { MachineStateLabel } from '../common/stateIcon.jsx';
import { MachineActions, ProblemAlert, vmConfigProblem } from '../machine/machineActions.jsx';

import "./machinesList.scss";

const _ = cockpit.gettext;

function formatCpu(machine: Machine): string {
    const usage = machine.running?.cpuUsage;
    return usage === null || usage === undefined ? "" : usage.toFixed(1) + "%";
}

const UsageCpu = ({ machine } : { machine: Machine }) => {
    const usage = machine.running?.cpuUsage;
    if (machine.state != "running" || usage === null || usage === undefined)
        return null;

    const percent = parseFloat(Math.min(usage / (machine.running?.vcpus ?? 1), 100).toFixed(1));
    return (
        <Progress value={percent}
            aria-label={_("CPU")}
            className="pf-m-bg ct-simple-percentage-progress"
            min={0} max={100}
            {...percent > 90 && { variant: ProgressVariant.danger }}
        />
    );
};

const UsageMemory = ({ machine } : { machine: Machine }) => {
    const used = machine.running?.memoryCurrent;
    const total = machine.running?.memoryTotal;
    if (machine.state != "running" || used === null || used === undefined)
        return null;
    if (!total)
        return <>{cockpit.format_bytes(used)}</>;

    // this includes QEMU itself, and can be a bit more than what the VM has
    const value = Math.min(used, total);
    return (
        <Progress value={value}
            aria-label={_("Memory")}
            className="pf-m-bg ct-simple-percentage-progress"
            min={0} max={total}
            {...value / total > 0.9 && { variant: ProgressVariant.danger }}
        />
    );
};

const MachinesCard = ({
    id,
    title,
    machines,
    emptyCaption,
    toolBar,
} : {
    id: string,
    title: string,
    machines: Machine[],
    emptyCaption: string,
    toolBar?: React.ReactNode,
}) => {
    const vms = id == "virtual-machines-listing";
    return (
        <Card isPlain id={id} className="machines-listing">
            <CardHeader {...toolBar ? { actions: { actions: toolBar } } : {}}>
                <CardTitle component="h1">{title}</CardTitle>
            </CardHeader>
            <ListingTable aria-label={title}
                variant="compact"
                columns={[
                    { title: _("Name"), header: true, props: { width: 20 } },
                    { title: _("State"), props: { width: 15 } },
                    { title: _("Connection"), props: { width: 20 } },
                    // a container has no CPUs of its own to be a percentage of
                    { title: _("CPU"), props: { width: 15 } },
                    { title: _("Memory"), props: { width: 15 } },
                    { title: "", props: { width: 15, "aria-label": _("Actions") } },
                ]}
                emptyCaption={emptyCaption}
                rows={machines.map(machine => {
                    const mid = machineId(machine);
                    return {
                        columns: [
                            {
                                title: <Button id={`${mid}-name`}
                                               variant="link"
                                               isInline
                                               component="a"
                                               href={machineHref(machine)}
                                               className="vm-list-item-name">{machine.name}</Button>
                            },
                            { title: <MachineStateLabel machine={machine} valueId={`${mid}-state`} /> },
                            { title: rephraseUI("connections", machine.connectionName) },
                            { title: vms ? <UsageCpu machine={machine} /> : formatCpu(machine) },
                            { title: <UsageMemory machine={machine} /> },
                            { title: <MachineActions machine={machine} />, props: { className: "pf-v6-c-table__action" } },
                        ],
                        props: {
                            key: mid + "-row",
                            'data-row-id': mid,
                            // registered with machined, but there is no image to start it from again
                            'data-vm-transient': !machine.image && !machine.guest,
                        },
                    };
                })}
            />
        </Card>
    );
};

export const MachinesList = ({ machines } : { machines: Machine[] }) => {
    const [textFilter, setTextFilter] = useState("");
    const [stateFilter, setStateFilter] = useState<MachineState | null>(null);
    const [stateIsExpanded, setStateIsExpanded] = useState(false);

    const states = (["running", "shut off", "paused", "io-error", "opening", "closing"] as MachineState[])
            .filter(state => machines.some(m => m.state == state));
    // Never hide everything because of a state that is not in the menu anymore
    const activeState = stateFilter && states.includes(stateFilter) ? stateFilter : null;

    const filtered = machines
            .filter(m => m.name.toUpperCase().includes(textFilter.toUpperCase()) && (!activeState || m.state == activeState))
            .sort((a, b) => a.name.localeCompare(b.name) || a.connectionName.localeCompare(b.connectionName));

    const toolBar = (
        <Toolbar>
            <ToolbarContent>
                <ToolbarItem alignSelf="baseline">
                    <TextInput name="text-search" id="text-search" type="search"
                               value={textFilter}
                               onChange={(_event, value) => setTextFilter(value)}
                               placeholder={_("Filter by name")} />
                </ToolbarItem>
                {states.length > 1 && <>
                    <ToolbarItem alignSelf="baseline" variant="label" id="vm-state-select">
                        {_("State")}
                    </ToolbarItem>
                    <ToolbarItem alignSelf="baseline">
                        <Select id="vm-state-menu"
                                isOpen={stateIsExpanded}
                                selected={activeState ?? "all"}
                                onOpenChange={setStateIsExpanded}
                                onSelect={(_event, value) => {
                                    setStateIsExpanded(false);
                                    setStateFilter(value == "all" ? null : value as MachineState);
                                }}
                                aria-labelledby="vm-state-select"
                                toggle={(ref: React.Ref<MenuToggleElement>) => (
                                    <MenuToggle ref={ref}
                                                id="vm-state-select-toggle"
                                                onClick={() => setStateIsExpanded(!stateIsExpanded)}
                                                isExpanded={stateIsExpanded}
                                                isFullWidth>
                                        {activeState ? rephraseUI("resourceStates", activeState) : _("All")}
                                    </MenuToggle>
                                )}>
                            <SelectList>
                                <SelectOption value="all">{_("All")}</SelectOption>
                                {states.map(state => (
                                    <SelectOption key={state} value={state}>{rephraseUI("resourceStates", state)}</SelectOption>
                                ))}
                            </SelectList>
                        </Select>
                    </ToolbarItem>
                </>}
                <ToolbarItem alignSelf="baseline" variant="separator" />
                <ToolbarItem alignSelf="baseline"><CreateVmButtons /></ToolbarItem>
            </ToolbarContent>
        </Toolbar>
    );

    return (
        <WithDialogs key="vms-list">
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    <Gallery className="ct-cards-grid" hasGutter>
                        <ProblemAlert problem={vmConfigProblem()} />
                        <MachinesCard id="virtual-machines-listing"
                                      title={_("Virtual machines")}
                                      machines={filtered.filter(isVm)}
                                      emptyCaption={machines.some(isVm)
                                          ? _("No VMs match the filter")
                                          : _("No VMs")}
                                      toolBar={toolBar} />
                    </Gallery>
                </PageSection>
            </Page>
        </WithDialogs>
    );
};
