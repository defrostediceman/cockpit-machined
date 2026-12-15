/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* "Let A reach B", in three steps: who, what, and the rules that make it so */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Content } from "@patternfly/react-core/dist/esm/components/Content";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { ProgressStep, ProgressStepper } from "@patternfly/react-core/dist/esm/components/ProgressStepper";
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { FormHelper } from 'cockpit-components-form-helper.jsx';

import type { Persistence } from '../shared/rollback';
import { KeepGroup, NftText, Problems, useApply } from './apply';
import type { FirewallState, Interface } from './engine';
import { SERVICES, type Verdict } from './names';
import type { Ruleset } from './rules';
import { type Side, type SideKind, type Wish, type WishErrors, addedLines, plan, portNames, wishErrors, words } from './wizard';

const _ = cockpit.gettext;

const ID = "firewall-wizard";

/* The interfaces that traffic arrives on: for the rules, that of a port arrives on what it is a port of */
export const arriving = (links: Interface[]) => links.filter(l => l.name != "lo" && !l.master).map(l => l.name);

export const PortWarning = ({ names, links }: { names: string, links: Interface[] }) => {
    const ports = portNames(words(names), links).map(({ name, masters }) =>
        cockpit.format(_("$0 is a port of $1. Its traffic arrives on $1, so name $1 here."), name, masters.join(", ")));
    return <FormHelper variant="warning" helperText={ports.join(" ")} />;
};

const SideGroup = ({
    id, label, side, onChange, error, ruleset, links
}: {
    id: string, label: string, side: Side, onChange: (side: Side) => void, error: string | undefined, ruleset: Ruleset, links: Interface[]
}) => {
    const sets = ruleset.sets.filter(s => s.type != "ports");
    const pick = (kind: SideKind) => onChange({ kind, value: kind == "set" ? sets[0]?.name ?? "" : "" });
    return (
        <FormGroup label={label} fieldId={id}>
            <FormSelect id={id} value={side.kind} onChange={(_event, value) => pick(value as SideKind)}>
                <FormSelectOption value="any" label={_("Anywhere")} />
                <FormSelectOption value="host" label={_("This host")} />
                <FormSelectOption value="interface" label={_("An interface")} />
                <FormSelectOption value="address" label={_("An address or a network")} />
                <FormSelectOption value="set" label={_("A set")} isDisabled={sets.length == 0} />
            </FormSelect>
            {(side.kind == "interface" || side.kind == "address") &&
                <TextInput id={id + "-value"} value={side.value} aria-label={label} validated={error ? "error" : "default"}
                           placeholder={side.kind == "interface" ? "br0 wg*" : "192.168.1.0/24, fd00::/8"}
                           onChange={(_event, value) => onChange({ ...side, value })} />}
            {side.kind == "set" &&
                <FormSelect id={id + "-set"} value={side.value} aria-label={label} onChange={(_event, value) => onChange({ ...side, value })}>
                    {sets.map(s => <FormSelectOption key={s.name} value={s.name} label={`${s.name} (${s.elements.join(", ")})`} />)}
                </FormSelect>}
            <FormHelper helperTextInvalid={error}
                        helperText={side.kind == "interface" ? cockpit.format(_("The host has: $0"), arriving(links).join(", ")) : ""} />
            {side.kind == "interface" && <PortWarning names={side.value} links={links} />}
        </FormGroup>
    );
};

export const RuleWizard = ({ state, links, onDone }: { state: FirewallState, links: Interface[], onDone: () => void }) => {
    const { ruleset } = state;
    const [step, setStep] = useState(0);
    const [wish, setWish] = useState<Wish>({
        from: { kind: "any", value: "" }, to: { kind: "host", value: "" }, services: "", action: "accept", both: false, comment: "",
    });
    const [everything, setEverything] = useState(false);
    const [errors, setErrors] = useState<WishErrors & { what?: string }>({});
    const [persistence, setPersistence] = useState<Persistence>(state.persistence ?? "permanent");
    const apply = useApply(state, onDone);

    // what was refused is not what the fields say once they change
    const { forget } = apply;
    useEffect(forget, [forget, wish, everything, persistence]);

    const full = { ...wish, services: everything ? "" : wish.services };
    const change = (fields: Partial<Wish>) => { setWish({ ...wish, ...fields }); setErrors({}) };

    function next() {
        const { from, to, services, comment } = wishErrors(ruleset, full);
        const found: WishErrors = step == 0
            ? { ...(from ? { from } : {}), ...(to ? { to } : {}) }
            : { ...(services ? { services } : {}), ...(comment ? { comment } : {}) };
        if (step == 1 && !everything && words(wish.services).length == 0)
            found.services = _("Name services or ports, or choose everything");
        setErrors(found);
        if (Object.keys(found).length == 0)
            setStep(step + 1);
    }

    const result = step == 2 ? plan(ruleset, full) : null;
    const onApply = (force = false) => { if (result) apply.run(result.ruleset, persistence, force); };
    const portSets = ruleset.sets.filter(s => s.type == "ports").map(s => "@" + s.name);
    const steps = [_("From and to"), _("What"), _("Review")];

    return (
        <Modal id={ID} isOpen position="top" variant="medium" onClose={apply.close}>
            <ModalHeader title={_("Add rule")} />
            <ModalBody>
                <Stack hasGutter>
                    <ProgressStepper isCenterAligned>
                        {steps.map((title, i) =>
                            <ProgressStep key={title} id={`${ID}-step-${i}`} titleId={`${ID}-step-${i}-title`} aria-label={title}
                                          variant={i < step ? "success" : i == step ? "info" : "pending"} isCurrent={i == step}>
                                {title}
                            </ProgressStep>)}
                    </ProgressStepper>
                    <Problems id={ID} apply={apply} onAnyway={() => onApply(true)} />
                    <Form isHorizontal onSubmit={ev => { ev.preventDefault(); if (step < 2) next(); else onApply(); }}>
                        {step == 0 && <>
                            <SideGroup id={ID + "-from"} label={_("From")} side={wish.from} error={errors.from} ruleset={ruleset} links={links}
                                       onChange={from => change({ from })} />
                            <SideGroup id={ID + "-to"} label={_("To")} side={wish.to} error={errors.to} ruleset={ruleset} links={links}
                                       onChange={to => change({ to })} />
                            <FormGroup label={_("Both directions")} fieldId={ID + "-both"} hasNoPaddingTop>
                                <Checkbox id={ID + "-both"} isChecked={wish.both} label={_("Also from the second to the first")}
                                          description={_("Replies come back without this. It is only for when either side may start a connection.")}
                                          onChange={(_event, both) => change({ both })} />
                            </FormGroup>
                        </>}
                        {step == 1 && <>
                            <FormGroup label={_("What")} fieldId={ID + "-services"} hasNoPaddingTop>
                                <Radio id={ID + "-some"} name={ID + "-what"} label={_("Services and ports")} isChecked={!everything}
                                       onChange={() => { setEverything(false); setErrors({}) }} />
                                <Radio id={ID + "-everything"} name={ID + "-what"} label={_("Everything")} isChecked={everything}
                                       onChange={() => { setEverything(true); setErrors({}) }} />
                                {!everything && <>
                                    <TextInput id={ID + "-services"} value={wish.services} aria-label={_("Services and ports")}
                                               validated={errors.services ? "error" : "default"} placeholder="ssh, 443/tcp, 5000-5010/udp"
                                               onChange={(_event, services) => change({ services })} />
                                    <FormHelper helperTextInvalid={errors.services}
                                                helperText={cockpit.format(_("Ports as 443/tcp, icmp for pings, or: $0"), [...portSets, ...Object.keys(SERVICES)].join(", "))} />
                                </>}
                            </FormGroup>
                            <FormGroup label={_("Action")} fieldId={ID + "-action"}>
                                <FormSelect id={ID + "-action"} value={wish.action} onChange={(_event, action) => change({ action: action as Verdict })}>
                                    <FormSelectOption value="accept" label={_("Accept")} />
                                    <FormSelectOption value="reject" label={_("Reject: the other side is told")} />
                                    <FormSelectOption value="drop" label={_("Drop: the other side hears nothing")} />
                                </FormSelect>
                            </FormGroup>
                            <FormGroup label={_("Comment")} fieldId={ID + "-comment"}>
                                <TextInput id={ID + "-comment"} value={wish.comment} validated={errors.comment ? "error" : "default"}
                                           onChange={(_event, comment) => change({ comment })} />
                                <FormHelper helperTextInvalid={errors.comment} />
                            </FormGroup>
                        </>}
                        {step == 2 && result && <>
                            {addedLines(result).map(({ chain, lines }) =>
                                <FormGroup key={chain} fieldId={`${ID}-nft-${chain}`}
                                           label={result.created.includes(chain) ? cockpit.format(_("New chain $0"), chain) : cockpit.format(_("Chain $0"), chain)}>
                                    <NftText id={`${ID}-nft-${chain}`} text={lines.join("\n")} />
                                    <FormHelper helperText={cockpit.format(
                                        _("In place $0 of the chain"), result.added.filter(a => a.chain == chain).map(a => a.index + 1)
                                                .join(", "))} />
                                </FormGroup>)}
                            {result.notes.map(note => <Alert key={note} className="firewall-note" isInline variant="info" title={note} />)}
                            <KeepGroup id={ID + "-keep"} value={persistence} onChange={setPersistence} />
                        </>}
                    </Form>
                    {step == 0 && <Content component="small">{_("To this host, from it, or through it to others: the chain follows from the two ends.")}</Content>}
                </Stack>
            </ModalBody>
            <ModalFooter>
                {step < 2
                    ? <Button variant="primary" id={ID + "-next"} onClick={next}>{_("Next")}</Button>
                    : (
                        <Button variant="primary" id={ID + "-apply"} isDisabled={apply.inProgress} isLoading={apply.inProgress} onClick={() => onApply()}>
                            {_("Add rule")}
                        </Button>
                    )}
                {step > 0 && <Button variant="secondary" id={ID + "-back"} isDisabled={apply.inProgress} onClick={() => { forget(); setStep(step - 1) }}>{_("Back")}</Button>}
                <Button variant="link" isDisabled={apply.inProgress} onClick={apply.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
