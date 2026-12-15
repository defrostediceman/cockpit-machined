/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Dialogs that change the configuration of systemd-networkd */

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

import { PersistenceGroup } from '../shared/keep';

import { errorMessage } from '../helpers';
import {
    type AddressMethod, type Dhcp, type FoundSettings, type Link, type NewLink, type Persistence,
    BOND_MODES,
    fileInTheWay, filePath, findFile, formatRouteList, isNetplan, isWritable, linkUsers, madeHere, matchUnclear, networkManagerRuns,
    persistenceOf, readFile, readLinkForm, readLinkSettings, relativePath, removeLink, saveFile, saveLink,
} from '../machinedApi/network';

const _ = cockpit.gettext;

const NETWORK_DIRS = { permanent: "/etc/systemd/network", transient: "/run/systemd/network" };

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
    link, kind, links, onDone
}: {
    link?: Link, kind?: NewKind, links: Link[], onDone: () => void
}) => {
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
    const [routes, setRoutes] = useState("");
    const [parent, setParent] = useState(links[0]?.name ?? "");
    const [vlanId, setVlanId] = useState("");
    const [bondMode, setBondMode] = useState(BOND_MODES[0]);
    const [persistence, setPersistence] = useState<Persistence>("permanent");
    const [errors, setErrors] = useState<Record<string, string>>({});
    // where the settings in the fields come from
    const [found, setFound] = useState<FoundSettings | null>(null);
    const [loading, setLoading] = useState(!create);
    const [nmRuns, setNmRuns] = useState(false);
    const hasPorts = what == "bridge" || what == "bond";

    useEffect(() => {
        networkManagerRuns().then(setNmRuns);
        if (!link)
            return;
        readLinkSettings(link).then(read => {
            const { settings } = read;
            setMethod(settings.method);
            setDhcp(settings.dhcp);
            setAddresses(settings.addresses.join(", "));
            setGateway(settings.gateway);
            setDns(settings.dns.join(", "));
            setMtu(settings.mtu);
            setDhcpServer(settings.dhcpServer);
            setNat(settings.nat);
            setPorts(settings.ports.join(" "));
            setRoutes(formatRouteList(settings.routes));
            setPersistence(read.persistence);
            setFound(read);
            setLoading(false);
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // a file that comes first would leave what is saved here without effect
    const blocked = link ? fileInTheWay(link, persistence) : "";

    function onApply() {
        if (loading || blocked)
            return;
        const read = readLinkForm(
            { name, vlanId, method, dhcp, addresses, gateway, dns, mtu, dhcpServer, nat, ports, routes },
            kind ?? null, what, links.map(l => l.name));
        setErrors(read.errors);
        const settings = read.settings;
        if (!settings)
            return;
        apply(async () => {
            let make: NewLink | null = null;
            if (kind == "vlan") {
                const parentLink = links.find(l => l.name == parent);
                if (!parentLink)
                    throw new Error(_("There is no interface to put the VLAN on"));
                make = { kind, id: Number(vlanId), parent: parentLink };
            } else if (kind == "bond") {
                make = { kind, mode: bondMode };
            } else if (kind == "bridge") {
                make = { kind };
            }
            await saveLink(create ? name : link.name, settings, persistence, make, what);
            onDone();
        });
    }

    const validated = (field: string) => errors[field] ? "error" as const : "default" as const;
    const foreign = !!link && !link.managed && !link.kind;

    return (
        <Modal id={id} isOpen position="top" variant="medium" {...closable}>
            <ModalHeader title={kind ? title(kind) : cockpit.format(_("Settings of $0"), link?.name)} />
            <ModalBody>
                {error && <ModalError dialogError={_("The change could not be made")} dialogErrorDetail={error} />}
                {foreign && nmRuns &&
                    <Alert isInline variant="warning" className="network-dialog-alert"
                           title={_("NetworkManager runs on this host and may configure this interface as well. The two will then work against each other.")} />}
                {blocked &&
                    <Alert isInline variant="danger" className="network-dialog-alert" id={id + "-blocked"}
                           title={isNetplan(blocked)
                               ? cockpit.format(_("netplan configures this interface with $0, which comes before the settings made here. Change it in /etc/netplan instead."), blocked)
                               : cockpit.format(_("$0 configures this interface and comes before the settings made here. Edit that file instead."), blocked)} />}
                {found && found.file && !found.ours && !blocked &&
                    <Alert isInline variant="info" className="network-dialog-alert" id={id + "-other-file"}
                           title={cockpit.format(_("$0 configures this interface now. Saving writes a file of its own for it, which is used in its place."), found.file)}>
                        {_("Settings that there is no field for here are not carried over.")}
                        {found.lost.length > 0 && " " + cockpit.format(_("In that file these are: $0"), found.lost.join(", "))}
                    </Alert>}
                {found && found.ours && found.lost.length > 0 &&
                    <Alert isInline variant="warning" className="network-dialog-alert" id={id + "-lost"}
                           title={cockpit.format(_("$0 has settings that there is no field for here. Saving removes them: $1"),
                                                 found.file, found.lost.join(", "))} />}
                {loading && <EmptyStatePanel loading />}
                {!loading &&
                <Form isHorizontal onSubmit={ev => { ev.preventDefault(); onApply() }}>
                    {create &&
                        <FormGroup label={_("Name")} fieldId={id + "-name"}>
                            <TextInput id={id + "-name"} value={name} validated={validated("name")}
                                       onChange={(_event, value) => setName(value)} />
                            <FormHelper helperTextInvalid={errors.name} />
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
                    <FormGroup label={_("Addresses")} fieldId={id + "-method"}>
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
                                           placeholder="192.168.100.1/24"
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
                                        helperText={method == "manual" && dhcpServer &&
                                            _("They are handed out with DHCP as well. Without any, the clients get the DNS servers that this host uses.")} />
                        </FormGroup>}
                    {method == "manual" &&
                        <FormGroup label={_("Clients on this network")} fieldId={id + "-dhcp-server"} hasNoPaddingTop>
                            <Checkbox id={id + "-dhcp-server"} label={_("Hand out addresses with DHCP")}
                                      isChecked={dhcpServer} onChange={(_event, checked) => setDhcpServer(checked)} />
                            <Checkbox id={id + "-nat"} label={_("Let them reach other networks through this host, with NAT")}
                                      isChecked={nat} onChange={(_event, checked) => setNat(checked)} />
                        </FormGroup>}
                    {method != "none" &&
                        <FormGroup label={_("Routes")} fieldId={id + "-routes"}>
                            <TextInput id={id + "-routes"} value={routes} validated={validated("routes")}
                                       placeholder="10.0.0.0/8 via 192.168.1.1"
                                       onChange={(_event, value) => setRoutes(value)} />
                            <FormHelper helperTextInvalid={errors.routes}
                                        helperText={_("More networks to reach through this interface, separated by commas.")} />
                        </FormGroup>}
                    {hasPorts &&
                        <FormGroup label={_("Ports")} fieldId={id + "-ports"}>
                            <TextInput id={id + "-ports"} value={ports} placeholder="vt-* ve-*" validated={validated("ports")}
                                       onChange={(_event, value) => setPorts(value)} />
                            <FormHelper helperTextInvalid={errors.ports}
                                        helperText={what == "bond"
                                            ? _("Names of the interfaces that make up the bond. For the firewall their traffic is that of the bond: a rule has to name the bond, not its ports.")
                                            : _("Names of the interfaces to attach to the bridge. A * at the end matches the rest of a name: vt-* are virtual machines, ve-* containers. For the firewall their traffic is that of the bridge: a rule has to name the bridge, not its ports.")} />
                        </FormGroup>}
                    <FormGroup label={_("MTU")} fieldId={id + "-mtu"}>
                        <TextInput id={id + "-mtu"} value={mtu} validated={validated("mtu")} placeholder={_("Automatic")}
                                   onChange={(_event, value) => setMtu(value)} />
                        <FormHelper helperTextInvalid={errors.mtu} />
                    </FormGroup>
                    <PersistenceGroup id={id + "-keep"} value={persistence} onChange={setPersistence} {...NETWORK_DIRS} />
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
    const made = madeHere(link);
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
                    <Alert isInline variant="warning" className="network-dialog-alert" id="network-remove-dialog-containers"
                           title={cockpit.format(
                               cockpit.ngettext("The container $0 is set up to use this bridge and will not start without it.",
                                                "The containers $0 are set up to use this bridge and will not start without it.",
                                                users.containers.length),
                               users.containers.join(", "))} />}
                {made
                    ? _("The interface and its configuration are removed. What is attached to it loses its network.")
                    : _("The configuration that was made here is removed. The interface itself stays.")}
                {users && users.ports.length > 0 &&
                    <p id="network-remove-dialog-ports">
                        {cockpit.format(_("Attached to it now: $0"), users.ports.join(", "))}
                    </p>}
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" id="network-remove-dialog-apply" isDisabled={inProgress || !users} isLoading={inProgress}
                        onClick={() => apply(async () => { await removeLink(link); onDone() })}>
                    {made ? _("Delete") : _("Remove")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

/* Edit a configuration file as it is, or with no path, write a new one.
 * This is for everything that the other dialogs have no fields for.
 */
export const FileDialog = ({ path, onDone }: { path?: string, onDone: () => void }) => {
    const Dialogs = useDialogs();
    const { inProgress, error, apply, close, closable } = useApply();
    const id = "network-file-dialog";
    const [name, setName] = useState("");
    const [persistence, setPersistence] = useState<Persistence>(path ? persistenceOf(path) : "permanent");
    const [text, setText] = useState<string | null>(path ? null : "[Match]\nName=\n\n[Network]\n");
    const [nameError, setNameError] = useState<string | null>(null);
    // the file that has the name already, for a new file or an override
    const [existing, setExisting] = useState<string | null>(null);
    // files of systemd itself are overridden by one with the same name
    const override = !!path && !isWritable(path);
    const baseName = path ? path.split("/").pop() ?? "" : name;
    // A file in /etc hides one of the same name in /run, so an existing file
    // is changed where it is.
    const inPlace = !!path && !override;

    useEffect(() => {
        if (path)
            readFile(path).then(setText, () => setText(""));
    }, [path]);

    function onSave() {
        if (text === null)
            return;
        if (!path && !/^[A-Za-z0-9][A-Za-z0-9_.@-]*\.(network|netdev|link)$/.test(name)) {
            setNameError(_("A file name that ends in .network, .netdev or .link"));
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
        });
    }

    return (
        <Modal id={id} isOpen position="top" variant="medium" {...closable}>
            <ModalHeader title={path ? cockpit.format(override ? _("Override $0") : _("Edit $0"), baseName) : _("Add configuration file")} />
            <ModalBody>
                {error && <ModalError dialogError={_("The change could not be made")} dialogErrorDetail={error} />}
                {existing &&
                    <Alert isInline variant="danger" className="network-dialog-alert" id={id + "-existing"}
                           title={cockpit.format(_("There is a file with this name already: $0"), existing)}
                           actionLinks={
                               <AlertActionLink id={id + "-edit-existing"}
                                                onClick={() => {
                                                    Dialogs.close();
                                                    Dialogs.show(<FileDialog key={existing} path={existing} onDone={onDone} />);
                                                }}>
                                   {isWritable(existing) ? _("Edit it instead") : _("Override it instead")}
                               </AlertActionLink>
                           } />}
                {inPlace && isNetplan(path) &&
                    <Alert isInline variant="warning" className="network-dialog-alert" id={id + "-netplan"}
                           title={_("netplan writes this file again from what is in /etc/netplan, at every boot and whenever it is applied. A change made here is lost then. Change /etc/netplan instead.")} />}
                {text !== null && matchUnclear(path ?? name, text) &&
                    <Alert isInline variant="warning" className="network-dialog-alert" id={id + "-match"}
                           title={_("The page cannot tell from the [Match] section which interfaces this file is for. If the change is undone, the addresses and routes of every interface that systemd-networkd does not configure now are put back as they are now.")} />}
                {baseName.endsWith(".link") &&
                    <Alert isInline variant="info" className="network-dialog-alert" id={id + "-link-note"}
                           title={_("A .link file is used when an interface appears, which is usually at the next boot. Nothing changes until then, and the undo does not cover what happens then.")} />}
                {inPlace && baseName.endsWith(".netdev") &&
                    <Alert isInline variant="info" className="network-dialog-alert" id={id + "-netdev-note"}
                           title={_("Some settings of an interface that exists, such as the ID of a VLAN, only change when the interface is deleted and made again.")} />}
                <Form isHorizontal onSubmit={ev => ev.preventDefault()}>
                    {!path &&
                        <FormGroup label={_("File name")} fieldId={id + "-name"}>
                            <TextInput id={id + "-name"} value={name} placeholder="60-example.network"
                                       validated={nameError || existing ? "error" : "default"}
                                       onChange={(_event, value) => { setName(value); setNameError(null); setExisting(null) }} />
                            <FormHelper helperTextInvalid={nameError}
                                        helperText={_("Files are read in the order of their names, and the first one that matches an interface is used.")} />
                        </FormGroup>}
                    <FormGroup label={_("Content")} fieldId={id + "-text"}>
                        <TextArea id={id + "-text"} className="network-file-text" rows={16} resizeOrientation="vertical"
                                  value={text ?? ""} isDisabled={text === null}
                                  onChange={(_event, value) => setText(value)} />
                    </FormGroup>
                    {inPlace
                        ? <FormHelper helperText={cockpit.format(
                            persistenceOf(path) == "transient"
                                ? _("Saved as $0, which is there until the next boot. If the change cuts the connection to this host, it is undone after 30 seconds.")
                                : _("Saved as $0. If the change cuts the connection to this host, it is undone after 30 seconds."), path)} />
                        : <PersistenceGroup id={id + "-keep"} value={persistence}
                                            onChange={p => { setPersistence(p); setExisting(null) }} {...NETWORK_DIRS} />}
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
    const { inProgress, error, apply, close, closable } = useApply();
    // the file that makes a virtual interface takes the interface with it
    const removed = link && path.endsWith(".netdev") ? [link.name] : [];

    return (
        <Modal id="network-remove-file-dialog" isOpen position="top" variant="small" {...closable}>
            <ModalHeader title={cockpit.format(_("Delete $0?"), path.split("/").pop())} titleIconVariant="warning" />
            <ModalBody>
                {error && <ModalError dialogError={_("The change could not be made")} dialogErrorDetail={error} />}
                {removed.length > 0
                    ? cockpit.format(_("$0 is removed, and the interface $1 with it."), path, link?.name)
                    : cockpit.format(_("$0 is removed, and systemd-networkd sets up the interfaces again without it."), path)}
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" id="network-remove-file-dialog-apply" isDisabled={inProgress} isLoading={inProgress}
                        onClick={() => apply(async () => { await saveFile(path, null, removed); onDone() })}>
                    {_("Delete")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
