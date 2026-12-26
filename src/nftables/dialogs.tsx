/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The dialogs for one rule, chain or set, as nftables has them */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { TextArea } from "@patternfly/react-core/dist/esm/components/TextArea";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";

import { FormHelper } from 'cockpit-components-form-helper.jsx';

import type { Persistence } from '../shared/rollback';
import { KeepGroup, NftText, Problems, useApply } from './apply';
import type { FirewallState, Interface } from './engine';
import { PROTOCOLS, SERVICES } from './names';
import { type Action, type Chain, type NamedSet, type Rule, type Ruleset, type SetType, HOOKS, formatRule, invalidRule, invalidRuleset, isHook } from './rules';
import { PortWarning, arriving } from './rule-wizard';
import { renameSet, words } from './wizard';

const _ = cockpit.gettext;

/* What the kernel hands to the chains that have its names */
export const hookText = (name: string): string => {
    switch (name) {
    case "prerouting": return _("port forwarding, before all other rules");
    case "input": return _("traffic to this host");
    case "forward": return _("traffic through this host");
    case "output": return _("traffic from this host");
    case "postrouting": return _("masquerading of outgoing traffic");
    default: return "";
    }
};

const copy = (ruleset: Ruleset): Ruleset => structuredClone(ruleset);

/* The frame of the three dialogs: `make` gives the firewall as the fields
 * want it, or says what is wrong with them. */
const EditDialog = ({
    id, title, label, state, make, changed, onDone, children
}: {
    id: string, title: string, label: string, state: FirewallState, make: () => Ruleset | string, changed: unknown[], onDone: () => void, children: React.ReactNode
}) => {
    const [persistence, setPersistence] = useState<Persistence>(state.persistence ?? "permanent");
    const [wrong, setWrong] = useState<string | null>(null);
    const apply = useApply(state, onDone);
    const { forget } = apply;
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => { forget(); setWrong(null) }, [forget, persistence, ...changed]);

    function onApply(force = false) {
        const next = make();
        const problem = typeof next == "string" ? next : invalidRuleset(next);
        setWrong(problem);
        if (typeof next != "string" && !problem)
            apply.run(next, persistence, force);
    }

    return (
        <Modal id={id} isOpen position="top" variant="medium" onClose={apply.close}>
            <ModalHeader title={title} />
            <ModalBody>
                <Problems id={id} apply={apply} onAnyway={() => onApply(true)} />
                {wrong && <Alert id={id + "-wrong"} variant="danger" isInline title={wrong} />}
                <Form isHorizontal onSubmit={ev => { ev.preventDefault(); onApply() }}>
                    {children}
                    <KeepGroup id={id + "-keep"} value={persistence} onChange={setPersistence} />
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" id={id + "-apply"} isDisabled={apply.inProgress} isLoading={apply.inProgress} onClick={() => onApply()}>{label}</Button>
                <Button variant="link" isDisabled={apply.inProgress} onClick={apply.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

const Field = ({
    id, label, value, onChange, placeholder, helper, children
}: {
    id: string, label: string, value: string, onChange: (value: string) => void, placeholder?: string, helper?: string, children?: React.ReactNode
}) => (
    <FormGroup label={label} fieldId={id}>
        <TextInput id={id} value={value} {...(placeholder ? { placeholder } : {})} onChange={(_event, value) => onChange(value)} />
        <FormHelper helperText={helper} />
        {children}
    </FormGroup>
);

const Select = ({ id, label, value, onChange, options }: { id: string, label: string, value: string, onChange: (value: string) => void, options: [string, string][] }) => (
    <FormGroup label={label} fieldId={id}>
        <FormSelect id={id} value={value} onChange={(_event, value) => onChange(value)}>
            {options.map(([value, text]) => <FormSelectOption key={value} value={value} label={text} />)}
        </FormSelect>
    </FormGroup>
);

const LogField = ({ id, label, value, onChange }: { id: string, label: string, value: boolean, onChange: (value: boolean) => void }) => (
    <FormGroup label={_("Log")} fieldId={id} hasNoPaddingTop>
        <Checkbox id={id} label={label} isChecked={value} onChange={(_event, value) => onChange(value)}
                  description={_("Up to about 10 packets per second, listed under \"Logged packets\" while this page is open")} />
    </FormGroup>
);

/* One rule with everything that it can have; a new one without `index` */
export const RuleDialog = ({
    state, chain, index, links, onDone
}: {
    state: FirewallState, chain: Chain, index?: number, links: Interface[], onDone: () => void
}) => {
    const id = "firewall-rule-dialog";
    const { ruleset } = state;
    const { name } = chain;
    const old = index === undefined ? undefined : chain.rules[index];
    const isNat = name == "prerouting" || name == "postrouting";
    const list = (items: string[] | undefined) => items?.join(", ") ?? "";
    const own = ruleset.chains.filter(c => !isHook(c.name) && c.name != name).map(c => c.name);

    const [iif, setIif] = useState(list(old?.iif));
    const [oif, setOif] = useState(list(old?.oif));
    const [from, setFrom] = useState(list(old?.from));
    const [to, setTo] = useState(list(old?.to));
    const [services, setServices] = useState(list(old?.services));
    const [ct, setCt] = useState<string>(old?.ct ?? "");
    const [family, setFamily] = useState<string>(old?.family ?? "");
    const [action, setAction] = useState<string>(old?.action.type ?? (name == "prerouting" ? "dnat" : name == "postrouting" ? "masquerade" : "accept"));
    const [target, setTarget] = useState(old?.action.type == "jump" ? old.action.chain : own[0] ?? "");
    const [address, setAddress] = useState(old?.action.type == "dnat" ? old.action.address : "");
    const [port, setPort] = useState(old?.action.type == "dnat" ? String(old.action.port ?? "") : "");
    const [comment, setComment] = useState(old?.comment ?? "");
    const [log, setLog] = useState(!!old?.log);
    const [place, setPlace] = useState(String((index ?? chain.rules.length) + 1));

    function rule(): Rule {
        const lists = { iif, oif, from, to, services };
        const fields = Object.fromEntries(Object.entries(lists).map(([field, text]) => [field, words(text)] as const)
                .filter(([, items]) => items.length > 0));
        const what: Action = action == "jump"
            ? { type: "jump", chain: target }
            : action == "dnat"
                ? { type: "dnat", address: address.trim(), ...(port.trim() ? { port: Number(port) } : {}) }
                : { type: action as "accept" };
        return {
            ...fields,
            ...(ct ? { ct: ct as "replies" } : {}),
            ...(family ? { family: family as "ip" } : {}),
            ...(old?.fromHost ? { fromHost: true as const } : {}),
            action: what,
            ...(comment.trim() ? { comment: comment.trim() } : {}),
            ...(log ? { log } : {}),
        };
    }

    function make() {
        const next = copy(ruleset);
        const rules = next.chains.find(c => c.name == name)?.rules;
        const last = chain.rules.length + (index === undefined ? 1 : 0);
        if (!rules || !/^\d+$/.test(place) || Number(place) < 1 || Number(place) > last)
            return cockpit.format(_("The place is a number from 1 to $0"), last);
        const wrong = invalidRule(ruleset, name, rule());
        if (wrong)
            return wrong;
        if (index !== undefined)
            rules.splice(index, 1);
        rules.splice(Number(place) - 1, 0, rule());
        return next;
    }

    const actions: [string, string][] = [
        ["accept", _("Accept")],
        ...(isNat
            ? []
            : [["reject", _("Reject: the sender is notified")], ["drop", _("Drop: no response is sent")]] as [string, string][]),
        ...(name == "prerouting" ? [["dnat", _("Forward to another address")]] as [string, string][] : []),
        ...(name == "postrouting" ? [["masquerade", _("Masquerade: use the address of this host")]] as [string, string][] : []),
        ...(!isNat && own.length > 0 ? [["jump", _("Jump to another chain")]] as [string, string][] : []),
        ["return", _("Leave this chain")],
    ];
    const preview = invalidRule(ruleset, name, rule()) === null ? formatRule(rule(), `${name} ${place}`).join("\n") : "";
    const forward = ruleset.chains.find(c => c.name == "forward");
    const sets = (type: SetType) => ruleset.sets.filter(s => s.type == type).map(s => "@" + s.name)
            .join(", ");

    return (
        <EditDialog id={id} state={state} onDone={onDone} make={make} label={old ? _("Save") : _("Add")}
                    title={old ? cockpit.format(_("Rule $0 of chain $1"), (index ?? 0) + 1, name) : cockpit.format(_("Add rule to chain $0"), name)}
                    changed={[iif, oif, from, to, services, ct, family, action, target, address, port, comment, log, place]}>
            <Select id={id + "-action"} label={_("Action")} value={action} onChange={setAction} options={actions} />
            {action == "jump" && <Select id={id + "-target"} label={_("Chain")} value={target} onChange={setTarget} options={own.map(c => [c, c])} />}
            {action == "dnat" && <>
                <Field id={id + "-address"} label={_("Forward to")} value={address} onChange={setAddress} placeholder="10.0.20.15"
                       helper={forward?.policy == "drop" && !forward.rules.some(r => r.ct == "dnat")
                           ? _("The forward chain drops what no rule accepts. Give it a rule that accepts forwarded ports as well.")
                           : ""} />
                <Field id={id + "-port"} label={_("Destination port")} value={port} onChange={setPort} helper={_("Empty for the same port")} />
            </>}
            <Field id={id + "-services"} label={_("Services and ports")} value={services} onChange={setServices} placeholder="ssh, 443/tcp, 5000-5010/udp"
                   helper={cockpit.format(_("Empty for everything. Names: $0"), [sets("ports"), "icmp", ...Object.keys(SERVICES), ...Object.keys(PROTOCOLS)].filter(Boolean).join(", "))} />
            <Field id={id + "-from"} label={_("From")} value={from} onChange={setFrom} placeholder="10.0.20.0/24, fd00::/8"
                   helper={sets("addresses") && cockpit.format(_("Sets: $0"), sets("addresses"))} />
            {name != "output" && name != "postrouting" &&
                <Field id={id + "-iif"} label={_("In through")} value={iif} onChange={setIif} placeholder="br0 eth*"
                       helper={cockpit.format(_("The host has: $0"), [sets("interfaces"), ...arriving(links)].filter(Boolean).join(", "))}>
                    <PortWarning names={iif} links={links} />
                </Field>}
            <Field id={id + "-to"} label={_("To")} value={to} onChange={setTo} />
            {name != "input" && name != "prerouting" &&
                <Field id={id + "-oif"} label={_("Out through")} value={oif} onChange={setOif}>
                    <PortWarning names={oif} links={links} />
                </Field>}
            <Select id={id + "-ct"} label={_("Connections")} value={ct} onChange={setCt} options={[
                ["", _("All")],
                ["replies", _("Replies and open connections")],
                ["invalid", _("Invalid packets")],
                ["dnat", _("Forwarded ports")],
            ]} />
            <Select id={id + "-family"} label={_("Protocol")} value={family} onChange={setFamily}
                    options={[["", _("IPv4 and IPv6")], ["ip", _("IPv4 only")], ["ip6", _("IPv6 only")]]} />
            <Field id={id + "-comment"} label={_("Comment")} value={comment} onChange={setComment} />
            <LogField id={id + "-log"} label={_("Log matching packets")} value={log} onChange={setLog} />
            <Field id={id + "-place"} label={_("Place")} value={place} onChange={setPlace}
                   helper={_("The first rule that matches a packet decides, so the order matters.")} />
            {preview && <FormGroup label="nft" fieldId={id + "-nft"}><NftText id={id + "-nft"} text={preview} /></FormGroup>}
        </EditDialog>
    );
};

/* A new chain, or the policy of one that is there */
export const ChainDialog = ({ state, chain, onDone }: { state: FirewallState, chain?: Chain, onDone: () => void }) => {
    const id = "firewall-chain-dialog";
    const { ruleset } = state;
    const free = HOOKS.filter(h => !ruleset.chains.some(c => c.name == h));
    const [kind, setKind] = useState<string>(chain?.name ?? free[0] ?? "");
    const [name, setName] = useState("");
    const [policy, setPolicy] = useState<string>(chain?.policy ?? "accept");
    const [log, setLog] = useState(!!chain?.log);
    const filters = isHook(kind) && kind != "prerouting" && kind != "postrouting";

    function make() {
        const next = copy(ruleset);
        const there = next.chains.find(c => c.name == chain?.name);
        const logs = filters && policy == "drop" && log ? { log } : {};
        if (there) {
            delete there.log;
            Object.assign(there, { policy, ...logs });
        } else if (isHook(kind)) {
            // in the order that a packet meets them, before those of one's own
            const after = next.chains.findIndex(c => !isHook(c.name) || HOOKS.indexOf(c.name) > HOOKS.indexOf(kind));
            next.chains.splice(after < 0 ? next.chains.length : after, 0, {
                name: kind,
                policy: filters ? policy as "accept" : "accept",
                ...logs,
                rules: filters ? [{ ct: "replies", action: { type: "accept" } }, { ct: "invalid", action: { type: "drop" } }] : [],
            });
        } else {
            if (isHook(name))
                return _("This is the name of a chain of the kernel. Choose it above.");
            next.chains.push({ name, rules: [] });
        }
        return next;
    }

    return (
        <EditDialog id={id} state={state} onDone={onDone} make={make} changed={[kind, name, policy, log]}
                    title={chain ? cockpit.format(_("Chain $0"), chain.name) : _("Add chain")} label={chain ? _("Save") : _("Add")}>
            {!chain &&
                <Select id={id + "-kind"} label={_("For")} value={kind} onChange={setKind}
                        options={[...free.map(h => [h, `${h}: ${hookText(h)}`] as [string, string]), ["", _("Rules to jump to from other chains")]]} />}
            {!kind && <Field id={id + "-name"} label={_("Name")} value={name} onChange={setName} placeholder="web_rules" />}
            {filters &&
                <Select id={id + "-policy"} label={_("Policy")} value={policy} onChange={setPolicy}
                        options={[["accept", _("Accept traffic that matches no rule")], ["drop", _("Drop traffic that no rule accepts")]]} />}
            {filters && policy == "drop" && <LogField id={id + "-log"} label={_("Log what the policy drops")} value={log} onChange={setLog} />}
        </EditDialog>
    );
};

export const SetDialog = ({ state, set, onDone }: { state: FirewallState, set?: NamedSet, onDone: () => void }) => {
    const id = "firewall-set-dialog";
    const { ruleset } = state;
    const [name, setName] = useState(set?.name ?? "");
    const [type, setType] = useState<SetType>(set?.type ?? "addresses");
    const [elements, setElements] = useState(set?.elements.join("\n") ?? "");

    function make() {
        const changed = { name, type, elements: words(elements) };
        if (!set)
            return { ...copy(ruleset), sets: [...ruleset.sets, changed] };
        const next = renameSet(ruleset, set.name, name);
        return { ...next, sets: next.sets.map((s, i) => ruleset.sets[i]?.name == set.name ? changed : s) };
    }

    const examples: Record<SetType, string> = { addresses: "10.0.20.0/24\nfd00::/8", ports: "https\n8080/tcp", interfaces: "br0\neth*" };
    return (
        <EditDialog id={id} state={state} onDone={onDone} make={make} changed={[name, type, elements]}
                    title={set ? cockpit.format(_("Set $0"), set.name) : _("Add set")} label={set ? _("Save") : _("Add")}>
            <Field id={id + "-name"} label={_("Name")} value={name} onChange={setName} placeholder="trusted"
                   helper={_("Lower case letters, digits and underscores. Rules use it as @name.")} />
            {!set &&
                <Select id={id + "-type"} label={_("Of")} value={type} onChange={value => setType(value as SetType)}
                        options={[["addresses", _("Addresses and networks")], ["ports", _("Services and ports")], ["interfaces", _("Interfaces")]]} />}
            <FormGroup label={_("Elements")} fieldId={id + "-elements"}>
                <TextArea id={id + "-elements"} value={elements} rows={5} placeholder={examples[type]} onChange={(_event, value) => setElements(value)} />
                <FormHelper helperText={_("One on each line, or with commas between them")} />
            </FormGroup>
        </EditDialog>
    );
};
