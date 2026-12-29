/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The firewall of this page: its state, its chains with their rules, and its sets */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Content } from "@patternfly/react-core/dist/esm/components/Content";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";
import { ArrowDownIcon, ArrowUpIcon } from "@patternfly/react-icons";

import { ListingTable } from "cockpit-components-table.jsx";
import { useDialogs } from 'dialogs.jsx';
import { superuser } from "superuser.js";

import { ChangeDialog, NftText } from './apply';
import { ChainDialog, RuleDialog, SetDialog, hookText } from './dialogs';
import {
    type FirewallState, type FirewallTable, type Interface, PERMANENT_FILE, TRANSIENT_FILE, UNIT,
    isEmpty, listInterfaces, readFirewall, readForwarding,
} from './engine';
import { TABLE } from './names';
import { type Chain, type Count, type Ruleset, countsOf, formatPolicy, formatRule, formatTable, isHook, typicalHost } from './rules';
import { RuleWizard } from './rule-wizard';
import { describe, moveRule, usersOfChain, usersOfSet } from './wizard';

const _ = cockpit.gettext;

/* What the kernel has now: the interfaces, and whether it passes traffic on for others */
interface Host { links: Interface[], forwards: boolean }

/* What the cards need to make changes */
interface Editing { state: FirewallState, links: Interface[], editable: boolean, refresh: () => void }

const change = (ruleset: Ruleset, edit: (next: Ruleset) => void): Ruleset => {
    const next = structuredClone(ruleset);
    edit(next);
    return next;
};

const NOWRAP = { props: { modifier: "nowrap" as const } };
const countColumns = (count: Count | undefined) =>
    (count ? [count.packets.toLocaleString(), cockpit.format_bytes(count.bytes)] : ["", ""]).map(title => ({ title, ...NOWRAP }));

const ChainCard = ({ chain, counters, state, links, editable, refresh }: Editing & { chain: Chain, counters: Count[] }) => {
    const Dialogs = useDialogs();
    const { ruleset } = state;
    const { name, policy, rules } = chain;
    const users = usersOfChain(ruleset, name);
    const counts = countsOf(chain, counters);
    const logged = <Label isCompact>{_("logged")}</Label>;

    const move = (from: number, to: number) => Dialogs.show(
        <ChangeDialog id="firewall-move-dialog" state={state} atOnce onDone={refresh} label={_("Move")}
                      title={cockpit.format(_("Moving rule $0 of chain $1"), from + 1, name)} next={moveRule(ruleset, name, from, to)} />);
    const removeRule = (index: number) => Dialogs.show(
        <ChangeDialog id="firewall-rule-remove-dialog" state={state} danger onDone={refresh} label={_("Delete")}
                      title={cockpit.format(_("Delete rule $0 of chain $1?"), index + 1, name)}
                      next={change(ruleset, next => { next.chains.find(c => c.name == name)?.rules.splice(index, 1) })}>
            <NftText text={formatRule(rules[index], `${name} ${index + 1}`).join("\n")} />
        </ChangeDialog>);
    const removeChain = () => Dialogs.show(
        <ChangeDialog id="firewall-chain-remove-dialog" state={state} danger onDone={refresh} label={_("Delete")}
                      title={cockpit.format(_("Delete chain $0?"), name)}
                      next={change(ruleset, next => { next.chains = next.chains.filter(c => c.name != name) })}>
            <p>{cockpit.format(cockpit.ngettext("$0 rule is removed with it.", "$0 rules are removed with it.", rules.length), rules.length)}</p>
        </ChangeDialog>);

    return (
        <Card className="ct-card firewall-chain" id={"firewall-chain-" + name} data-chain={name}>
            <CardHeader actions={{
                actions: (
                    <>
                        <Button variant="secondary" size="sm" className="firewall-chain-add-rule" isDisabled={!editable}
                                onClick={() => Dialogs.show(<RuleDialog state={state} chain={chain} links={links} onDone={refresh} />)}>
                            {_("Add rule here")}
                        </Button>
                        {policy && name != "prerouting" && name != "postrouting" &&
                            <Button variant="secondary" size="sm" className="firewall-chain-edit" isDisabled={!editable}
                                    onClick={() => Dialogs.show(<ChainDialog state={state} chain={chain} onDone={refresh} />)}>
                                {_("Policy")}
                            </Button>}
                        <Button variant="danger" size="sm" className="firewall-chain-remove" isDisabled={!editable || users.length > 0} onClick={removeChain}>
                            {_("Delete")}
                        </Button>
                    </>
                )
            }}>
                <CardTitle component="h3">
                    <Flex alignItems={{ default: 'alignItemsCenter' }}>
                        <span>{name}</span>
                        {isHook(name) && name != "prerouting" && name != "postrouting" &&
                            <Label className="firewall-chain-policy" isCompact color={policy == "drop" ? "orange" : "green"}>
                                {policy == "drop" ? _("drops the rest") : _("accepts the rest")}
                            </Label>}
                        <Content component="small">
                            {isHook(name)
                                ? hookText(name)
                                : users.length > 0 ? cockpit.format(_("used by $0"), users.join(", ")) : _("not used by any chain")}
                        </Content>
                    </Flex>
                </CardTitle>
            </CardHeader>
            <CardBody>
                <ListingTable variant="compact" aria-label={cockpit.format(_("Rules of chain $0"), name)}
                              emptyCaption={_("No rules")}
                              columns={["#", _("Rule"), "nft", { title: _("Packets"), ...NOWRAP }, _("Size"), { title: "", props: { screenReaderText: _("Actions") } }]}
                              rows={[...rules.map((rule, index) => {
                                  const { action, what, where } = describe(rule);
                                  return {
                                      columns: [
                                          { title: index + 1 },
                                          {
                                              title: (
                                                  <>
                                                      <div><strong>{action}</strong> {[what, ...where].join(", ")} {rule.log && logged}</div>
                                                      {rule.comment && <Content component="small">{rule.comment}</Content>}
                                                  </>
                                              )
                                          },
                                          { title: <code className="firewall-line">{formatRule({ ...rule, comment: "", log: undefined }, "").join("\n")}</code> },
                                          ...countColumns(counts[index]),
                                          {
                                              title: (
                                                  <Flex justifyContent={{ default: 'justifyContentFlexEnd' }} flexWrap={{ default: 'nowrap' }} columnGap={{ default: 'columnGapSm' }}>
                                                      <Button variant="plain" size="sm" className="firewall-rule-up" icon={<ArrowUpIcon />} aria-label={_("Move up")}
                                                              isDisabled={!editable || index == 0} onClick={() => move(index, index - 1)} />
                                                      <Button variant="plain" size="sm" className="firewall-rule-down" icon={<ArrowDownIcon />} aria-label={_("Move down")}
                                                              isDisabled={!editable || index == rules.length - 1} onClick={() => move(index, index + 1)} />
                                                      <Button variant="secondary" size="sm" className="firewall-rule-edit" isDisabled={!editable}
                                                              onClick={() => Dialogs.show(<RuleDialog state={state} chain={chain} index={index} links={links} onDone={refresh} />)}>
                                                          {_("Edit")}
                                                      </Button>
                                                      <Button variant="danger" size="sm" className="firewall-rule-remove" isDisabled={!editable} onClick={() => removeRule(index)}>
                                                          {_("Delete")}
                                                      </Button>
                                                  </Flex>
                                              )
                                          },
                                      ],
                                      props: { key: index, ...({ "data-row-name": String(index + 1) } as object) },
                                  };
                              }), ...formatPolicy({ ...chain, log: undefined }).map(line => ({
                                  columns: [
                                      { title: "" },
                                      { title: <div><strong>{policy == "drop" ? _("Drop") : _("Accept")}</strong> {_("everything else")} {chain.log && logged}</div> },
                                      { title: <code className="firewall-line">{line}</code> },
                                      ...countColumns(counts[rules.length]),
                                      { title: "" },
                                  ],
                                  props: { key: "policy" },
                              }))]} />
            </CardBody>
        </Card>
    );
};

const SetsCard = ({ state, editable, refresh }: Editing) => {
    const Dialogs = useDialogs();
    const { ruleset } = state;
    const types = { addresses: _("Addresses"), ports: _("Ports"), interfaces: _("Interfaces") };
    const remove = (name: string) => Dialogs.show(
        <ChangeDialog id="firewall-set-remove-dialog" state={state} danger onDone={refresh} label={_("Delete")} title={cockpit.format(_("Delete set $0?"), name)}
                      next={change(ruleset, next => { next.sets = next.sets.filter(s => s.name != name) })} />);

    return (
        <Card id="firewall-sets" className="ct-card">
            <CardHeader actions={{
                actions: (
                    <Button variant="secondary" id="firewall-add-set" isDisabled={!editable}
                            onClick={() => Dialogs.show(<SetDialog state={state} onDone={refresh} />)}>
                        {_("Add set")}
                    </Button>
                )
            }}>
                <CardTitle component="h2">{_("Sets")}</CardTitle>
            </CardHeader>
            <CardBody>
                <ListingTable variant="compact" aria-label={_("Sets")}
                              emptyCaption={_("No sets. A set gives addresses, ports or interfaces a name that many rules can use.")}
                              columns={[_("Name"), _("Of"), _("Elements"), _("Used by"), { title: "", props: { screenReaderText: _("Actions") } }]}
                              rows={ruleset.sets.map(set => {
                                  const users = usersOfSet(ruleset, set.name);
                                  return {
                                      columns: [
                                          { title: set.name },
                                          { title: types[set.type] },
                                          { title: set.elements.join(", ") || _("nothing") },
                                          { title: users.join(", ") },
                                          {
                                              title: (
                                                  <Flex justifyContent={{ default: 'justifyContentFlexEnd' }}>
                                                      <Button variant="secondary" size="sm" className="firewall-set-edit" isDisabled={!editable}
                                                              onClick={() => Dialogs.show(<SetDialog state={state} set={set} onDone={refresh} />)}>
                                                          {_("Edit")}
                                                      </Button>
                                                      <Button variant="danger" size="sm" className="firewall-set-remove" isDisabled={!editable || users.length > 0}
                                                              onClick={() => remove(set.name)}>
                                                          {_("Delete")}
                                                      </Button>
                                                  </Flex>
                                              )
                                          },
                                      ],
                                      props: { key: set.name, ...({ "data-row-name": set.name } as object) },
                                  };
                              })} />
            </CardBody>
        </Card>
    );
};

export const FirewallCards = ({
    generation, polls, tables, onChange
}: {
    generation: number, polls: number, tables: FirewallTable[] | null | undefined, onChange: () => void
}) => {
    const Dialogs = useDialogs();
    const [state, setState] = useState<FirewallState | null>(null);
    const [changes, setChanges] = useState(0);
    // what the kernel has now, to pick from and to hold the rules against
    const [host, setHost] = useState<Host>({ links: [], forwards: false });
    // the rules of the table change with the firewall
    const refresh = () => { setChanges(c => c + 1); onChange() };
    // null while it is not known yet.  What was read before it was there was
    // refused, and the page is only reloaded when it was known to be missing.
    const access = superuser.allowed;

    useEffect(() => {
        let gone = false;
        readFirewall().then(s => { if (!gone) setState(s); });
        return () => { gone = true };
    }, [generation, changes, access]);

    // Interfaces come and go, and become ports, without a change to the rules
    useEffect(() => {
        let gone = false;
        Promise.all([listInterfaces(), readForwarding()])
                .then(([links, forwards]) => { if (!gone) setHost({ links, forwards }); }, () => null);
        return () => { gone = true };
    }, [polls, changes]);

    // Someone else may change the firewall: another session, or the unit when
    // it loads the permanent one again.  The first word about a file is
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
    }, [access]);

    const empty = !state || isEmpty(state.ruleset);
    const noNft = state?.problem == "no-nft";
    const changeable = !!access && !!state && !state.unreadable && !noNft;
    // zones of an earlier version are turned into chains for good first
    const zones = !!state?.zones?.zones.length;
    const editable = changeable && !zones;
    const firewalld = !!state?.firewalld || !!tables?.some(t => t.name == "firewalld");
    // what is not there cannot be loaded, but a table without a firewall is worth a word
    const loaded = state && (state.active || !empty || state.unreadable) ? state.active : null;

    const load = (rewrite: boolean) => state && Dialogs.show(
        <ChangeDialog id="firewall-load-dialog" state={state} next={state.ruleset} onDone={refresh}
                      title={rewrite ? _("Rewrite the rules?") : _("Load the firewall?")} label={rewrite ? _("Write") : _("Load")}>
            <p>
                {rewrite
                    ? _("The rules are written again as listed here, and loaded in place of the existing ones.")
                    : _("The rules are not loaded, so this firewall filters nothing. Loading puts them into effect as they are listed here.")}
            </p>
        </ChangeDialog>);
    const convert = () => state && Dialogs.show(
        <ChangeDialog id="firewall-convert-dialog" state={state} next={state.ruleset} onDone={refresh} title={_("Convert the zones to chains?")} label={_("Convert")}>
            <p>{_("Each zone becomes one chain for traffic to this host and one for traffic through it. The same traffic is allowed as before. These are the rules:")}</p>
            <NftText id="firewall-convert-nft" text={formatTable(state.ruleset, TABLE)} />
        </ChangeDialog>);
    const preset = () => state && Dialogs.show(
        <ChangeDialog id="firewall-preset-dialog" state={state} next={typicalHost()} keep onDone={refresh} title={_("Start with a typical host?")} label={_("Apply")}>
            <p>{_("This host accepts pings, SSH, Cockpit and the replies to its own connections, and drops all other incoming traffic.")}</p>
            {host.forwards &&
                <Alert variant="warning" isInline title={_("This host routes traffic for others, such as guests on bridges. They lose the DHCP and DNS of this host until a rule accepts \"dhcp, dns\" from their interfaces.")} />}
            <NftText text={formatTable(typicalHost(), TABLE)} />
        </ChangeDialog>);

    const own = tables?.find(t => t.family == "inet" && t.name == TABLE);
    const editing = state && { state, links: host.links, editable, refresh };

    return (
        <>
            <Card id="firewall-main" className="ct-card">
                <CardHeader actions={{
                    actions: (
                        <>
                            {state && loaded === false && !empty && !zones &&
                                <Button variant="secondary" id="firewall-load" isDisabled={!editable} onClick={() => load(false)}>{_("Load")}</Button>}
                            {state && empty && !state.unreadable &&
                                <Button variant="secondary" id="firewall-preset" isDisabled={!editable} onClick={preset}>{_("Start with a typical host")}</Button>}
                            <Button variant="secondary" id="firewall-add-chain" isDisabled={!editable}
                                    onClick={() => state && Dialogs.show(<ChainDialog state={state} onDone={refresh} />)}>
                                {_("Add chain")}
                            </Button>
                            <Button variant="primary" id="firewall-add-rule" isDisabled={!editable}
                                    onClick={() => state && Dialogs.show(<RuleWizard state={state} links={host.links} onDone={refresh} />)}>
                                {_("Add rule")}
                            </Button>
                        </>
                    )
                }}>
                    <CardTitle component="h2">
                        <Flex alignItems={{ default: 'alignItemsCenter' }}>
                            <span>{_("Firewall")}</span>
                            {loaded !== null &&
                                <Label id="firewall-state" color={loaded ? "green" : "red"}>{loaded ? _("active") : _("not loaded")}</Label>}
                            {state?.persistence == "transient" &&
                                <Label id="firewall-transient" color="orange">{_("until the next boot")}</Label>}
                        </Flex>
                    </CardTitle>
                </CardHeader>
                <CardBody>
                    <Stack hasGutter>
                        {noNft && !empty &&
                            <Alert id="firewall-no-nft" variant="warning" isInline title={_("nftables is not installed")} />}
                        {state?.unreadable && (state.readError === null || access) &&
                            <Alert id="firewall-unreadable" variant="warning" isInline
                                   title={state.readError === null
                                       ? cockpit.format(_("The firewall in $0 cannot be read by this version of the page, so it is not changed here."), state.unreadable)
                                       : cockpit.format(_("$0 could not be read, so the firewall is not changed here."), state.unreadable)}>
                                {state.readError && <p>{state.readError}</p>}
                            </Alert>}
                        {state && state.failure !== null &&
                            <Alert id="firewall-failure" variant="danger" isInline
                                   title={cockpit.format(_("$0, which loads the permanent firewall, has failed"), UNIT)}>
                                {state.failure && <p className="firewall-unit-said">{state.failure}</p>}
                            </Alert>}
                        {zones &&
                            <Alert id="firewall-zones" variant="info" isInline title={_("This firewall still uses the zones of an earlier version")}
                                {...(changeable && { actionLinks: <AlertActionLink id="firewall-convert" onClick={convert}>{_("Review and convert")}</AlertActionLink> })}>
                                <p>{_("They continue to work unchanged. The chains that they become are shown below. Convert them before making changes.")}</p>
                            </Alert>}
                        {state?.outdated && loaded && !zones &&
                            <Alert id="firewall-outdated" variant="info" isInline
                                   title={cockpit.format(_("The rules in $0 differ from what this version of the page writes for the firewall below. The next change rewrites them."),
                                                         state.persistence == "transient" ? TRANSIENT_FILE : PERMANENT_FILE)}
                                   {...(editable && { actionLinks: <AlertActionLink id="firewall-rewrite" onClick={() => load(true)}>{_("Rewrite them now")}</AlertActionLink> })} />}
                        {firewalld &&
                            <Alert id="firewall-firewalld" variant="info" isInline
                                   title={_("firewalld is also active on this host and can still block traffic that a rule here accepts.")} />}
                        {empty &&
                            <p id="firewall-empty">
                                {access === null || !state
                                    ? _("Loading...")
                                    : noNft
                                        ? _("nftables is not installed")
                                        : !access
                                            ? _("Administrative access is needed to see the firewall")
                                            : state.unreadable
                                                ? _("No rules that can be shown")
                                                : _("This firewall has no rules and filters nothing. Add a rule, or start with the rules for a typical host.")}
                            </p>}
                        {editing && editing.state.ruleset.chains.map(chain =>
                            <ChainCard key={chain.name} chain={chain} counters={own?.chains.find(c => c.name == chain.name)?.counters ?? []} {...editing} />)}
                    </Stack>
                </CardBody>
            </Card>
            {editing && !state.unreadable && !noNft && access && <SetsCard {...editing} />}
        </>
    );
};
