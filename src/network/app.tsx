/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The network of the host, as systemd-networkd and nftables see it */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingPanel } from 'cockpit-components-listing-panel.jsx';
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { WithDialogs, useDialogs } from 'dialogs.jsx';
import { useEvent } from "hooks";
import { superuser } from "superuser.js";
import { distanceToNow } from 'timeformat';

import { errorMessage } from '../helpers';
import {
    type Link,
    hasSettingsHere, isWritable, listFiles, listLinks, madeHere, portFiles, readFile, readTraffic, relativePath, unusedFiles,
} from '../machinedApi/network';
import { type NewKind, FileDialog, LinkDialog, RemoveFileDialog, RemoveLinkDialog } from './dialogs';
import { Loaded } from '../shared/keep';

const _ = cockpit.gettext;

const REFRESH_INTERVAL = 5000;

superuser.reload_page_on_change();

type Rates = Record<string, { rx: number, tx: number }>;

/* Counts the changes made here, so that what shows files and rules reads them again */
let changes = 0;

/* Poll networkd, its files and the traffic counters */
function useNetwork() {
    const [links, setLinks] = useState<Link[] | null>(null);
    const [files, setFiles] = useState<string[]>([]);
    const [rates, setRates] = useState<Rates>({});
    const [problem, setProblem] = useState<string | null>(null);

    const [generation, setGeneration] = useState(0);

    useEffect(() => {
        let previous: { at: number, traffic: Rates } | null = null;
        let stopped = false;

        async function refresh() {
            if (cockpit.hidden)
                return;
            try {
                const [newLinks, traffic, newFiles] = await Promise.all([listLinks(), readTraffic(), listFiles()]);
                if (stopped)
                    return;
                const at = performance.now();
                if (previous) {
                    const seconds = (at - previous.at) / 1000;
                    const newRates: Rates = {};
                    for (const name in traffic) {
                        const before = previous.traffic[name];
                        if (before && seconds > 0) {
                            newRates[name] = {
                                rx: Math.max(0, traffic[name].rx - before.rx) / seconds,
                                tx: Math.max(0, traffic[name].tx - before.tx) / seconds,
                            };
                        }
                    }
                    setRates(newRates);
                }
                previous = { at, traffic };
                setLinks(newLinks);
                setFiles(newFiles);
                setProblem(null);
            } catch (ex) {
                if (!stopped)
                    setProblem(errorMessage(ex));
            }
        }

        refresh();
        const timer = window.setInterval(refresh, REFRESH_INTERVAL);
        return () => {
            stopped = true;
            window.clearInterval(timer);
        };
    }, [generation]);

    return { links, files, rates, problem, refresh: () => { changes++; setGeneration(g => g + 1) } };
}

const stateColor = (state: string) => {
    if (state == "routable" || state == "configured")
        return "green";
    if (state == "failed")
        return "red";
    if (state == "degraded" || state == "configuring" || state == "carrier")
        return "orange";
    return "grey";
};

/* What the rows of the interfaces need besides their own interface: all of
 * them, all files of systemd-networkd that can be changed, and how to read
 * everything again after a change
 */
interface Shared { links: Link[], files: string[], refresh: () => void }

const LinkActions = ({ link, links, files, refresh }: { link: Link } & Shared) => {
    const Dialogs = useDialogs();
    const ours = hasSettingsHere(link, files);
    return (
        <Flex className="network-link-actions">
            <Button variant="secondary" size="sm" id={`network-${link.name}-edit`} isDisabled={!superuser.allowed}
                    onClick={() => Dialogs.show(<LinkDialog link={link} links={links} onDone={refresh} />)}>
                {_("Edit settings")}
            </Button>
            {ours &&
                <Button variant="danger" size="sm" id={`network-${link.name}-remove`} isDisabled={!superuser.allowed}
                        onClick={() => Dialogs.show(<RemoveLinkDialog link={link} links={links} onDone={refresh} />)}>
                    {madeHere(link) ? _("Delete") : _("Remove settings")}
                </Button>}
        </Flex>
    );
};

const LinkDetails = ({ link, ...shared }: { link: Link } & Shared) => (
    <>
        <LinkActions link={link} {...shared} />
        <LinkDetailsList link={link} />
    </>
);

const LinkDetailsList = ({ link }: { link: Link }) => (
    <DescriptionList isAutoFit className="network-link-details">
        <DescriptionListGroup>
            <DescriptionListTerm>{_("Type")}</DescriptionListTerm>
            <DescriptionListDescription>{link.kind || link.type}</DescriptionListDescription>
        </DescriptionListGroup>
        {link.mac &&
            <DescriptionListGroup>
                <DescriptionListTerm>{_("MAC address")}</DescriptionListTerm>
                <DescriptionListDescription>{link.mac}</DescriptionListDescription>
            </DescriptionListGroup>}
        <DescriptionListGroup>
            <DescriptionListTerm>{_("MTU")}</DescriptionListTerm>
            <DescriptionListDescription>{link.mtu}</DescriptionListDescription>
        </DescriptionListGroup>
        {(link.model || link.driver) &&
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Device")}</DescriptionListTerm>
                <DescriptionListDescription>{link.model || link.driver}</DescriptionListDescription>
            </DescriptionListGroup>}
        <DescriptionListGroup>
            <DescriptionListTerm>{_("Setup")}</DescriptionListTerm>
            <DescriptionListDescription>{link.setupState}</DescriptionListDescription>
        </DescriptionListGroup>
        <DescriptionListGroup>
            <DescriptionListTerm>{_("Addresses")}</DescriptionListTerm>
            <DescriptionListDescription>
                {link.addresses.length == 0
                    ? _("None")
                    : link.addresses.map(a => (
                        <div key={a.address}>
                            {a.address}/{a.prefix} <small className="network-subtle">{a.source}</small>
                        </div>
                    ))}
            </DescriptionListDescription>
        </DescriptionListGroup>
        {link.dns.length > 0 &&
            <DescriptionListGroup>
                <DescriptionListTerm>{_("DNS")}</DescriptionListTerm>
                <DescriptionListDescription>{link.dns.join(", ")}</DescriptionListDescription>
            </DescriptionListGroup>}
    </DescriptionList>
);

/* A file by its path, with what can be done to it.  "link" is the
 * interface that uses it, if one does.  "files" are all files that can be
 * changed: one of them with the same name is there to take the place of a
 * file of systemd itself, and does so once the interface is set up again.
 * For a .link file that is at the next boot.
 */
const FileActions = ({ path, link, files, refresh }: { path: string, link?: Link, files: string[], refresh: () => void }) => {
    const Dialogs = useDialogs();
    const override = isWritable(path) ? undefined : files.find(f => relativePath(f) == relativePath(path));
    return (
        <Flex alignItems={{ default: 'alignItemsCenter' }}>
            <strong>{path}</strong>
            {override && <small className="network-subtle">{cockpit.format(_("overridden by $0"), override)}</small>}
            <Button variant="link" isInline className="network-file-edit" isDisabled={!superuser.allowed}
                    onClick={() => Dialogs.show(<FileDialog path={override ?? path} onDone={refresh} />)}>
                {isWritable(override ?? path) ? _("Edit") : _("Override")}
            </Button>
            {isWritable(path) &&
                <Button variant="link" isInline isDanger className="network-file-delete" isDisabled={!superuser.allowed}
                        onClick={() => Dialogs.show(<RemoveFileDialog path={path} {...(link ? { link } : {})} onDone={refresh} />)}>
                    {_("Delete")}
                </Button>}
        </Flex>
    );
};

const LinkConfiguration = ({ link, files, refresh }: { link: Link, files: string[], refresh: () => void }) => (
    <Stack hasGutter className="network-link-files">
        {[...link.files, ...portFiles(link, files)].map(path => (
            <div key={path} data-file={path}>
                <FileActions path={path} link={link} files={files} refresh={refresh} />
                <Loaded load={() => readFile(path)} deps={path + link.setupState + changes} />
            </div>
        ))}
    </Stack>
);

/* Files that are there and that no interface uses: for an interface that
 * is not there now, overridden by another file, or not read until the next
 * boot, as a .link file is.
 */
const FilesCard = ({ files, refresh }: { files: string[], refresh: () => void }) => (
    <Card id="network-files" className="ct-card">
        <CardHeader>
            <CardTitle component="h2">{_("Configuration files that no interface uses now")}</CardTitle>
        </CardHeader>
        <CardBody>
            <Stack hasGutter className="network-link-files">
                {files.map(path => (
                    <div key={path} data-file={path}>
                        <FileActions path={path} files={files} refresh={refresh} />
                    </div>
                ))}
            </Stack>
        </CardBody>
    </Card>
);

const LinkLeases = ({ link }: { link: Link }) => (
    <ListingTable variant="compact"
                  aria-label={_("DHCP leases")}
                  emptyCaption={_("No leases")}
                  columns={[_("Address"), _("Host name"), _("MAC address"), _("Expires")]}
                  rows={(link.leases ?? []).map(l => ({
                      columns: [l.address, l.hostname, l.mac, l.expires ? distanceToNow(l.expires / 1000) : ""],
                      props: { key: l.address },
                  }))} />
);

function linkRow(link: Link, rates: Rates, shared: Shared): ListingTableRowProps {
    const tabs: NonNullable<React.ComponentProps<typeof ListingPanel>["tabRenderers"]> = [
        { name: _("Details"), renderer: LinkDetails, data: { link, ...shared } },
        { name: _("Configuration"), renderer: LinkConfiguration, data: { link, files: shared.files, refresh: shared.refresh } },
    ];
    if (link.leases)
        tabs.push({ name: _("DHCP leases"), renderer: LinkLeases, data: { link } });

    const rate = rates[link.name];
    const addresses = link.addresses.filter(a => a.scope != "link" && a.scope != "host");

    return {
        columns: [
            { title: link.name, sortKey: link.name },
            { title: link.kind || link.type },
            { title: addresses.map(a => `${a.address}/${a.prefix}`).join(", ") },
            { title: rate ? cockpit.format_bits_per_sec(rate.tx * 8) : "", props: { className: "network-number" } },
            { title: rate ? cockpit.format_bits_per_sec(rate.rx * 8) : "", props: { className: "network-number" } },
            { title: <Label color={stateColor(link.operationalState)}>{link.operationalState}</Label> },
        ],
        expandedContent: <ListingPanel tabRenderers={tabs} />,
        props: { key: link.name, ...({ "data-row-name": link.name } as object) },
    };
}

const LinksCard = ({
    id, title, links, shared, rates, empty, actions
}: {
    id: string, title: string, links: Link[], shared: Shared, rates: Rates, empty: string, actions?: React.ReactNode
}) => (
    <Card id={id} className="ct-card">
        <CardHeader {...(actions ? { actions: { actions } } : {})}>
            <CardTitle component="h2">{title}</CardTitle>
        </CardHeader>
        <CardBody>
            <ListingTable variant="compact"
                          aria-label={title}
                          emptyCaption={empty}
                          columns={[_("Name"), _("Type"), _("IP address"), _("Sending"), _("Receiving"), _("State")]}
                          rows={links.map(l => linkRow(l, rates, shared))} />
        </CardBody>
    </Card>
);

export const NetworkApp = () => {
    useEvent(superuser, "changed");
    const { links, files, rates, problem, refresh } = useNetwork();

    if (links === null) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {problem
                        ? <EmptyStatePanel title={_("systemd-networkd is not available")} paragraph={problem} />
                        : <EmptyStatePanel title={_("Loading...")} loading />}
                </PageSection>
            </Page>
        );
    }

    const shown = links.filter(l => l.type != "loopback");
    return (
        <WithDialogs>
            <NetworkPage links={shown} files={files} unused={unusedFiles(files, links)} rates={rates} problem={problem}
                         refresh={refresh} />
        </WithDialogs>
    );
};

const NetworkPage = ({
    links: shown, files, unused, rates, problem, refresh
}: {
    links: Link[], files: string[], unused: string[], rates: Rates, problem: string | null, refresh: () => void
}) => {
    const Dialogs = useDialogs();
    const shared = { links: shown, files, refresh };
    const actions = (
        <Flex>
            <Button variant="secondary" id="network-add-file" isDisabled={!superuser.allowed}
                    onClick={() => Dialogs.show(<FileDialog onDone={refresh} />)}>
                {_("Add configuration file")}
            </Button>
            {(["vlan", "bond", "bridge"] as NewKind[]).map(kind => (
                <Button key={kind} variant={kind == "bridge" ? "primary" : "secondary"} id={"network-add-" + kind}
                        isDisabled={!superuser.allowed}
                        onClick={() => Dialogs.show(<LinkDialog kind={kind} links={shown} onDone={refresh} />)}>
                    {{ vlan: _("Add VLAN"), bond: _("Add bond"), bridge: _("Add bridge") }[kind]}
                </Button>
            ))}
        </Flex>
    );

    return (
        <Page id="network" className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <Stack hasGutter>
                    {problem &&
                        <Alert isInline variant="danger" id="network-problem"
                               title={_("The state of the network could not be read. What is shown here is from before.")}>
                            {problem}
                        </Alert>}
                    {superuser.allowed === false &&
                        <Alert isInline variant="info" id="network-limited"
                               title={_("Administrative access is needed to change the network.")} />}
                    <LinksCard id="network-managed" title={_("Interfaces")} rates={rates} shared={shared} actions={actions}
                               links={shown.filter(l => l.managed)}
                               empty={_("systemd-networkd manages no interface")} />
                    <LinksCard id="network-unmanaged" title={_("Unmanaged interfaces")} rates={rates} shared={shared}
                               links={shown.filter(l => !l.managed)}
                               empty={_("No other interfaces")} />
                    {unused.length > 0 && <FilesCard files={unused} refresh={refresh} />}
                </Stack>
            </PageSection>
        </Page>
    );
};
