/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The network of the host, as systemd-networkd, NetworkManager and the
 * kernel see it
 */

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
    type Link, type LiveRoute, type Rule,
    hasSettingsHere, isWritable, listFiles, madeHere, managerOf, portFiles, readFile, readRoutes, readRules, readTraffic, relativePath,
    unusedFiles,
} from '../machinedApi/network';
import { fromImage, madeWithNm, readNetwork } from '../machinedApi/networkmanager';
import { type Origin, readOrigins } from '../machinedApi/extensionfiles';
import { type NewKind, FileDialog, LinkDialog, RemoveFileDialog, RemoveLinkDialog } from './dialogs';
import { Loaded } from '../shared/keep';

const _ = cockpit.gettext;

const REFRESH_INTERVAL = 5000;

superuser.reload_page_on_change();

/* Which of the two run */
interface Managers { networkd: boolean, networkManager: boolean }

type Rates = Record<string, { rx: number, tx: number }>;

/* Counts the changes made here, so that what shows files and rules reads them again */
let changes = 0;

/* Poll networkd, NetworkManager, the files of networkd, the rules of policy
 * routing and the traffic counters
 */
/* The files that configuration extensions bring to /etc, by their path */
type Origins = Map<string, Origin>;

function useNetwork() {
    const [links, setLinks] = useState<Link[] | null>(null);
    const [managers, setManagers] = useState<Managers>({ networkd: true, networkManager: false });
    const [rules, setRules] = useState<Rule[]>([]);
    const [files, setFiles] = useState<string[]>([]);
    const [origins, setOrigins] = useState<Origins>(new Map());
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
                const [network, traffic, newFiles, newRules, newOrigins] = await Promise.all([
                    readNetwork(), readTraffic(), listFiles(), readRules().catch(() => []),
                    superuser.allowed ? readOrigins().catch((): Origins => new Map()) : new Map<string, Origin>()]);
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
                setLinks(network.links);
                setManagers({ networkd: network.networkd, networkManager: network.networkManager });
                setRules(newRules);
                setFiles(network.networkd ? newFiles : []);
                setOrigins(newOrigins);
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

    return { links, managers, rules, files, origins, rates, problem, refresh: () => { changes++; setGeneration(g => g + 1) } };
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

/* The words of networkctl */
const stateName = (state: string): string => ({
    routable: _("Routable"),
    degraded: _("Degraded"),
    carrier: _("Carrier"),
    "no-carrier": _("No carrier"),
    enslaved: _("Port"),
    dormant: _("Dormant"),
    off: _("Off"),
    configuring: _("Configuring"),
    configured: _("Configured"),
    failed: _("Failed"),
    unmanaged: _("Unmanaged"),
    "degraded-carrier": _("Degraded carrier"),
    pending: _("Pending"),
    initialized: _("Initialized"),
    linger: _("Lingering"),
}[state] ?? state);

const typeName = (link: Link): string => link.kind || ({ ether: _("Ethernet"), wlan: _("Wi-Fi") }[link.type] ?? link.type);

/* What the rows of the interfaces need besides their own interface: all of
 * them, all files of systemd-networkd that can be changed, and how to read
 * everything again after a change
 */
interface Shared { links: Link[], managers: Managers, files: string[], origins: Origins, refresh: () => void }

const LinkActions = ({ link, links, managers, files, refresh }: { link: Link } & Shared) => {
    const Dialogs = useDialogs();
    const viaNm = managerOf(link) == "NetworkManager";
    const ours = viaNm ? madeWithNm(link) : hasSettingsHere(link, files);
    return (
        <Flex className="network-link-actions">
            <Button variant="secondary" size="sm" id={`network-${link.name}-edit`}
                    isDisabled={!superuser.allowed || !(viaNm || managers.networkd)}
                    onClick={() => Dialogs.show(<LinkDialog link={link} links={links} managers={managers} onDone={refresh} />)}>
                {_("Edit settings")}
            </Button>
            {ours &&
                <Button variant="secondary" isDanger size="sm" id={`network-${link.name}-remove`} isDisabled={!superuser.allowed}
                        onClick={() => Dialogs.show(<RemoveLinkDialog link={link} links={links} onDone={refresh} />)}>
                    {viaNm || madeHere(link) ? _("Delete") : _("Remove settings")}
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

function managerName(link: Link): string {
    const manager = managerOf(link);
    if (manager == "networkd")
        return "systemd-networkd";
    if (manager == "NetworkManager")
        return cockpit.format(_("NetworkManager, connection \"$0\""), link.nm?.connection?.id ?? "");
    return link.nm?.managed ? _("NetworkManager, not connected") : _("None");
}

const LinkDetailsList = ({ link }: { link: Link }) => (
    <DescriptionList isAutoFit className="network-link-details">
        <DescriptionListGroup>
            <DescriptionListTerm>{_("Type")}</DescriptionListTerm>
            <DescriptionListDescription>{typeName(link)}</DescriptionListDescription>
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
            <DescriptionListTerm>{_("Managed by")}</DescriptionListTerm>
            <DescriptionListDescription>{managerName(link)}</DescriptionListDescription>
        </DescriptionListGroup>
        {link.setupState &&
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Setup")}</DescriptionListTerm>
                <DescriptionListDescription>{stateName(link.setupState)}</DescriptionListDescription>
            </DescriptionListGroup>}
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
const FileActions = ({ path, link, files, origins, refresh }: {
    path: string, link?: Link, files: string[], origins: Origins, refresh: () => void
}) => {
    const Dialogs = useDialogs();
    const override = isWritable(path) ? undefined : files.find(f => relativePath(f) == relativePath(path));
    const origin = origins.get(path);
    // changed in its place, the file of an extension would get no more updates
    const shipped = origin?.state == "used";
    const canExtend = /\.(network|netdev|link)$/.test(path);
    return (
        <Flex alignItems={{ default: 'alignItemsCenter' }} rowGap={{ default: 'rowGapXs' }}>
            <strong>{path}</strong>
            {override && <small className="network-subtle">{cockpit.format(_("Overridden by $0"), override)}</small>}
            {origin && (shipped
                ? <Label isCompact className="network-file-shipped">{cockpit.format(_("From extension $0"), origin.extension)}</Label>
                : <Label isCompact color="orange" className="network-file-changed"
                    {...cockpit.manifests.extensions && { onClick: () => cockpit.jump("/extensions") }}>
                    {cockpit.format(_("Replaces the file of extension $0"), origin.extension)}
                </Label>)}
            {shipped && canExtend &&
                <Button variant="link" isInline className="network-file-extend" isDisabled={!superuser.allowed}
                        onClick={() => Dialogs.show(<FileDialog dropinFor={path} onDone={refresh} />)}>
                    {_("Add drop-in")}
                </Button>}
            {!shipped &&
                <Button variant="link" isInline className="network-file-edit" isDisabled={!superuser.allowed}
                        onClick={() => Dialogs.show(<FileDialog path={override ?? path} onDone={refresh} />)}>
                    {isWritable(override ?? path) ? _("Edit") : _("Override")}
                </Button>}
            {isWritable(path) && !origin &&
                <Button variant="link" isInline isDanger className="network-file-delete" isDisabled={!superuser.allowed}
                        onClick={() => Dialogs.show(<RemoveFileDialog path={path} {...(link ? { link } : {})} onDone={refresh} />)}>
                    {_("Delete")}
                </Button>}
        </Flex>
    );
};

/* Where NetworkManager keeps the connection.  Its file is not shown: it
 * holds the secrets of the connection, such as the key of a Wi-Fi network.
 */
const NmConfiguration = ({ link }: { link: Link }) => {
    const connection = link.nm?.connection;
    if (!connection)
        return <p>{_("NetworkManager has no active connection on this interface.")}</p>;
    return (
        <DescriptionList isHorizontal className="network-link-nm">
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Connection")}</DescriptionListTerm>
                <DescriptionListDescription>{connection.id} <small className="network-subtle">{connection.uuid}</small></DescriptionListDescription>
            </DescriptionListGroup>
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Stored in")}</DescriptionListTerm>
                <DescriptionListDescription>
                    {connection.file || _("Memory only")}
                    {fromImage(connection) && <> <Label isCompact>{_("From the image")}</Label></>}
                    {connection.unsaved && <> <Label isCompact color="orange">{_("Not saved permanently")}</Label></>}
                </DescriptionListDescription>
            </DescriptionListGroup>
        </DescriptionList>
    );
};

const LinkConfiguration = ({ link, files, origins, refresh }: { link: Link, files: string[], origins: Origins, refresh: () => void }) => (
    <Stack hasGutter className="network-link-files">
        {managerOf(link) == "NetworkManager" && <NmConfiguration link={link} />}
        {[...link.files, ...portFiles(link, files)].map(path => (
            <div key={path} data-file={path}>
                <FileActions path={path} link={link} files={files} origins={origins} refresh={refresh} />
                <Loaded load={() => readFile(path)} deps={path + link.setupState + changes} />
            </div>
        ))}
    </Stack>
);

/* Files that are there and that no interface uses: for an interface that
 * is not there now, overridden by another file, or not read until the next
 * boot, as a .link file is.
 */
const FilesCard = ({ files, origins, refresh }: { files: string[], origins: Origins, refresh: () => void }) => (
    <Card id="network-files" className="ct-card">
        <CardHeader>
            <CardTitle component="h2">{_("Unused configuration files")}</CardTitle>
        </CardHeader>
        <CardBody>
            <Stack hasGutter className="network-link-files">
                {files.map(path => (
                    <div key={path} data-file={path}>
                        <FileActions path={path} files={files} origins={origins} refresh={refresh} />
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

/* The routes that the interface has now, from whatever put them there.
 * They can only be changed in the settings of the interface, or with the
 * file that has them.
 */
const LinkRoutes = ({ link }: { link: Link }) => {
    const [routes, setRoutes] = useState<LiveRoute[] | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    useEffect(() => {
        readRoutes(link.name).then(setRoutes, ex => setProblem(errorMessage(ex)));
    }, [link.name, link.operationalState]);
    if (problem)
        return <Alert isInline variant="danger" title={_("The routes could not be read")}>{problem}</Alert>;
    if (!routes)
        return <EmptyStatePanel loading />;
    return (
        <ListingTable variant="compact"
                      aria-label={_("Routes")}
                      className="network-link-routes"
                      emptyCaption={_("No routes")}
                      columns={[_("Destination"), _("Gateway"), _("Metric"), _("Table"), _("Scope"), _("Set by")]}
                      rows={routes.map((r, i) => ({
                          columns: [r.type == "unicast" ? r.destination : `${r.type} ${r.destination}`, r.gateway, r.metric, r.table, r.scope,
                              r.protocol],
                          props: { key: i },
                      }))} />
    );
};

function linkRow(link: Link, rates: Rates, shared: Shared): ListingTableRowProps {
    const tabs: NonNullable<React.ComponentProps<typeof ListingPanel>["tabRenderers"]> = [
        { name: _("Details"), renderer: LinkDetails, data: { link, ...shared } },
        { name: _("Configuration"), renderer: LinkConfiguration, data: { link, files: shared.files, origins: shared.origins, refresh: shared.refresh } },
        { name: _("Routes"), renderer: LinkRoutes, data: { link } },
    ];
    if (link.leases)
        tabs.push({ name: _("DHCP leases"), renderer: LinkLeases, data: { link } });

    const rate = rates[link.name];
    const addresses = link.addresses.filter(a => a.scope != "link" && a.scope != "host");

    return {
        columns: [
            { title: link.name, sortKey: link.name },
            { title: typeName(link) },
            { title: addresses.map(a => `${a.address}/${a.prefix}`).join(", ") },
            { title: rate ? cockpit.format_bits_per_sec(rate.tx * 8) : "", props: { className: "network-number" } },
            { title: rate ? cockpit.format_bits_per_sec(rate.rx * 8) : "", props: { className: "network-number" } },
            { title: <Label color={stateColor(link.operationalState)}>{stateName(link.operationalState)}</Label> },
        ],
        expandedContent: <ListingPanel tabRenderers={tabs} />,
        props: { key: link.name, ...({ "data-row-name": link.name } as object) },
    };
}

const LinksCard = ({
    id, title, heading = "h2", links, shared, rates, actions
}: {
    id: string, title: string, heading?: "h1" | "h2", links: Link[], shared: Shared, rates: Rates, actions?: React.ReactNode
}) => (
    <Card id={id} className="ct-card">
        <CardHeader {...(actions ? { actions: { actions } } : {})}>
            <CardTitle component={heading}>{title}</CardTitle>
        </CardHeader>
        <CardBody>
            <ListingTable variant="compact"
                          aria-label={title}
                          emptyCaption={_("No managed interfaces")}
                          columns={[_("Name"), _("Type"), _("IP address"),
                              { title: _("Sending"), props: { className: "network-number" } },
                              { title: _("Receiving"), props: { className: "network-number" } },
                              _("State")]}
                          rows={links.map(l => linkRow(l, rates, shared))} />
        </CardBody>
    </Card>
);

/* Rules of policy routing, besides the three of every host.  This page
 * does not change them.
 */
const RulesCard = ({ rules }: { rules: Rule[] }) => (
    <Card id="network-rules" className="ct-card">
        <CardHeader>
            <CardTitle component="h2">{_("Routing policy rules")}</CardTitle>
        </CardHeader>
        <CardBody>
            <ListingTable variant="compact"
                          aria-label={_("Routing policy rules")}
                          columns={[_("Priority"), _("From"), _("To"), _("Interface"), _("Table"), _("More")]}
                          rows={rules.map((r, i) => ({
                              columns: [String(r.priority), r.from || _("all"), r.to || _("all"),
                                  [r.iif && "in " + r.iif, r.oif && "out " + r.oif].filter(Boolean).join(", "), r.table, r.more],
                              props: { key: i },
                          }))} />
        </CardBody>
    </Card>
);

export const NetworkApp = () => {
    useEvent(superuser, "changed");
    const { links, managers, rules, files, origins, rates, problem, refresh } = useNetwork();

    if (links === null) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {problem
                        ? <EmptyStatePanel title={_("The network could not be read")} paragraph={problem} />
                        : <EmptyStatePanel title={_("Loading...")} loading />}
                </PageSection>
            </Page>
        );
    }

    const shown = links.filter(l => l.type != "loopback");
    return (
        <WithDialogs>
            <NetworkPage links={shown} files={files} origins={origins} unused={unusedFiles(files, links)} rates={rates} problem={problem}
                         managers={managers} rules={rules} refresh={refresh} />
        </WithDialogs>
    );
};

const NetworkPage = ({
    links: shown, files, origins, unused, rates, problem, managers, rules, refresh
}: {
    links: Link[],
    files: string[],
    origins: Origins,
    unused: string[],
    rates: Rates,
    problem: string | null,
    managers: Managers,
    rules: Rule[],
    refresh: () => void
}) => {
    const Dialogs = useDialogs();
    const unmanaged = shown.filter(l => managerOf(l) == "");
    const shared = { links: shown, managers, files, origins, refresh };
    const actions = (managers.networkd || managers.networkManager) && (
        <Flex>
            {managers.networkd &&
                <Button variant="secondary" id="network-add-file" isDisabled={!superuser.allowed}
                        onClick={() => Dialogs.show(<FileDialog onDone={refresh} />)}>
                    {_("Add configuration file")}
                </Button>}
            {(["vlan", "bond", "bridge"] as NewKind[]).map(kind => (
                <Button key={kind} variant={kind == "bridge" ? "primary" : "secondary"} id={"network-add-" + kind}
                        isDisabled={!superuser.allowed}
                        onClick={() => Dialogs.show(<LinkDialog kind={kind} links={shown} managers={managers} onDone={refresh} />)}>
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
                               title={_("The network state could not be refreshed and may be out of date")}>
                            {problem}
                        </Alert>}
                    {superuser.allowed === false &&
                        <Alert isInline variant="info" id="network-limited"
                               title={_("Administrative access is needed to change the network")} />}
                    {!managers.networkd && !managers.networkManager &&
                        <Alert isInline variant="info" id="network-no-manager"
                               title={_("Neither systemd-networkd nor NetworkManager is running")} />}
                    <LinksCard id="network-managed" title={_("Interfaces")} heading="h1" rates={rates} shared={shared} {...actions ? { actions } : {}}
                               links={shown.filter(l => managerOf(l) != "")} />
                    {unmanaged.length > 0 &&
                        <LinksCard id="network-unmanaged" title={_("Unmanaged interfaces")} rates={rates} shared={shared} links={unmanaged} />}
                    {rules.length > 0 && <RulesCard rules={rules} />}
                    {unused.length > 0 && <FilesCard files={unused} origins={origins} refresh={refresh} />}
                </Stack>
            </PageSection>
        </Page>
    );
};
