/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The zones of the firewall */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";

import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { ListingTable } from "cockpit-components-table.jsx";
import { useDialogs } from 'dialogs.jsx';
import { superuser } from "superuser.js";

import type { Persistence } from '../shared/rollback';
import { errorMessage } from '../shared/util';
import {
    type Firewall, type FirewallState, type FirewallTable, type Interface, type Verdict, type Zone,
    LockoutError, PERMANENT_FILE, PRIVATE_NETWORKS, PROTOCOLS, SERVICES, TRANSIENT_FILE, UNIT,
    applyFirewall, idleZone, isRest, listInterfaces, portNames, probeUrl, readFirewall, readForwarding, zoneFromFields,
} from './engine';

const _ = cockpit.gettext;

/* A function, as the translations are loaded after the code of the page */
const verdicts = (): Record<Verdict, string> => ({
    reject: _("Reject"),
    drop: _("Drop"),
    accept: _("Accept"),
});

/* What the kernel has now: the interfaces, and whether it passes traffic on for others */
interface Host { links: Interface[], forwards: boolean }

/* What the undo does for a change of the zones.  The connection that this
 * page has stays open whatever the zones say, so only a new one can tell.
 */
const undoText = () => probeUrl()
    ? _("After the change, this page makes a new connection to the host. If that does not get through, the change is undone after 30 seconds.")
    : _("The undo cannot check this change: this page does not reach the host directly, and the connection that it has stays open whatever the zones say.");

/* Makes a change of the zones for a dialog.  While the change is on its
 * way, the dialog cannot be closed and does not start another.  When the
 * check of how this page is reached has something against the change, the
 * dialog can ask for it anyway.
 */
function useApply(state: FirewallState, onDone: () => void) {
    const Dialogs = useDialogs();
    const [inProgress, setInProgress] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [refusal, setRefusal] = useState<string | null>(null);
    // this counts at once, where the state only follows with the next rendering
    const running = useRef(false);

    async function run(firewall: Firewall, persistence: Persistence, force = false) {
        if (running.current)
            return;
        running.current = true;
        setInProgress(true);
        setError(null);
        setRefusal(null);
        try {
            await applyFirewall(firewall, persistence, { from: state, force });
            onDone();
            Dialogs.close();
        } catch (ex) {
            if (ex instanceof LockoutError)
                setRefusal(ex.message);
            else
                setError(errorMessage(ex));
            setInProgress(false);
        } finally {
            running.current = false;
        }
    }

    const close = () => {
        if (!running.current)
            Dialogs.close();
    };
    const forget = useCallback(() => setRefusal(null), []);

    return { inProgress, error, refusal, run, close, forget };
}

const Problems = ({ id, apply, onAnyway }: { id: string, apply: ReturnType<typeof useApply>, onAnyway: () => void }) => (
    <>
        {apply.error && <ModalError dialogError={_("The change could not be made")} dialogErrorDetail={apply.error} />}
        {apply.refusal &&
            <Alert variant="warning" isInline title={_("The change was not made")}
                   actionLinks={<AlertActionLink id={id + "-anyway"} onClick={onAnyway}>{_("Apply anyway")}</AlertActionLink>}>
                <p>{apply.refusal}</p>
            </Alert>}
    </>
);

/* Where a change of the zones goes: for good, or until the next boot.  The
 * group that the dialogs for the network have promises their undo, which
 * is not the one that a firewall gets.
 */
const KeepGroup = ({ id, value, onChange }: { id: string, value: Persistence, onChange: (p: Persistence) => void }) => (
    <FormGroup label={_("Keep")} isInline hasNoPaddingTop fieldId={id + "-permanent"}>
        <Radio id={id + "-permanent"} name={id} label={_("Permanently")}
               isChecked={value == "permanent"} onChange={() => onChange("permanent")} />
        <Radio id={id + "-transient"} name={id} label={_("Until the next boot")}
               isChecked={value == "transient"} onChange={() => onChange("transient")} />
        <FormHelper helperText={cockpit.format(_("Written to $0."), value == "permanent" ? PERMANENT_FILE : TRANSIENT_FILE) + " " + undoText()} />
    </FormGroup>
);

const ZoneDialog = ({
    state, zone, host, onDone
}: {
    state: FirewallState, zone?: Zone, host: Host, onDone: () => void
}) => {
    const id = "firewall-zone-dialog";
    const [name, setName] = useState(zone?.name ?? "");
    const [interfaces, setInterfaces] = useState(zone?.interfaces.join(" ") ?? "");
    const [incoming, setIncoming] = useState<Verdict>(zone?.incoming ?? "reject");
    const [allowed, setAllowed] = useState(zone?.allowed.join(", ") ?? "");
    const [forwardTo, setForwardTo] = useState(zone?.forwardTo.join(" ") ?? "");
    const [blocked, setBlocked] = useState(zone?.blocked?.join(", ") ?? "");
    const [masquerade, setMasquerade] = useState(zone?.masquerade ?? false);
    const [persistence, setPersistence] = useState<Persistence>(state.persistence ?? "permanent");
    const [errors, setErrors] = useState<Record<string, string>>({});
    const apply = useApply(state, onDone);

    // what was refused is not what the fields say once they change
    const { forget } = apply;
    useEffect(forget, [forget, name, interfaces, incoming, allowed, forwardTo, blocked, masquerade, persistence]);

    const others = state.firewall.zones.filter(z => z.name != zone?.name);

    function onApply(force = false) {
        const { zone: changed, errors } = zoneFromFields({ name, interfaces, incoming, allowed, forwardTo, blocked, masquerade }, others, zone?.name);
        setErrors(errors);
        if (!changed)
            return;
        // other zones that pointed at the old name follow the new one
        const zones = state.firewall.zones.map(z => z.name == zone?.name
            ? changed
            : { ...z, forwardTo: z.forwardTo.map(t => zone && t == zone.name ? changed.name : t) });
        apply.run({ zones: zone ? zones : [...zones, changed] }, persistence, force);
    }

    const validated = (field: string) => errors[field] ? "error" as const : "default" as const;

    // the interfaces that traffic arrives on: for the rules, that of a port arrives on what it is a port of
    const present = host.links.filter(l => l.name != "lo" && !l.master).map(l => l.name);
    const ports = portNames(interfaces, host.links).map(({ name, masters }) => cockpit.format(
        name.endsWith("*")
            ? _("$0 only matches ports of $1. Their traffic arrives on $1, so this zone would not filter it: name $1 here.")
            : _("$0 is a port of $1. Its traffic arrives on $1, so this zone would not filter it: name $1 here."),
        name, masters.join(", ")));
    // a zone for all other interfaces also has those of guests
    const cutsGuests = interfaces.trim() == "*" && !forwardTo.trim() && host.forwards;

    return (
        <Modal id={id} isOpen position="top" variant="medium" onClose={apply.close}>
            <ModalHeader title={zone ? cockpit.format(_("Zone $0"), zone.name) : _("Add zone")} />
            <ModalBody>
                <Problems id={id} apply={apply} onAnyway={() => onApply(true)} />
                <Form isHorizontal onSubmit={ev => { ev.preventDefault(); onApply() }}>
                    <FormGroup label={_("Name")} fieldId={id + "-name"}>
                        <TextInput id={id + "-name"} value={name} validated={validated("name")}
                                   onChange={(_event, value) => setName(value)} />
                        <FormHelper helperTextInvalid={errors.name} />
                    </FormGroup>
                    <FormGroup label={_("Interfaces")} fieldId={id + "-interfaces"}>
                        <TextInput id={id + "-interfaces"} value={interfaces} validated={validated("interfaces")}
                                   placeholder="br0 wg*"
                                   onChange={(_event, value) => setInterfaces(value)} />
                        <FormHelper helperTextInvalid={errors.interfaces}
                                    helperText={cockpit.format(_("Only interfaces in a zone are filtered. A * alone is every interface that is in no other zone. The host has: $0"), present.join(", "))} />
                        <FormHelper variant="warning" helperText={ports.join(" ")} />
                    </FormGroup>
                    <FormGroup label={_("Incoming")} fieldId={id + "-incoming"}>
                        <FormSelect id={id + "-incoming"} value={incoming}
                                    onChange={(_event, value) => setIncoming(value as Verdict)}>
                            <FormSelectOption value="reject" label={_("Reject what is not allowed")} />
                            <FormSelectOption value="drop" label={_("Drop what is not allowed")} />
                            <FormSelectOption value="accept" label={_("Accept everything")} />
                        </FormSelect>
                        <FormHelper helperText={_("Connections from this zone to this host. Answers to its own connections, pings and the answers to the DHCPv6 client of this host always pass.")} />
                    </FormGroup>
                    {incoming != "accept" &&
                        <FormGroup label={_("Allowed")} fieldId={id + "-allowed"}>
                            <TextInput id={id + "-allowed"} value={allowed} validated={validated("allowed")}
                                       placeholder="ssh, cockpit, 8080/tcp, 5000/tcp@192.168.1.20"
                                       onChange={(_event, value) => setAllowed(value)} />
                            <FormHelper helperTextInvalid={errors.allowed}
                                        helperText={cockpit.format(_("With an address or a network after an @, only from there. Services: $0. Protocols: $1"),
                                                                   Object.keys(SERVICES).join(", "), Object.keys(PROTOCOLS).join(", "))} />
                        </FormGroup>}
                    <FormGroup label={_("Forward to")} fieldId={id + "-forward"}>
                        <TextInput id={id + "-forward"} value={forwardTo} validated={validated("forwardTo")}
                                   placeholder={others.map(z => z.name).join(" ") || "any"}
                                   onChange={(_event, value) => setForwardTo(value)} />
                        <FormHelper helperTextInvalid={errors.forwardTo}
                                    helperText={_("The zones that this one may reach through this host, its own name for between its interfaces. Empty for none. Ports that are published to guests always pass.")} />
                        {cutsGuests &&
                            <FormHelper variant="warning"
                                        helperText={_("This host routes for others, such as guests on bridges. With this zone they lose DHCP, DNS and their way through the host, unless a zone with their interfaces allows \"dhcp, dns\" and forwards them.")} />}
                    </FormGroup>
                    {forwardTo.trim() &&
                        <FormGroup label={_("But never to")} fieldId={id + "-blocked"}>
                            <TextInput id={id + "-blocked"} value={blocked} validated={validated("blocked")}
                                       placeholder="192.168.0.0/16"
                                       onChange={(_event, value) => setBlocked(value)} />
                            <FormHelper helperTextInvalid={errors.blocked}
                                        helperText={_("Networks that this zone does not reach through this host, whatever it may forward to.")} />
                            <Button variant="link" isInline id={id + "-blocked-private"}
                                    onClick={() => setBlocked(PRIVATE_NETWORKS.join(", "))}>
                                {_("Fill in all private networks")}
                            </Button>
                        </FormGroup>}
                    <FormGroup label={_("NAT")} fieldId={id + "-masquerade"} hasNoPaddingTop>
                        <Checkbox id={id + "-masquerade"} isChecked={masquerade}
                                  label={_("Hide the IPv4 traffic that this host forwards out through this zone behind the address of this host")}
                                  onChange={(_event, checked) => setMasquerade(checked)} />
                    </FormGroup>
                    <KeepGroup id={id + "-keep"} value={persistence} onChange={setPersistence} />
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" id={id + "-apply"} isDisabled={apply.inProgress} isLoading={apply.inProgress} onClick={() => onApply()}>
                    {zone ? _("Save") : _("Add")}
                </Button>
                <Button variant="link" isDisabled={apply.inProgress} onClick={apply.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

const RemoveZoneDialog = ({ state, zone, onDone }: { state: FirewallState, zone: Zone, onDone: () => void }) => {
    const id = "firewall-zone-remove-dialog";
    const apply = useApply(state, onDone);

    function onRemove(force = false) {
        const zones = state.firewall.zones.filter(z => z.name != zone.name)
                .map(z => ({ ...z, forwardTo: z.forwardTo.filter(t => t != zone.name) }));
        apply.run({ zones }, state.persistence ?? "permanent", force);
    }

    return (
        <Modal id={id} isOpen position="top" variant="small" onClose={apply.close}>
            <ModalHeader title={cockpit.format(_("Delete zone $0?"), zone.name)} titleIconVariant="warning" />
            <ModalBody>
                <Problems id={id} apply={apply} onAnyway={() => onRemove(true)} />
                {isRest(zone)
                    ? _("Interfaces that are in no other zone are not filtered by this firewall anymore.")
                    : state.firewall.zones.some(isRest)
                        ? cockpit.format(_("The interfaces $0 fall to the zone for all others."), zone.interfaces.join(", "))
                        : cockpit.format(_("The interfaces $0 are not filtered by this firewall anymore."), zone.interfaces.join(", "))}
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" id={id + "-apply"} isDisabled={apply.inProgress} isLoading={apply.inProgress}
                        onClick={() => onRemove()}>
                    {_("Delete")}
                </Button>
                <Button variant="link" isDisabled={apply.inProgress} onClick={apply.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

/* The zones are written down but their rules are not loaded, or are not
 * the rules that this version of the page makes of them: put the zones into
 * effect as they are, the way every change of them goes.
 */
const LoadDialog = ({ state, rewrite, onDone }: { state: FirewallState, rewrite?: boolean, onDone: () => void }) => {
    const id = "firewall-load-dialog";
    const apply = useApply(state, onDone);
    const load = (force = false) => apply.run(state.firewall, state.persistence ?? "permanent", force);

    return (
        <Modal id={id} isOpen position="top" variant="small" onClose={apply.close}>
            <ModalHeader title={rewrite ? _("Write the rules again?") : _("Load the zones?")} />
            <ModalBody>
                <Problems id={id} apply={apply} onAnyway={() => load(true)} />
                <p>
                    {rewrite
                        ? _("The rules are made anew from the zones as they are listed, and loaded in the place of those that are there.")
                        : _("The rules of the zones are not loaded, so this firewall filters nothing. Loading them puts the zones into effect as they are listed.")}
                </p>
                <p>{undoText()}</p>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" id={id + "-apply"} isDisabled={apply.inProgress} isLoading={apply.inProgress}
                        onClick={() => load()}>
                    {rewrite ? _("Write") : _("Load")}
                </Button>
                <Button variant="link" isDisabled={apply.inProgress} onClick={apply.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const ZonesCard = ({
    generation, polls, tables, onChange
}: {
    generation: number, polls: number, tables: FirewallTable[] | null | undefined, onChange: () => void
}) => {
    const Dialogs = useDialogs();
    const [state, setState] = useState<FirewallState | null>(null);
    const [changes, setChanges] = useState(0);
    // what the kernel has now, to pick from and to hold the zones against
    const [host, setHost] = useState<Host | null>(null);
    // the rules of the table change with the zones
    const refresh = () => { setChanges(c => c + 1); onChange() };

    useEffect(() => {
        let gone = false;
        readFirewall().then(s => { if (!gone) setState(s); });
        return () => { gone = true };
    }, [generation, changes]);

    // Interfaces come and go, and become ports, without a change to the rules
    useEffect(() => {
        let gone = false;
        Promise.all([listInterfaces(), readForwarding()])
                .then(([links, forwards]) => { if (!gone) setHost({ links, forwards }); }, () => null);
        return () => { gone = true };
    }, [polls, changes]);

    // Someone else may change the zones: another session, or the unit when
    // it loads the permanent ones again.  The first word about a file is
    // how it is now, which was just read.
    useEffect(() => {
        const files = [PERMANENT_FILE, TRANSIENT_FILE].map(path => {
            const file = cockpit.file(path, { superuser: "try" });
            let known: string | null | undefined;
            file.watch((_content, tag) => {
                if (known !== undefined && tag !== known)
                    setChanges(c => c + 1);
                known = tag;
            }, { read: false });
            return file;
        });
        return () => files.forEach(file => file.close());
    }, []);

    // null while it is not known yet
    const access = superuser.allowed;
    const zones = state?.firewall.zones ?? [];
    const noNft = state?.problem == "no-nft";
    const editable = !!access && !!state && !state.unreadable && !noNft;
    const firewalld = !!state?.firewalld || !!tables?.some(t => t.name == "firewalld");
    // what is not there cannot be loaded, but a table without zones is worth a word
    const loaded = state && (state.active || zones.length > 0 || state.unreadable) ? state.active : null;
    const present: Host = host ?? { links: [], forwards: false };

    function idle(zone: Zone) {
        const why = state && host && idleZone(state.firewall, zone, host.links);
        if (!why)
            return null;
        return (
            <Label isCompact color="orange" className="firewall-zone-idle">
                {why.masters.length > 0
                    ? cockpit.format(_("only ports of $0"), why.masters.join(", "))
                    : _("matches no interface")}
            </Label>
        );
    }

    return (
        <Card id="firewall-zones" className="ct-card">
            <CardHeader actions={{
                actions: (
                    <>
                        {state && loaded === false && zones.length > 0 &&
                            <Button variant="secondary" id="firewall-zones-load" isDisabled={!editable}
                                    onClick={() => Dialogs.show(<LoadDialog state={state} onDone={refresh} />)}>
                                {_("Load")}
                            </Button>}
                        <Button variant="primary" id="firewall-add-zone" isDisabled={!editable}
                                onClick={() => state && Dialogs.show(<ZoneDialog state={state} host={present} onDone={refresh} />)}>
                            {_("Add zone")}
                        </Button>
                    </>
                )
            }}>
                <CardTitle component="h2">
                    <Flex alignItems={{ default: 'alignItemsCenter' }}>
                        <span>{_("Firewall zones")}</span>
                        {loaded !== null &&
                            <Label id="firewall-zones-state" color={loaded ? "green" : "red"}>
                                {loaded ? _("active") : _("not loaded")}
                            </Label>}
                        {state?.persistence == "transient" &&
                            <Label id="firewall-zones-transient" color="orange">{_("until the next boot")}</Label>}
                    </Flex>
                </CardTitle>
            </CardHeader>
            <CardBody>
                {noNft && zones.length > 0 &&
                    <Alert id="firewall-zones-no-nft" variant="warning" isInline title={_("nftables is not installed")} />}
                {state?.unreadable && (state.readError === null || access) &&
                    <Alert id="firewall-zones-unreadable" variant="warning" isInline
                           title={state.readError === null
                               ? cockpit.format(_("The zones in $0 cannot be read by this version of the page, so they are not changed here."), state.unreadable)
                               : cockpit.format(_("$0 could not be read, so the zones are not changed here."), state.unreadable)}>
                        {state.readError && <p>{state.readError}</p>}
                    </Alert>}
                {state && state.failure !== null &&
                    <Alert id="firewall-zones-failure" variant="danger" isInline
                           title={cockpit.format(_("$0, which loads the permanent zones, has failed"), UNIT)}>
                        {state.failure && <p className="firewall-unit-said">{state.failure}</p>}
                    </Alert>}
                {state?.outdated && loaded &&
                    <Alert id="firewall-zones-outdated" variant="info" isInline
                           title={cockpit.format(_("The rules in $0 are not what this version of the page makes of the zones. The next change writes them anew."),
                                                 state.persistence == "transient" ? TRANSIENT_FILE : PERMANENT_FILE)}
                           {...editable && {
                               actionLinks: (
                                   <AlertActionLink id="firewall-zones-rewrite"
                                                    onClick={() => Dialogs.show(<LoadDialog state={state} rewrite onDone={refresh} />)}>
                                       {_("Write them again now")}
                                   </AlertActionLink>
                               )
                           }} />}
                {firewalld &&
                    <Alert id="firewall-zones-firewalld" variant="info" isInline
                           title={_("firewalld filters on this host as well. What a zone allows here can still be closed there.")} />}
                <ListingTable variant="compact"
                              aria-label={_("Firewall zones")}
                              emptyCaption={access === null || !state
                                  ? _("Loading...")
                                  : noNft
                                      ? _("nftables is not installed")
                                      : !access
                                          ? _("Administrative access is needed to see the firewall")
                                          : state.unreadable
                                              ? _("No zones that can be shown")
                                              : _("No zones. Interfaces that are in no zone are not filtered here.")}
                              columns={[
                                  _("Zone"), _("Interfaces"), _("Incoming"), _("Allowed"), _("Forward to"), _("Never to"), _("NAT"),
                                  { title: "", props: { screenReaderText: _("Actions") } },
                              ]}
                              rows={!state
                                  ? []
                                  : zones.map(z => ({
                                      columns: [
                                          { title: z.name },
                                          { title: <>{isRest(z) ? _("all others") : z.interfaces.join(", ")} {idle(z)}</> },
                                          { title: verdicts()[z.incoming] },
                                          { title: z.incoming == "accept" ? "" : z.allowed.join(", ") },
                                          { title: z.forwardTo.join(", ") },
                                          { title: z.forwardTo.length > 0 ? (z.blocked ?? []).join(", ") : "" },
                                          { title: z.masquerade ? _("yes") : "" },
                                          {
                                              title: (
                                                  <Flex justifyContent={{ default: 'justifyContentFlexEnd' }}>
                                                      <Button variant="secondary" size="sm" className="firewall-zone-edit" isDisabled={!editable}
                                                              onClick={() => Dialogs.show(<ZoneDialog state={state} zone={z} host={present} onDone={refresh} />)}>
                                                          {_("Edit")}
                                                      </Button>
                                                      <Button variant="danger" size="sm" className="firewall-zone-remove" isDisabled={!editable}
                                                              onClick={() => Dialogs.show(<RemoveZoneDialog state={state} zone={z} onDone={refresh} />)}>
                                                          {_("Delete")}
                                                      </Button>
                                                  </Flex>
                                              ),
                                          },
                                      ],
                                      props: { key: z.name, ...({ "data-row-name": z.name } as object) },
                                  }))} />
            </CardBody>
        </Card>
    );
};
