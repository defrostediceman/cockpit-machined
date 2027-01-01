/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Dialogs that change the network with systemd-networkd or NetworkManager,
 * and the configuration files of systemd-networkd
 */

import React, { useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { TextArea } from "@patternfly/react-core/dist/esm/components/TextArea";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { useDialogs } from 'dialogs.jsx';

import { Command } from '../shared/command';
import { KeepGroup, words } from '../shared/keep';
import { useProblemInView } from '../shared/problem';
import { RestartDialog } from '../shared/restart';

import { errorMessage } from '../helpers';
import {
    type AddressMethod, type Dhcp, type FoundRoutes, type FoundSettings, type Link, type LinkSettings, type Manager, type NewLink, type Persistence, type Route,
    BOND_MODES,
    fileInTheWay, keepRouteExtras, managerOf, parseRouteList, readDropinRoutes, routesHint, routesToAdd, saveDropinRoutes, validRoute, filePath, findFile, formatRouteList, isNetplan, isWritable, linkUsers, madeHere, managerClash, managerTitle, matchUnclear, networkManagerRuns, newLinkManager,
    persistenceOf, readFile, readLinkForm, readLinkSettings, relativePath, removeLink, saveFile, saveLink,
} from '../machinedApi/network';
import {
    type NmFound, addNmLink, fromImage, madeWithNm, mtuSetting, readNmSettings, removeNmLink, saveNmLink
} from '../machinedApi/networkmanager';

const _ = cockpit.gettext;

const keepText = (persistence: Persistence) =>
    cockpit.format(_("Saved in $0. Undone after 30 seconds if the change cuts the connection to the host."),
                   persistence == "permanent" ? "/etc/systemd/network" : "/run/systemd/network");

/* Run a change from a dialog: close when it worked, show why when not.
 * A change comes with an undo that waits for its outcome, so while one
 * runs the dialog stays open and does not start another.  A change that
 * gives "stay" found a reason not to begin, and has said so itself.
 */
export function useApply() {
    const Dialogs = useDialogs();
    const [inProgress, setInProgress] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const running = useRef(false);
    useProblemInView(error);

    async function apply(change: () => Promise<void | "stay">) {
        if (running.current)
            return;
        running.current = true;
        setInProgress(true);
        setError(null);
        try {
            const stay = await change() == "stay";
            running.current = false;
            if (stay)
                setInProgress(false);
            else
                Dialogs.close();
        } catch (ex) {
            running.current = false;
            setError(errorMessage(ex));
            setInProgress(false);
        }
    }

    function close() {
        if (!running.current)
            Dialogs.close();
    }

    // for the Modal: without onClose it has no X and does not listen to Escape
    const closable = inProgress ? {} : { onClose: close };

    return { inProgress, error, apply, close, closable };
}

export type NewKind = NewLink["kind"];

const title = (kind: NewKind) => ({ bridge: _("Add bridge"), bond: _("Add bond"), vlan: _("Add VLAN") })[kind];

/* The settings of an interface, or with "kind", of a new one to make */
export const LinkDialog = ({
    link, kind, links, managers, onDone
}: {
    link?: Link, kind?: NewKind, links: Link[], managers: { networkd: boolean, networkManager: boolean }, onDone: () => void
}) => {
    const Dialogs = useDialogs();
    const { inProgress, error, apply, close, closable } = useApply();
    const create = !link;
    const what = kind ?? link?.kind ?? "";
    const id = "network-link-dialog";

    const [name, setName] = useState("");
    const [method, setMethod] = useState<AddressMethod>("manual");
    const [dhcp, setDhcp] = useState<Dhcp>("ipv4");
    const [addresses, setAddresses] = useState("");
    const [gateway, setGateway] = useState("");
    const [dns, setDns] = useState("");
    const [mtu, setMtu] = useState("");
    const [dhcpServer, setDhcpServer] = useState(false);
    const [nat, setNat] = useState(false);
    const [ports, setPorts] = useState("");
    const [vlanAware, setVlanAware] = useState(false);
    const [vlans, setVlans] = useState("");
    const [routes, setRoutes] = useState("");
    const [parent, setParent] = useState(links[0]?.name ?? "");
    const [vlanId, setVlanId] = useState("");
    const [bondMode, setBondMode] = useState(BOND_MODES[0]);
    const [persistence, setPersistence] = useState<Persistence>("permanent");
    const [errors, setErrors] = useState<Record<string, string>>({});
    useProblemInView(Object.keys(errors).length > 0 && errors);
    // where the settings in the fields come from
    const [found, setFound] = useState<FoundSettings | null>(null);
    const [loading, setLoading] = useState(!create);
    const [nmRuns, setNmRuns] = useState(false);
    const [manager, setManager] = useState<Manager>(link ? managerOf(link) : newLinkManager(links, managers));
    const viaNm = manager == "NetworkManager";
    // what NetworkManager has, for an interface that it configures
    const nmConnection = viaNm ? link?.nm?.connection ?? null : null;
    const [nmFound, setNmFound] = useState<NmFound | null>(null);
    const [readRoutes, setReadRoutes] = useState<Route[]>([]);
    const [readError, setReadError] = useState<string | null>(null);
    // a .network file that is not ours comes first: routes go into a drop-in for it
    const inTheWay = link && !viaNm ? fileInTheWay(link, "transient") || fileInTheWay(link, "permanent") : "";
    const [dropin, setDropin] = useState<FoundRoutes | null>(null);
    const viaDropin = !!inTheWay && !isNetplan(inTheWay) && !!dropin && !dropin.shared;
    const hasPorts = !viaDropin && (what == "bridge" || what == "bond") && (create || !viaNm || madeWithNm(link));

    useEffect(() => {
        networkManagerRuns().then(setNmRuns);
        if (!link)
            return;
        const read = nmConnection
            ? readNmSettings(link, nmConnection).then(nm => {
                setNmFound(nm);
                return { settings: nm.settings, persistence: nm.persistence, file: "", ours: false, lost: [] } as FoundSettings;
            })
            : readLinkSettings(link).then(async found => {
                setFound(found);
                if (!found.file || found.ours)
                    return found;
                // routes of this page may be in a drop-in for the file of someone else
                const added = await readDropinRoutes(link, links);
                setDropin(added);
                const only = !!inTheWay && !isNetplan(inTheWay) && !added.shared;
                return {
                    ...found,
                    persistence: added.routes.length > 0 ? added.persistence : found.persistence,
                    settings: { ...found.settings, routes: only ? added.routes : [...added.fixed, ...added.routes] },
                };
            });
        read.then(read => {
            const { settings } = read;
            setMethod(settings.method);
            setDhcp(settings.dhcp);
            setAddresses(settings.addresses.join(", "));
            setGateway(settings.gateways.join(", "));
            setDns(settings.dns.join(", "));
            setMtu(settings.mtu);
            setDhcpServer(settings.dhcpServer);
            setNat(settings.nat);
            setPorts(settings.ports.join(" "));
            setVlanAware(!!settings.vlans);
            setVlans(settings.vlans?.join(" ") ?? "");
            setRoutes(formatRouteList(settings.routes));
            setReadRoutes(settings.routes);
            setPersistence(read.persistence);
            setLoading(false);
        }, ex => setReadError(errorMessage(ex)));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // a file that comes first would leave what is saved here without effect
    let blocked = "";
    if (viaNm)
        blocked = nmFound?.unsupported ?? "";
    else if (link && !loading && !viaDropin)
        blocked = fileInTheWay(link, persistence);

    const form = { name, vlanId, method, dhcp, addresses, gateway, dns, mtu, dhcpServer: dhcpServer && !viaNm, nat: nat && !viaNm, ports, vlanAware: vlanAware && !viaNm, vlans, vlanLines: found?.settings.vlanLines, routes };
    /* The routes for a drop-in, when they are all that is changed for an
     * interface with a file of someone else; or else null
     */
    function onlyRoutes(settings: LinkSettings | null): Route[] | null {
        return settings && found && dropin && !viaDropin ? routesToAdd(found.settings, settings, dropin) : null;
    }
    const readForm = () => readLinkForm(form, kind ?? null, what, links.map(l => l.name), readRoutes);
    const addsRoutes = !loading && onlyRoutes(readForm().settings) !== null;

    function onApply() {
        if (loading || blocked)
            return;
        if (viaDropin && link) {
            const typed = parseRouteList(routes);
            if (!typed || !typed.every(validRoute)) {
                setErrors({ routes: routesHint() });
                return;
            }
            setErrors({});
            apply(async () => {
                await saveDropinRoutes(link, keepRouteExtras(typed, readRoutes), persistence);
                onDone();
            });
            return;
        }
        const read = readForm();
        setErrors(read.errors);
        const settings = read.settings;
        if (!settings)
            return;
        apply(async () => {
            // a port that is there already is not looked at again
            const joining = kind == "vlan" ? [parent] : settings.ports.filter(p => !links.some(l => l.name == p && l.master == link?.index));
            const clash = managerClash(joining, links, viaNm ? "NetworkManager" : "networkd");
            if (clash)
                throw new Error(clash);
            if (viaNm && link) {
                await saveNmLink(link, settings, persistence);
                onDone();
                return;
            }
            const added = onlyRoutes(settings);
            if (link && added) {
                await saveDropinRoutes(link, added, persistence);
                onDone();
                return;
            }
            let make: NewLink | null = null;
            if (kind == "vlan") {
                const parentLink = links.find(l => l.name == parent);
                if (!parentLink)
                    throw new Error(_("No parent interface was found."));
                make = { kind, id: Number(vlanId), parent: parentLink };
            } else if (kind == "bond") {
                make = { kind, mode: bondMode };
            } else if (kind == "bridge") {
                make = { kind };
            }
            if (viaNm && make)
                await addNmLink(name, settings, persistence, make);
            else
                await saveLink(create ? name : link.name, settings, persistence, make, what);
            onDone();
        });
    }

    const validated = (field: string) => errors[field] ? "error" as const : "default" as const;
    const foreign = !!link && !viaNm && !link.managed && !link.kind;
    const madeElsewhere = !!link && !viaNm && !link.managed && !!link.kind;
    const showMtu = !viaDropin && (!nmConnection || !!mtuSetting(nmConnection.type));
    // a port has no addresses of its own any more
    const losing = hasPorts
        ? links.filter(l => words(ports).includes(l.name) && l.addresses.some(a => a.scope != "link" && a.scope != "host")).map(l => l.name)
        : [];
    const nmKeepHelp = persistence == "permanent"
        ? _("Saved in the NetworkManager connection. Undone after 30 seconds if the change cuts the connection to the host.")
        : create
            ? _("Kept until the next reboot. Undone after 30 seconds if the change cuts the connection to the host.")
            : _("Kept until the next reboot. The saved connection does not change. Undone after 30 seconds if the change cuts the connection to the host.");

    return (
        <Modal id={id} isOpen position="top" variant="medium" {...closable}>
            <ModalHeader title={kind ? title(kind) : cockpit.format(_("Edit settings of $0"), link?.name)} />
            <ModalBody>
                {error && <ModalError dialogError={_("The change could not be made")} dialogErrorDetail={error} />}
                {foreign && nmRuns &&
                    <Alert isInline variant="warning"
                           title={_("NetworkManager may also configure this interface and cause a conflict")} />}
                {readError &&
                    <Alert isInline variant="danger" id={id + "-read-error"}
                           title={_("The settings could not be read")}>{readError}</Alert>}
                {nmConnection &&
                    <Alert isInline variant="info" id={id + "-nm"}
                           title={cockpit.format(_("NetworkManager manages this interface with the connection \"$0\""), nmConnection.id)}>
                        {nmConnection.file ? cockpit.format(_("It is stored in $0."), nmConnection.file) : _("It is not stored in a file.")}
                    </Alert>}
                {nmConnection && fromImage(nmConnection) && persistence == "permanent" &&
                    <Alert isInline variant="warning" id={id + "-nm-image"}
                           title={_("A permanent change creates a copy that gets no updates from newer images")}>
                        {_("This connection comes with the system image. A change until the next reboot does not create a copy.")}
                    </Alert>}
                {nmFound && nmFound.lost.length > 0 && !blocked &&
                    <Alert isInline variant="warning" id={id + "-nm-lost"}
                           title={cockpit.format(_("Saving removes settings that this dialog does not support: $0"),
                                                 nmFound.lost.join(", "))} />}
                {blocked && viaNm &&
                    <Alert isInline variant="danger" id={id + "-blocked"} title={blocked} />}
                {blocked && !viaNm &&
                    <Alert isInline variant="danger" id={id + "-blocked"}
                           title={isNetplan(blocked)
                               ? cockpit.format(_("Change this interface in /etc/netplan, because netplan configures it with $0"), blocked)
                               : cockpit.format(_("Edit $0 instead, because it overrides the settings made here"), blocked)}
                           actionLinks={!isNetplan(blocked) &&
                               <AlertActionLink id={id + "-edit-blocked"}
                                                onClick={() => {
                                                    Dialogs.close();
                                                    Dialogs.show(<FileDialog path={blocked} onDone={onDone} />);
                                                }}>
                                   {isWritable(blocked) ? _("Edit that file") : _("Override that file")}
                               </AlertActionLink>} />}
                {viaDropin &&
                    <Alert isInline variant="info" id={id + "-dropin"}
                           title={cockpit.format(_("Only routes can be added here, because $0 configures this interface"), inTheWay)}>
                        {_("Added routes are saved in a drop-in. To change anything else, edit or override the file.")}
                        {dropin && dropin.fixed.length > 0 &&
                            <p id={id + "-fixed-routes"}>{cockpit.format(_("Routes in the file: $0"), formatRouteList(dropin.fixed))}</p>}
                    </Alert>}
                {madeElsewhere &&
                    <Alert isInline variant="warning" id={id + "-elsewhere"}
                           title={_("Other software manages this interface")}>
                        {_("This can be a container engine or a VPN. Changes may conflict with it.")}
                    </Alert>}
                {found && addsRoutes &&
                    <Alert isInline variant="info" id={id + "-adds-routes"}
                           title={cockpit.format(_("The routes are saved in a drop-in for $0, which stays in use"), found.file)} />}
                {found && found.file && !found.ours && !blocked && !viaDropin && !addsRoutes && !loading &&
                    <Alert isInline variant="info" id={id + "-other-file"}
                           title={cockpit.format(_("Saving creates a new file, which this interface uses instead of $0"), found.file)}>
                        {dropin && !dropin.shared && _("If only routes are added, they are saved in a drop-in and the file stays in use.") + " "}
                        {_("Settings that this dialog does not support are not copied.")}
                        {found.lost.length > 0 && " " + cockpit.format(_("Not copied: $0"), found.lost.join(", "))}
                    </Alert>}
                {found && found.ours && found.lost.length > 0 &&
                    <Alert isInline variant="warning" id={id + "-lost"}
                           title={cockpit.format(_("Saving removes settings of $0 that this dialog does not support: $1"),
                                                 found.file, found.lost.join(", "))} />}
                {loading && !readError && <EmptyStatePanel loading />}
                {!loading &&
                <Form isHorizontal onSubmit={ev => { ev.preventDefault(); onApply() }} onChange={() => setErrors({})}>
                    {create &&
                        <FormGroup label={_("Name")} fieldId={id + "-name"}>
                            <TextInput id={id + "-name"} value={name} validated={validated("name")}
                                       onChange={(_event, value) => setName(value)} />
                            <FormHelper helperTextInvalid={errors.name} />
                        </FormGroup>}
                    {create && managers.networkd && managers.networkManager &&
                        <FormGroup label={_("Managed by")} fieldId={id + "-manager"}>
                            <FormSelect id={id + "-manager"} value={manager} onChange={(_event, value) => setManager(value as Manager)}>
                                {(["networkd", "NetworkManager"] as const).map(m => <FormSelectOption key={m} value={m} label={managerTitle(m)} />)}
                            </FormSelect>
                        </FormGroup>}
                    {kind == "vlan" &&
                        <>
                            <FormGroup label={_("Parent interface")} fieldId={id + "-parent"}>
                                <FormSelect id={id + "-parent"} value={parent} onChange={(_event, value) => setParent(value)}>
                                    {links.map(l => <FormSelectOption key={l.name} value={l.name} label={l.name} />)}
                                </FormSelect>
                            </FormGroup>
                            <FormGroup label={_("VLAN ID")} fieldId={id + "-vlan-id"}>
                                <TextInput id={id + "-vlan-id"} value={vlanId} validated={validated("vlanId")}
                                           onChange={(_event, value) => setVlanId(value)} />
                                <FormHelper helperTextInvalid={errors.vlanId} />
                            </FormGroup>
                        </>}
                    {kind == "bond" &&
                        <FormGroup label={_("Mode")} fieldId={id + "-bond-mode"}>
                            <FormSelect id={id + "-bond-mode"} value={bondMode} onChange={(_event, value) => setBondMode(value)}>
                                {BOND_MODES.map(m => <FormSelectOption key={m} value={m} label={m} />)}
                            </FormSelect>
                        </FormGroup>}
                    {!viaDropin &&
                    <>
                        <FormGroup label={_("Address method")} fieldId={id + "-method"}>
                            <FormSelect id={id + "-method"} value={method}
                                    onChange={(_event, value) => setMethod(value as AddressMethod)}>
                                <FormSelectOption value="manual" label={_("Manual")} />
                                <FormSelectOption value="dhcp" label={_("Automatic (DHCP)")} />
                                <FormSelectOption value="none" label={_("None")} />
                            </FormSelect>
                        </FormGroup>
                        {method == "manual" &&
                        <>
                            <FormGroup label={_("IP addresses")} fieldId={id + "-addresses"}>
                                <TextInput id={id + "-addresses"} value={addresses} validated={validated("addresses")}
                                           placeholder="10.0.20.1/24"
                                           onChange={(_event, value) => setAddresses(value)} />
                                <FormHelper helperTextInvalid={errors.addresses} />
                            </FormGroup>
                            <FormGroup label={_("Gateway")} fieldId={id + "-gateway"}>
                                <TextInput id={id + "-gateway"} value={gateway} validated={validated("gateway")}
                                           onChange={(_event, value) => setGateway(value)} />
                                <FormHelper helperTextInvalid={errors.gateway} />
                            </FormGroup>
                        </>}
                        {method != "none" &&
                        <FormGroup label={_("DNS servers")} fieldId={id + "-dns"}>
                            <TextInput id={id + "-dns"} value={dns} validated={validated("dns")}
                                       onChange={(_event, value) => setDns(value)} />
                            <FormHelper helperTextInvalid={errors.dns}
                                        helperText={method == "manual" && form.dhcpServer &&
                                            _("Also sent to DHCP clients. If empty, clients get the DNS servers of the host.")} />
                        </FormGroup>}
                        {method == "manual" && !viaNm &&
                        <FormGroup label={_("Clients on this network")} fieldId={id + "-dhcp-server"} hasNoPaddingTop isStack>
                            <Checkbox id={id + "-dhcp-server"} label={_("Hand out addresses with DHCP")}
                                      isChecked={dhcpServer} onChange={(_event, checked) => setDhcpServer(checked)} />
                            <Checkbox id={id + "-nat"} label={_("Allow access to other networks through the host (NAT)")}
                                      isChecked={nat} onChange={(_event, checked) => setNat(checked)} />
                        </FormGroup>}
                    </>}
                    {(viaDropin || method != "none") &&
                        <FormGroup label={_("Routes")} fieldId={id + "-routes"}>
                            <TextInput id={id + "-routes"} value={routes} validated={validated("routes")}
                                       placeholder="10.0.0.0/8 via 192.0.2.1"
                                       onChange={(_event, value) => setRoutes(value)} />
                            <FormHelper helperTextInvalid={errors.routes}
                                        helperText={_("Separate several routes with commas. Options: metric, table, scope and onlink.")} />
                        </FormGroup>}
                    {hasPorts &&
                        <FormGroup label={_("Ports")} fieldId={id + "-ports"}>
                            <TextInput id={id + "-ports"} value={ports} placeholder={viaNm ? "enp1s0" : "vt-* ve-*"} validated={validated("ports")}
                                       onChange={(_event, value) => setPorts(value)} />
                            <FormHelper helperTextInvalid={errors.ports}
                                        helperText={what == "bond"
                                            ? _("Interfaces that form the bond. Firewall rules must name the bond, not its ports.")
                                            : viaNm
                                                ? _("Interfaces to attach to the bridge. VMs can only join bridges that systemd-networkd manages. Firewall rules must name the bridge, not its ports.")
                                                : _("Interfaces to attach to the bridge, such as vt-* for all VMs or ve-* for all containers. Firewall rules must name the bridge, not its ports.")} />
                            {losing.length > 0 &&
                                <Alert isInline isPlain variant="warning" id={id + "-ports-addresses"}
                                       title={cockpit.format(_("Ports lose their addresses: $0"), losing.join(", "))}>
                                    {_("To keep access to the host, enter the address and gateway above.")}
                                </Alert>}
                        </FormGroup>}
                    {hasPorts && !viaNm && what == "bridge" && (create || madeHere(link)) &&
                        <FormGroup label={_("VLANs")} fieldId={id + "-vlan-aware"} hasNoPaddingTop>
                            <Checkbox id={id + "-vlan-aware"} label={_("Keep VLANs apart")}
                                      description={_("Each VM can have its own VLAN. Untagged traffic is VLAN 1.")}
                                      isChecked={vlanAware} onChange={(_event, checked) => setVlanAware(checked)} />
                        </FormGroup>}
                    {hasPorts && !viaNm && what == "bridge" && vlanAware &&
                        <FormGroup label={_("Tagged VLANs")} fieldId={id + "-vlans"}>
                            <TextInput id={id + "-vlans"} value={vlans} placeholder="10 20-29" validated={validated("vlans")}
                                       onChange={(_event, value) => setVlans(value)} />
                            <FormHelper helperTextInvalid={errors.vlans}
                                        helperText={_("VLANs that the ports carry with a tag, such as to a switch.")} />
                        </FormGroup>}
                    {showMtu &&
                        <FormGroup label={_("MTU")} fieldId={id + "-mtu"}>
                            <TextInput id={id + "-mtu"} value={mtu} validated={validated("mtu")} placeholder={_("Automatic")}
                                       onChange={(_event, value) => setMtu(value)} />
                            <FormHelper helperTextInvalid={errors.mtu} />
                        </FormGroup>}
                    <KeepGroup id={id + "-keep"} value={persistence} onChange={setPersistence}
                               helperText={viaNm ? nmKeepHelp : keepText(persistence)} />
                </Form>}
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" id={id + "-apply"} isDisabled={inProgress || loading || !!blocked} isLoading={inProgress}
                        onClick={onApply}>
                    {create ? _("Add") : _("Save")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

/* Take away what this page configured for an interface */
export const RemoveLinkDialog = ({ link, links, onDone }: { link: Link, links: Link[], onDone: () => void }) => {
    const { inProgress, error, apply, close, closable } = useApply();
    const viaNm = madeWithNm(link);
    const made = viaNm || madeHere(link);
    // what uses an interface that goes away: its ports, and the containers on a bridge
    const [users, setUsers] = useState<{ ports: string[], containers: string[] } | null>(made ? null : { ports: [], containers: [] });

    useEffect(() => {
        if (made)
            linkUsers(link, links).then(setUsers, () => setUsers({ ports: [], containers: [] }));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return (
        <Modal id="network-remove-dialog" isOpen position="top" variant="small" {...closable}>
            <ModalHeader title={cockpit.format(made ? _("Delete $0?") : _("Remove the settings of $0?"), link.name)}
                         titleIconVariant="warning" />
            <ModalBody>
                {error && <ModalError dialogError={_("The change could not be made")} dialogErrorDetail={error} />}
                {users && users.containers.length > 0 &&
                    <Alert isInline variant="warning" id="network-remove-dialog-containers"
                           title={cockpit.format(
                               cockpit.ngettext("The container $0 uses this bridge and will not start without it",
                                                "The containers $0 use this bridge and will not start without it",
                                                users.containers.length),
                               users.containers.join(", "))} />}
                <p>
                    {made
                        ? _("This deletes the interface and its configuration. Everything attached to it loses its network.")
                        : _("This removes the settings made on this page. The interface stays.")}
                </p>
                {viaNm && link.kind != "vlan" &&
                    <p id="network-remove-dialog-nm">
                        {_("The ports return to their previous connections. A port without one uses DHCP.")}
                    </p>}
                {users && users.ports.length > 0 &&
                    <p id="network-remove-dialog-ports">
                        {cockpit.format(_("Currently attached: $0"), users.ports.join(", "))}
                    </p>}
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" id="network-remove-dialog-apply" isDisabled={inProgress || !users} isLoading={inProgress}
                        onClick={() => apply(async () => { await (viaNm ? removeNmLink(link) : removeLink(link)); onDone() })}>
                    {made ? _("Delete") : _("Remove")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

/* A file or a drop-in, by its name.  udev reads a .link file when the
 * interface appears, which for most is when the host starts.
 */
const isLinkFile = (name: string) => /\.link(\.d\/[^/]+)?$/.test(name);

const LinkFileRestartDialog = () => (
    <RestartDialog name={_("the host")} reboot>
        <Command>sudo systemctl reboot</Command>
    </RestartDialog>
);

/* Edit a configuration file as it is, or with no path, write a new one:
 * under a name that is asked for, or as a drop-in for another file.
 * This is for everything that the other dialogs have no fields for.
 */
export const FileDialog = ({ path, dropinFor, onDone }: { path?: string, dropinFor?: string, onDone: () => void }) => {
    const Dialogs = useDialogs();
    const { inProgress, error, apply, close, closable } = useApply();
    const id = "network-file-dialog";
    const [name, setName] = useState(dropinFor ? relativePath(dropinFor) + ".d/50-local.conf" : "");
    const [persistence, setPersistence] = useState<Persistence>(path ? persistenceOf(path) : "permanent");
    const [text, setText] = useState<string | null>(
        path ? null : !dropinFor ? "[Match]\nName=\n\n[Network]\n" : dropinFor.endsWith(".network") ? "[Network]\n" : "");
    const [readError, setReadError] = useState<string | null>(null);
    const [nameError, setNameError] = useState<string | null>(null);
    // the file that has the name already, for a new file or an override
    const [existing, setExisting] = useState<string | null>(null);
    // files of systemd itself are overridden by one with the same name
    const override = !!path && !isWritable(path);
    const baseName = path ? path.split("/").pop() ?? "" : name;
    const isLink = isLinkFile(path ?? name);
    // A file in /etc hides one of the same name in /run, so an existing file
    // is changed where it is.
    const inPlace = !!path && !override;
    useProblemInView(existing, nameError);

    useEffect(() => {
        if (path)
            readFile(path).then(setText, ex => setReadError(errorMessage(ex)));
    }, [path]);

    function onSave() {
        if (text === null)
            return;
        if (!path && !dropinFor && !/^[A-Za-z0-9][A-Za-z0-9_.@-]*\.(network|netdev|link)$/.test(name)) {
            setNameError(_("Enter a file name that ends in .network, .netdev or .link."));
            return;
        }
        const target = inPlace ? path : filePath(persistence, path ? relativePath(path) : name);
        apply(async () => {
            // A new file would replace one with its name without a word, or
            // never be read because of one in another directory.
            const there = inPlace ? null : await findFile(path ? relativePath(path) : name);
            if (there && there != path) {
                setExisting(there);
                return "stay";
            }
            await saveFile(target, text);
            onDone();
            // one in /run is gone after a restart
            if (isLink && persistenceOf(target) == "permanent") {
                Dialogs.close();
                Dialogs.show(<LinkFileRestartDialog />);
                return "stay";
            }
        });
    }

    return (
        <Modal id={id} isOpen position="top" variant="medium" {...closable}>
            <ModalHeader title={path
                ? cockpit.format(override ? _("Override $0") : _("Edit $0"), baseName)
                : dropinFor ? cockpit.format(_("Add drop-in for $0"), dropinFor.split("/").pop()) : _("Add configuration file")} />
            <ModalBody>
                {error && <ModalError dialogError={_("The change could not be made")} dialogErrorDetail={error} />}
                {readError &&
                    <Alert isInline variant="danger" id={id + "-read-error"}
                           title={_("The file could not be read")}>{readError}</Alert>}
                {existing &&
                    <Alert isInline variant="danger" id={id + "-existing"}
                           title={cockpit.format(_("A file with this name already exists: $0"), existing)}
                           actionLinks={
                               <AlertActionLink id={id + "-edit-existing"}
                                                onClick={() => {
                                                    Dialogs.close();
                                                    Dialogs.show(<FileDialog key={existing} path={existing} onDone={onDone} />);
                                                }}>
                                   {isWritable(existing) ? _("Edit that file") : _("Override that file")}
                               </AlertActionLink>
                           } />}
                {inPlace && isNetplan(path) &&
                    <Alert isInline variant="warning" id={id + "-netplan"}
                           title={_("Change /etc/netplan instead")}>
                        {_("netplan overwrites this file at every reboot and when it is applied.")}
                    </Alert>}
                {text !== null && matchUnclear(path ?? name, text) &&
                    <Alert isInline variant="warning" id={id + "-match"}
                           title={_("The [Match] section does not show which interfaces this file is for")}>
                        {_("An undo restores the addresses and routes of all interfaces that systemd-networkd does not manage.")}
                    </Alert>}
                {isLink &&
                    <Alert isInline variant="info" id={id + "-link-note"}
                           title={persistence == "permanent"
                               ? _("A .link file takes effect at the next reboot")
                               : _("Until the next reboot, this file only affects new interfaces")}>
                        {_("There is no automatic undo.")}
                    </Alert>}
                {(path || dropinFor) && /\.netdev(\.d\/[^/]+)?$/.test(path ?? name) &&
                    <Alert isInline variant="info" id={id + "-netdev-note"}
                           title={_("Some settings, such as a VLAN ID, only change when the interface is deleted and created again")} />}
                {dropinFor &&
                    <Alert isInline variant="info" id={id + "-dropin-note"}
                           title={cockpit.format(_("$0 stays in use and gets updates"), dropinFor)}>
                        {cockpit.format(_("Enter only additions and changes. Saved as $0."), filePath(persistence, name))}
                    </Alert>}
                <Form isHorizontal onSubmit={ev => ev.preventDefault()}>
                    {!path && !dropinFor &&
                        <FormGroup label={_("File name")} fieldId={id + "-name"}>
                            <TextInput id={id + "-name"} value={name} placeholder="60-example.network"
                                       validated={nameError || existing ? "error" : "default"}
                                       onChange={(_event, value) => { setName(value); setNameError(null); setExisting(null) }} />
                            <FormHelper helperTextInvalid={nameError}
                                        helperText={_("An interface uses the first file that matches it, in the order of the file names.")} />
                        </FormGroup>}
                    <FormGroup label={_("Content")} fieldId={id + "-text"}>
                        <TextArea id={id + "-text"} className="network-file-text" rows={16} resizeOrientation="vertical"
                                  value={text ?? ""} isDisabled={text === null}
                                  onChange={(_event, value) => setText(value)} />
                    </FormGroup>
                    {inPlace
                        ? <FormHelper helperText={cockpit.format(isLink
                            ? _("Saved as $0.")
                            : persistenceOf(path) == "transient"
                                ? _("Saved as $0 until the next reboot. Undone after 30 seconds if the change cuts the connection to the host.")
                                : _("Saved as $0. Undone after 30 seconds if the change cuts the connection to the host."), path)} />
                        : <KeepGroup id={id + "-keep"} value={persistence} helperText={isLink ? cockpit.format(_("Saved as $0."), filePath(persistence, name)) : keepText(persistence)}
                                     onChange={p => { setPersistence(p); setExisting(null) }} />}
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" id={id + "-apply"} isDisabled={inProgress || text === null} isLoading={inProgress}
                        onClick={onSave}>
                    {_("Save")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

/* "link" is the interface that uses the file, if one does */
export const RemoveFileDialog = ({ path, link, onDone }: { path: string, link?: Link, onDone: () => void }) => {
    const Dialogs = useDialogs();
    const { inProgress, error, apply, close, closable } = useApply();
    // one in /run would be gone after a reboot anyway
    const needsReboot = isLinkFile(path) && persistenceOf(path) == "permanent";
    // the file that makes a virtual interface takes the interface with it
    const removed = link && path.endsWith(".netdev") ? [link.name] : [];

    const onDelete = () => apply(async () => {
        await saveFile(path, null, removed);
        onDone();
        if (needsReboot) {
            Dialogs.close();
            Dialogs.show(<LinkFileRestartDialog />);
            return "stay";
        }
    });

    return (
        <Modal id="network-remove-file-dialog" isOpen position="top" variant="small" {...closable}>
            <ModalHeader title={cockpit.format(_("Delete $0?"), path.split("/").pop())} titleIconVariant="warning" />
            <ModalBody>
                {error && <ModalError dialogError={_("The change could not be made")} dialogErrorDetail={error} />}
                <p>
                    {cockpit.format(removed.length > 0
                        ? _("This deletes $0 and the interface $1. Everything attached to it loses its network.")
                        : needsReboot
                            ? _("This deletes $0. The change takes effect at the next reboot.")
                            : _("This deletes $0. The interfaces are then set up without it."), path, link?.name)}
                </p>
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" id="network-remove-file-dialog-apply" isDisabled={inProgress} isLoading={inProgress}
                        onClick={onDelete}>
                    {_("Delete")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
