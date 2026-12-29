/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* What has been customised on this host, and does it run? */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { Label, LabelGroup } from "@patternfly/react-core/dist/esm/components/Label";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { SearchInput } from "@patternfly/react-core/dist/esm/components/SearchInput";
import { Toolbar, ToolbarContent, ToolbarItem } from "@patternfly/react-core/dist/esm/components/Toolbar";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingPanel } from 'cockpit-components-listing-panel.jsx';
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { useEvent } from "hooks";
import { superuser } from "superuser.js";

import { errorMessage } from '../helpers';
import { type Change, type CustomUnit, type PlaceFilter, type StateFilter, matches, readUnitFiles, readUnits } from '../machinedApi/units';
import { Loaded } from '../shared/keep';

const _ = cockpit.gettext;

const REFRESH_INTERVAL = 10000;

superuser.reload_page_on_change();

function useUnits() {
    const [units, setUnits] = useState<CustomUnit[] | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const latest = useRef(0);

    const refresh = useCallback(async () => {
        const turn = ++latest.current;
        try {
            const found = await readUnits();
            if (turn == latest.current) {
                setUnits(found);
                setProblem(null);
            }
        } catch (ex) {
            if (turn == latest.current)
                setProblem(errorMessage(ex));
        }
    }, []);

    useEffect(() => {
        refresh();
        const timer = window.setInterval(() => { if (!cockpit.hidden) refresh(); }, REFRESH_INTERVAL);
        return () => window.clearInterval(timer);
    }, [refresh]);

    return { units, problem };
}

const changeText = (change: Change): string => ({
    added: _("Added"),
    overridden: _("Overridden"),
    extended: _("Extended"),
    masked: _("Masked"),
    transient: _("Transient"),
    generated: _("Generated"),
})[change];

/* The words of systemd for the state of a unit, as far as they are known here */
const stateText = (state: string): string => ({
    active: _("Active"),
    inactive: _("Inactive"),
    failed: _("Failed"),
    activating: _("Starting"),
    deactivating: _("Stopping"),
    reloading: _("Reloading"),
    "not-found": _("Not found"),
    "bad-setting": _("Invalid setting"),
    error: _("Error"),
} as Record<string, string>)[state] ?? state;

const State = ({ unit }: { unit: CustomUnit }) => {
    if (unit.load == "masked")
        return <Label color="grey">{_("Masked")}</Label>;
    if (unit.load == "not-found" || unit.load == "bad-setting" || unit.load == "error")
        return <Label color="red">{stateText(unit.load)}</Label>;
    if (unit.instances.length > 0) {
        const running = unit.instances.filter(i => i.active == "active").length;
        return <>{cockpit.format(cockpit.ngettext("$0 instance, $1 active", "$0 instances, $1 active", unit.instances.length), unit.instances.length, running)}</>;
    }
    if (!unit.active)
        return null;
    const color = unit.active == "active" ? "green" : unit.active == "failed" ? "red" : unit.active == "inactive" ? "grey" : "orange";
    return <Label color={color}>{unit.sub && unit.sub != "dead" && unit.sub != unit.active ? `${stateText(unit.active)} (${unit.sub})` : stateText(unit.active)}</Label>;
};

/* The page of Cockpit that starts, stops and shows the log of a unit */
const servicesPath = (unit: CustomUnit) =>
    "/system/services#/" + encodeURIComponent(unit.id) + (unit.manager == "user" ? "?owner=user" : "");

const Detail = ({ label, children }: { label: string, children: React.ReactNode }) => (
    <DescriptionListGroup>
        <DescriptionListTerm>{label}</DescriptionListTerm>
        <DescriptionListDescription className="units-name">{children}</DescriptionListDescription>
    </DescriptionListGroup>
);

const Details = ({ unit }: { unit: CustomUnit }) => (
    <DescriptionList isAutoFit>
        {unit.description && <Detail label={_("Description")}>{unit.description}</Detail>}
        {unit.fileState && <Detail label={_("At boot")}>{unit.fileState}</Detail>}
        {unit.vendor &&
            <Detail label={unit.load == "masked" ? _("Masks") : _("Replaces")}>{unit.vendor}</Detail>}
        {unit.source && <Detail label={_("Generated from")}>{unit.source}</Detail>}
        {unit.instances.length > 0 &&
            <Detail label={_("Instances")}>{unit.instances.map(i => `${i.id} (${stateText(i.active)})`).join(", ")}</Detail>}
        {unit.active &&
            <Detail label={_("Manage")}>
                <Button variant="link" isInline onClick={() => cockpit.jump(servicesPath(unit))}>{_("Open in Services")}</Button>
            </Detail>}
    </DescriptionList>
);

/* All of them in one, with the path above each, as systemctl cat has it */
const Files = ({ unit }: { unit: CustomUnit }) => (
    <Loaded deps={unit.files.join("\n")}
            load={async () => (await readUnitFiles(unit))
                    .map(({ path, text }) => `# ${path}\n${text.trim() || "# " + _("This file is empty")}`)
                    .join("\n\n")} />
);

const UnitsPage = ({ units, problem }: { units: CustomUnit[], problem: string | null }) => {
    const [text, setText] = useState("");
    const [place, setPlace] = useState<PlaceFilter>("custom");
    const [state, setState] = useState<StateFilter>("all");

    const filtered = text || place != "custom" || state != "all";
    const shown = units.filter(unit => matches(unit, { text, place, state }));
    const rows: ListingTableRowProps[] = shown.map(unit => {
        const key = `${unit.manager}:${unit.id}`;
        return {
            columns: [
                { title: <span className="units-name">{unit.id}</span>, header: true },
                { title: unit.manager == "system" ? _("System") : _("User") },
                {
                    title: (
                        <LabelGroup numLabels={4}>
                            {unit.changes.map(change => <Label key={change} variant="outline">{changeText(change)}</Label>)}
                        </LabelGroup>
                    )
                },
                { title: <State unit={unit} /> },
                { title: cockpit.format(cockpit.ngettext("$0 file", "$0 files", unit.files.length), unit.files.length), props: { modifier: "nowrap" } },
            ],
            expandedContent: <ListingPanel tabRenderers={[
                { name: _("Files"), renderer: Files, data: { unit } },
                { name: _("Details"), renderer: Details, data: { unit } },
            ]} />,
            props: { key, ...({ "data-row-id": key, "data-row-name": unit.id } as object) },
        };
    });

    return (
        <Page id="units" className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <Stack hasGutter>
                    {problem &&
                        <Alert isInline variant="danger" id="units-problem"
                               title={_("The list of units could not be refreshed and may be out of date")}>
                            {problem}
                        </Alert>}
                    <Card id="units-list" className="ct-card">
                        <CardHeader>
                            <CardTitle component="h1">{_("Customised units")}</CardTitle>
                        </CardHeader>
                        <CardBody>
                            <Toolbar inset={{ default: 'insetNone' }}>
                                <ToolbarContent>
                                    <ToolbarItem>
                                        <SearchInput id="units-filter" placeholder={_("Filter units")} value={text}
                                                     onChange={(_event, value) => setText(value)} onClear={() => setText("")} />
                                    </ToolbarItem>
                                    <ToolbarItem>
                                        <FormSelect id="units-place" aria-label={_("Location")} value={place}
                                                    onChange={(_event, value) => setPlace(value as PlaceFilter)}>
                                            <FormSelectOption value="custom" label={_("Set up manually")} />
                                            <FormSelectOption value="etc" label={_("In /etc")} />
                                            <FormSelectOption value="run" label={_("In /run")} />
                                            <FormSelectOption value="user" label={_("User units")} />
                                            <FormSelectOption value="transient" label={_("Transient")} />
                                            <FormSelectOption value="generator" label={_("Generated")} />
                                            <FormSelectOption value="all" label={_("All locations")} />
                                        </FormSelect>
                                    </ToolbarItem>
                                    <ToolbarItem>
                                        <FormSelect id="units-state" aria-label={_("State")} value={state}
                                                    onChange={(_event, value) => setState(value as StateFilter)}>
                                            <FormSelectOption value="all" label={_("Any state")} />
                                            <FormSelectOption value="failed" label={_("Failed")} />
                                            <FormSelectOption value="active" label={_("Active")} />
                                            <FormSelectOption value="inactive" label={_("Inactive")} />
                                            <FormSelectOption value="masked" label={_("Masked")} />
                                        </FormSelect>
                                    </ToolbarItem>
                                    <ToolbarItem alignSelf="center" className="units-subtle" id="units-count">
                                        {cockpit.format(_("$0 of $1 units"), shown.length, units.length)}
                                    </ToolbarItem>
                                </ToolbarContent>
                            </Toolbar>
                            <ListingTable variant="compact"
                                          aria-label={_("Customised units")}
                                          emptyCaption={units.length > 0 && filtered ? _("No units match the filter") : _("No units have been customised")}
                                          columns={[_("Name"), _("Owner"), _("Change"), _("State"), _("Files")]}
                                          rows={rows} />
                        </CardBody>
                    </Card>
                </Stack>
            </PageSection>
        </Page>
    );
};

export const UnitsApp = () => {
    useEvent(superuser, "changed");
    const { units, problem } = useUnits();

    if (!units) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {problem
                        ? <EmptyStatePanel title={_("The units could not be read")} paragraph={problem} />
                        : <EmptyStatePanel title={_("Loading...")} loading />}
                </PageSection>
            </Page>
        );
    }
    return <UnitsPage units={units} problem={problem} />;
};
