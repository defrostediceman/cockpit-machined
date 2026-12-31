/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Which disks does this host have, what is on them, and how full are they? */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Label, LabelGroup } from "@patternfly/react-core/dist/esm/components/Label";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { Progress, ProgressMeasureLocation } from "@patternfly/react-core/dist/esm/components/Progress";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { useEvent } from "hooks";
import { superuser } from "superuser.js";

import { type Device, deviceKind, readDevices, readHealth, readShares } from '../machinedApi/storage';
import { Command } from '../shared/command';
import { errorMessage } from '../shared/util';

const _ = cockpit.gettext;

const REFRESH_INTERVAL = 10000;
const HEALTH_INTERVAL = 30 * 60 * 1000;

superuser.reload_page_on_change();

function useDevices(read: () => Promise<Device[]>) {
    const [devices, setDevices] = useState<Device[] | null>(null);
    const [problem, setProblem] = useState<string | null>(null);

    useEffect(() => {
        let busy = false;
        const refresh = () => {
            // one that waits for a server is enough
            if (busy)
                return;
            busy = true;
            read().then(found => { setDevices(found); setProblem(null) }, ex => setProblem(errorMessage(ex)))
                    .finally(() => { busy = false });
        };
        refresh();
        const timer = window.setInterval(() => { if (!cockpit.hidden) refresh(); }, REFRESH_INTERVAL);
        return () => window.clearInterval(timer);
    }, [read]);

    return { devices, problem };
}

/* Also while the page is hidden, as Cockpit's overview shows what it finds */
function useHealth(devices: Device[] | null) {
    const [health, setHealth] = useState(new Map<string, boolean>());
    const [noSmartctl, setNoSmartctl] = useState(false);
    // a card reader without a card has no size
    const disks = (devices ?? []).filter(d => d.type == "disk" && d.size).map(d => d.name)
            .join(" ");

    useEffect(() => {
        if (!disks)
            return;
        // a disk that sleeps by now is as it was
        const refresh = () => readHealth(disks.split(" ")).then(found => {
            setNoSmartctl(!found);
            setHealth(known => new Map([...known, ...found ?? []]));
        }, () => null);
        refresh();
        const timer = window.setInterval(refresh, HEALTH_INTERVAL);
        return () => window.clearInterval(timer);
    }, [disks]);

    return { health, noSmartctl };
}

const failingText = (count: number) =>
    cockpit.format(cockpit.ngettext("$0 disk is failing", "$0 disks are failing", count), count);

/* In the units of lsblk */
const bytes = (size: number) => cockpit.format_bytes(size, { base2: true });

/* A RAID is called by its level, as lsblk does */
const kindText = (kind: string): string => ({
    ssd: _("SSD"),
    hdd: _("HDD"),
    disk: _("Disk"),
    removable: _("Removable disk"),
    part: _("Partition"),
    // also dm-verity and dm-integrity
    crypt: _("Encrypted or verified volume"),
    lvm: _("Logical volume"),
    mpath: _("Multipath device"),
    loop: _("Loop device"),
    rom: _("Optical drive"),
    share: _("Shared directory"),
})[kind] ?? kind;

const Usage = ({ device: { fssize, fsused } }: { device: Device }) =>
    !fssize || fsused == null
        ? null
        : <Progress className="storage-usage" size="sm" measureLocation={ProgressMeasureLocation.outside}
                    title={cockpit.format(_("$0 of $1"), bytes(fsused), bytes(fssize))}
                    value={Math.round(fsused / fssize * 100)} />;

const Health = ({ passed }: { passed: boolean | undefined }) =>
    passed === undefined
        ? null
        : <Label isCompact status={passed ? "success" : "danger"}>{passed ? _("Healthy") : _("Failing")}</Label>;

const StoragePage = ({ devices, health, noSmartctl, failing, problem }: {
    devices: Device[], health: Map<string, boolean>, noSmartctl: boolean, failing: string[], problem: string | null
}) => {
    const rows: ListingTableRowProps[] = devices.map(device => ({
        columns: [
            {
                title: (
                    <div className="storage-name" style={{ paddingInlineStart: `${device.depth * 1.5}rem` }}>
                        <Flex gap={{ default: 'gapSm' }}>
                            {device.name}
                            <Health passed={health.get(device.name)} />
                        </Flex>
                        {device.model && <div className="storage-subtle">{device.model}</div>}
                    </div>
                )
            },
            { title: kindText(deviceKind(device)) },
            { title: device.size ? bytes(device.size) : "", props: { modifier: "nowrap" } },
            { title: device.fstype && <>{device.fstype} <span className="storage-subtle">{device.label}</span></> },
            {
                title: (
                    <LabelGroup numLabels={4} aria-label={_("Mounted at")} expandedText={_("Show less")}
                                collapsedText={cockpit.format(_("$0 more"), device.mountpoints.length - 4)}>
                        {device.mountpoints.map(path => <Label key={path} variant="outline" textMaxWidth="30ch">{path}</Label>)}
                    </LabelGroup>
                )
            },
            { title: <Usage device={device} /> },
        ],
        props: { key: device.id, ...({ "data-row-id": device.id } as object) },
    }));

    return (
        <Page id="storage" className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <Stack hasGutter>
                    {problem &&
                        <Alert isInline variant="danger" id="storage-problem"
                               title={_("The disk information could not be refreshed and may be out of date")}>
                            {problem}
                        </Alert>}
                    {superuser.allowed === false &&
                        <Alert isInline variant="info" id="storage-limited"
                               title={_("Administrative access is needed to see the health of disks")} />}
                    {/* a virtual disk has no health to miss */}
                    {superuser.allowed && noSmartctl && devices.some(d => ["ssd", "hdd"].includes(deviceKind(d))) &&
                        <Alert isInline variant="info" id="storage-no-smartctl"
                               title={_("Install smartmontools on the host to see the health of disks")} />}
                    {failing.length > 0 &&
                        <Alert isInline variant="danger" id="storage-failing" title={failingText(failing.length)}>
                            <p>{_("Back up the data and replace the disk. For details, run:")}</p>
                            {failing.map(name => <Command key={name}>{`sudo smartctl -a /dev/${name}`}</Command>)}
                        </Alert>}
                    <Card id="storage-list" className="ct-card">
                        <CardHeader>
                            <CardTitle component="h1">{_("Storage")}</CardTitle>
                        </CardHeader>
                        <CardBody>
                            <ListingTable variant="compact" aria-label={_("Storage")}
                                          emptyCaption={_("No disks")}
                                          columns={[
                                              { title: _("Name"), header: true, props: { width: 25 } },
                                              _("Type"),
                                              _("Size"),
                                              { title: _("File system"), props: { modifier: "nowrap" } },
                                              { title: _("Mounted at"), props: { modifier: "nowrap" } },
                                              _("Used"),
                                          ]}
                                          rows={rows} />
                        </CardBody>
                    </Card>
                </Stack>
            </PageSection>
        </Page>
    );
};

export const StorageApp = () => {
    useEvent(superuser, "changed");
    const { devices, problem } = useDevices(readDevices);
    // apart from the disks, which do not wait for a server that is gone
    const { devices: shares } = useDevices(readShares);
    const { health, noSmartctl } = useHealth(devices);
    const failing = (devices ?? []).filter(d => health.get(d.name) === false).map(d => d.name);

    useEffect(() => {
        const notifications = failing.length ? [{ type: "error", title: failingText(failing.length), link: "storage" }] : [];
        cockpit.transport.control("notify", { board: "overview:health", notifications });
    }, [failing.length]);

    if (!devices) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {problem
                        ? <EmptyStatePanel title={_("The disks could not be read")} paragraph={problem} />
                        : <EmptyStatePanel title={_("Loading...")} loading />}
                </PageSection>
            </Page>
        );
    }
    return <StoragePage devices={[...devices, ...shares ?? []]} health={health} noSmartctl={noSmartctl} failing={failing} problem={problem} />;
};
