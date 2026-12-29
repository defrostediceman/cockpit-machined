/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* From what someone wants, "let A reach B", to rules: in which chain they
 * belong, and where in it they count.  And back, from rules to words.
 */

import cockpit from 'cockpit';

import type { Interface } from './engine';
import { type Verdict, matches } from './names';
import { type Chain, type Hook, type Rule, type Ruleset, HOOKS, covers, formatRule, invalidRule, isHook } from './rules';

const _ = cockpit.gettext;

export const words = (value: string) => value.split(/[\s,]+/).filter(Boolean);

export type SideKind = "any" | "host" | "interface" | "address" | "set";

/* One end of the traffic, as the wizard has it in its fields */
export interface Side {
    kind: SideKind;
    /* Interfaces, or addresses and networks, as they were typed; or the name of a set */
    value: string;
}

export interface Wish {
    from: Side;
    to: Side;
    /* Services, ports and sets of ports, as they were typed; empty for everything */
    services: string;
    action: Verdict;
    /* Also the other way around */
    both: boolean;
    comment: string;
}

/* A rule and where it goes: it gets this place in the chain, from 0 */
export interface Placed { chain: Hook, index: number, rule: Rule }

export interface Plan {
    ruleset: Ruleset;
    /* What is new, in the order of the chains */
    added: Placed[];
    /* The chains that were not there before */
    created: Hook[];
    /* What to know about it */
    notes: string[];
}

export interface WishErrors { from?: string, to?: string, services?: string, comment?: string }

const REPLIES: Rule = { ct: "replies", action: { type: "accept" } };

/* Does a rule match every packet? */
const matchesAll = (rule: object) => Object.entries(rule).every(([field, value]) => ["action", "comment", "log"].includes(field) || value === undefined);
const isDenial = (rule: Rule) => rule.action.type == "reject" || rule.action.type == "drop";
const isReplies = (rule: Rule) => rule.ct == "replies" && rule.action.type == "accept" && matchesAll({ ...rule, ct: undefined });

/* The chain of a hook, made when it is not there */
function chainOf(ruleset: Ruleset, hook: Hook): Chain {
    let chain = ruleset.chains.find(c => c.name == hook);
    if (!chain) {
        chain = { name: hook, policy: "accept", rules: [] };
        // the chains of the kernel come in the order that a packet meets them, before those of one's own
        const after = ruleset.chains.findIndex(c => !isHook(c.name) || HOOKS.indexOf(c.name) > HOOKS.indexOf(hook));
        ruleset.chains.splice(after < 0 ? ruleset.chains.length : after, 0, chain);
    }
    return chain;
}

/* Where a rule counts.  One that turns away goes in front of what lets in,
 * only after the replies and what the host says to itself; one that lets in
 * goes to the end, but before a rule that has all of its traffic already,
 * or that sends traffic to another chain, which may have it. */
function placeFor(ruleset: Ruleset, chain: Chain, rule: Rule): number {
    const prelude = chain.rules.findIndex(r => !r.ct && r.iif?.join() != "lo");
    if (isDenial(rule))
        return prelude < 0 ? chain.rules.length : prelude;
    const last = chain.rules.findIndex(r => r.action.type == "jump" || covers(ruleset, r, rule));
    return last < 0 ? chain.rules.length : last;
}

function sideFields(side: Side, link: "iif" | "oif", address: "from" | "to"): Partial<Rule> {
    switch (side.kind) {
    case "interface": return { [link]: words(side.value) };
    case "address": return { [address]: words(side.value) };
    default: return {};
    }
}

/* The rule for one direction, and its chain */
function oneWay(ruleset: Ruleset, { services, action, comment }: Wish, from: Side, to: Side): { chain: Hook, rule: Rule } {
    const resolve = (side: Side): Side => {
        if (side.kind != "set")
            return side;
        const set = ruleset.sets.find(s => s.name == side.value);
        return { kind: set?.type == "interfaces" ? "interface" : "address", value: "@" + side.value };
    };
    const what = words(services);
    return {
        chain: to.kind == "host" ? "input" : from.kind == "host" ? "output" : "forward",
        rule: {
            ...sideFields(resolve(from), "iif", "from"),
            ...sideFields(resolve(to), "oif", "to"),
            ...(what.length > 0 ? { services: what } : {}),
            action: { type: action },
            ...(comment.trim() ? { comment: comment.trim() } : {}),
        },
    };
}

/* What is wrong with the fields of the wizard, by field; nothing when they make rules */
export function wishErrors(ruleset: Ruleset, wish: Wish): WishErrors {
    const errors: WishErrors = {};
    for (const key of ["from", "to"] as const) {
        const { kind, value } = wish[key];
        if (kind == "set") {
            if (!ruleset.sets.some(s => s.name == value && s.type != "ports"))
                errors[key] = _("Choose a set of addresses or interfaces");
        } else if (kind == "interface" || kind == "address") {
            const list = words(value);
            // each on its own, so that this is about the field and not about the rule as a whole
            const wrong = list.length == 0
                ? kind == "interface" ? _("Enter one or more interfaces") : _("Enter one or more addresses or networks")
                : invalidRule(ruleset, "forward", { [kind == "interface" ? "iif" : "from"]: list, action: { type: "accept" } });
            if (wrong)
                errors[key] = wrong;
        }
    }
    if (wish.from.kind == "host" && wish.to.kind == "host")
        errors.to = _("The source and destination cannot both be the host");

    const what = words(wish.services);
    const services = what.length > 0 ? invalidRule(ruleset, "forward", { services: what, action: { type: "accept" } }) : null;
    if (services)
        errors.services = services;
    const comment = wish.comment.trim() ? invalidRule(ruleset, "forward", { comment: wish.comment.trim(), action: { type: "accept" } }) : null;
    if (comment)
        errors.comment = comment;

    if (Object.keys(errors).length == 0) {
        const { chain, rule } = oneWay(ruleset, wish, wish.from, wish.to);
        const whole = invalidRule(ruleset, chain, rule);
        if (whole)
            errors.to = whole;
    }
    return errors;
}

/* The firewall with the wish in it.  Only for fields without errors. */
export function plan(before: Ruleset, wish: Wish): Plan {
    const ruleset = structuredClone(before);
    const ways = [oneWay(ruleset, wish, wish.from, wish.to)];
    // between the same ends, one rule is for both directions already
    if (wish.both) {
        const back = oneWay(ruleset, wish, wish.to, wish.from);
        if (JSON.stringify(back) != JSON.stringify(ways[0]))
            ways.push(back);
    }

    const created: Hook[] = [];
    const fresh = new Set<Rule>();
    for (const { chain: hook, rule } of ways) {
        if (!ruleset.chains.some(c => c.name == hook))
            created.push(hook);
        const chain = chainOf(ruleset, hook);
        // without this the answers of a connection need rules of their own, and a rule that
        // turns away also stops what the other side was allowed to open
        if (!chain.rules.some(isReplies)) {
            const replies = structuredClone(REPLIES);
            chain.rules.unshift(replies);
            fresh.add(replies);
        }
        chain.rules.splice(placeFor(ruleset, chain, rule), 0, rule);
        fresh.add(rule);
    }

    const added = ruleset.chains.flatMap(({ name, rules }) => isHook(name)
        ? rules.flatMap((rule, index) => fresh.has(rule) ? [{ chain: name, index, rule }] : [])
        : []);

    const notes: string[] = [];
    // their packets are replies: this is so when those are accepted first
    if (wish.action != "accept" && ways.every(({ chain, rule }) => {
        const { rules } = chainOf(ruleset, chain);
        return rules.findIndex(isReplies) < rules.indexOf(rule);
    }))
        notes.push(_("Open connections are not closed"));
    for (const hook of new Set(ways.map(w => w.chain))) {
        const chain = chainOf(ruleset, hook);
        if (wish.action == "accept" && chain.policy != "drop" && !chain.rules.some(r => isDenial(r) && r.ct != "invalid") && !chain.rules.some(r => r.action.type == "jump"))
            notes.push(cockpit.format(_("This rule has no effect while the policy of chain $0 is accept"), hook));
    }
    return { ruleset, added, created, notes };
}

/* The names that only match ports, such as those of a bridge, each with what
 * those are ports of.  A name that matches nothing may be for an interface
 * that comes later, and is left alone. */
export function portNames(names: string[], links: Interface[]): { name: string, masters: string[] }[] {
    return names.flatMap(name => {
        const matched = links.filter(l => matches(name, l.name));
        if (matched.length == 0 || matched.some(l => !l.master))
            return [];
        return [{ name, masters: [...new Set(matched.map(l => l.master ?? ""))] }];
    });
}

/*
 * In words
 */

export interface Description {
    /* What happens, such as "Accept" */
    action: string;
    /* To what, such as "ssh, http" or "everything" */
    what: string;
    /* And when, such as "from 10.0.0.0/8" */
    where: string[];
}

function describeAction({ action }: Rule): string {
    switch (action.type) {
    case "accept": return _("Accept");
    case "reject": return _("Reject");
    case "drop": return _("Drop");
    case "return": return _("Leave this chain");
    case "masquerade": return _("Masquerade");
    case "jump": return cockpit.format(_("Jump to chain $0"), action.chain);
    case "dnat": return action.port === undefined
        ? cockpit.format(_("Forward to $0"), action.address)
        : cockpit.format(_("Forward to $0, port $1"), action.address, action.port);
    }
}

export function describe(rule: Rule): Description {
    const list = (items: string[]) => items.map(i => i.startsWith("@") ? cockpit.format(_("set $0"), i.slice(1)) : i).join(", ");
    const special = rule.ct == "replies"
        ? _("replies and open connections")
        : rule.ct == "invalid" ? _("invalid packets") : rule.ct == "dnat" ? _("forwarded ports") : "";
    const services = rule.services ? list(rule.services) : "";
    return {
        action: describeAction(rule),
        what: [special, services].filter(Boolean).join(", ") || _("everything"),
        where: [
            rule.from ? cockpit.format(_("from $0"), list(rule.from)) : "",
            rule.iif ? cockpit.format(_("in through $0"), list(rule.iif)) : "",
            rule.to ? cockpit.format(_("to $0"), list(rule.to)) : "",
            rule.oif ? cockpit.format(_("out through $0"), list(rule.oif)) : "",
            rule.fromHost ? _("sent by the host") : "",
            rule.family == "ip" ? _("IPv4 only") : rule.family == "ip6" ? _("IPv6 only") : "",
        ].filter(Boolean),
    };
}

/* What a plan adds, as nft has it */
export const addedLines = ({ added }: Plan): { chain: Hook, lines: string[] }[] =>
    HOOKS.map(chain => ({ chain, lines: added.filter(a => a.chain == chain).flatMap(a => formatRule(a.rule, `${a.chain} ${a.index + 1}`)) }))
            .filter(({ lines }) => lines.length > 0);

/*
 * Changes to what is there
 */

/* Another place for a rule of a chain */
export function moveRule(ruleset: Ruleset, name: string, from: number, to: number): Ruleset {
    const next = structuredClone(ruleset);
    const rules = next.chains.find(c => c.name == name)?.rules;
    if (rules && to >= 0 && to < rules.length)
        rules.splice(to, 0, ...rules.splice(from, 1));
    return next;
}

/* The chains whose rules name a set or jump to a chain */
export const usersOfSet = (ruleset: Ruleset, name: string) => ruleset.chains.filter(({ rules }) =>
    rules.some(r => [r.iif, r.oif, r.from, r.to, r.services].some(list => list?.includes("@" + name)))).map(c => c.name);
export const usersOfChain = (ruleset: Ruleset, name: string) => ruleset.chains.filter(({ rules }) =>
    rules.some(({ action }) => action.type == "jump" && action.chain == name)).map(c => c.name);

/* Another name for a set, also in the rules that use it */
export function renameSet(ruleset: Ruleset, from: string, to: string): Ruleset {
    const next = structuredClone(ruleset);
    for (const set of next.sets)
        if (set.name == from)
            set.name = to;
    for (const rule of next.chains.flatMap(c => c.rules))
        for (const field of ["iif", "oif", "from", "to", "services"] as const) {
            const list = rule[field];
            if (list)
                rule[field] = list.map(item => item == "@" + from ? "@" + to : item);
        }
    return next;
}
