/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* A firewall on nftables.  All that this page asks the host is
 * what nft and the kernel know; it does not care who set up the network.
 */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { ListingPanel } from 'cockpit-components-listing-panel.jsx';
import { ListingTable } from "cockpit-components-table.jsx";
import { WithDialogs } from 'dialogs.jsx';
import { useEvent } from "hooks";
import { superuser } from "superuser.js";

import { Loaded } from '../shared/keep';
import { errorMessage } from '../shared/util';
import { FirewallCards } from './chains';
import { LoggedCard } from './logged';
import { type FirewallTable, legacyFirewallLeft, listTables, readTable, removeLegacyFirewall } from './engine';

const _ = cockpit.gettext;

const REFRESH_INTERVAL = 5000;

superuser.reload_page_on_change();

/* Counts the changes made here, so that what shows rules reads them again */
let changes = 0;

const TableRules = ({ table }: { table: FirewallTable }) =>
    <Loaded load={() => readTable(table)} deps={table.family + table.name + table.rules + ":" + changes} />;

const TablesCard = ({ tables, problem }: { tables: FirewallTable[] | null | undefined, problem: string | null }) => (
    <Card id="firewall-tables" className="ct-card">
        <CardHeader>
            <CardTitle component="h2">{_("All tables of nftables")}</CardTitle>
        </CardHeader>
        <CardBody>
            <ListingTable variant="compact"
                          aria-label={_("Firewall tables")}
                          emptyCaption={problem ?? (tables === undefined || (tables === null && superuser.allowed === null)
                              ? _("Loading...")
                              : tables === null ? _("Administrative access is needed to see the firewall") : _("No tables"))}
                          columns={[_("Table"), _("Family"), _("Hooks"), _("Chains"), _("Rules")]}
                          rows={(tables ?? []).map(t => ({
                              columns: [
                                  { title: t.name },
                                  { title: t.family },
                                  { title: [...new Set(t.chains.map(c => c.hook).filter(Boolean))].join(", ") },
                                  { title: t.chains.length },
                                  { title: t.rules },
                              ],
                              expandedContent: <ListingPanel tabRenderers={[{ name: _("Rules"), renderer: TableRules, data: { table: t } }]} />,
                              props: { key: t.family + t.name, ...({ "data-row-name": t.name } as object) },
                          }))} />
        </CardBody>
    </Card>
);

/* The firewall of builds before 0.6, if any of it is left */
const LegacyFirewall = ({ tables, onChange }: { tables: FirewallTable[] | null | undefined, onChange: () => void }) => {
    const [left, setLeft] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const loaded = tables?.some(t => t.family == "inet" && t.name == "cockpit_machined");

    useEffect(() => {
        let stopped = false;
        legacyFirewallLeft(tables).then(l => { if (!stopped) setLeft(l); });
        return () => { stopped = true };
    }, [tables === undefined, tables === null, loaded]); // eslint-disable-line react-hooks/exhaustive-deps

    if (!left)
        return null;
    const remove = () => {
        setBusy(true);
        setError(null);
        removeLegacyFirewall().then(() => { setLeft(false); onChange() }, ex => setError(errorMessage(ex)))
                .finally(() => setBusy(false));
    };
    return (
        <Alert id="firewall-legacy" isInline variant="warning"
               title={_("The firewall of an earlier version of this page is still on the host")}
               actionLinks={!busy && <AlertActionLink onClick={remove}>{_("Remove it")}</AlertActionLink>}>
            <p>
                {_("Table inet cockpit_machined, /etc/nftables/cockpit-machined.nft and cockpit-machined-firewall.service are no longer used. Removing them also removes the filtering of that table. Set up the rules here first.")}
            </p>
            {error && <p>{error}</p>}
        </Alert>
    );
};

export const FirewallApp = () => {
    useEvent(superuser, "changed");
    const [tables, setTables] = useState<FirewallTable[] | null | undefined>(undefined);
    // why nft gave no tables, when it is not the access
    const [problem, setProblem] = useState<string | null>(null);
    const [polls, setPolls] = useState(0);
    const [generation, setGeneration] = useState(0);

    useEffect(() => {
        let stopped = false;
        const refresh = () => {
            if (cockpit.hidden)
                return;
            listTables().then(t => ({ tables: t, problem: null }), ex => ({ tables: [], problem: errorMessage(ex) }))
                    .then(result => {
                        if (stopped)
                            return;
                        setTables(result.tables);
                        setProblem(result.problem);
                        setPolls(p => p + 1);
                    });
        };
        refresh();
        const timer = window.setInterval(refresh, REFRESH_INTERVAL);
        return () => {
            stopped = true;
            window.clearInterval(timer);
        };
    }, [generation]);

    return (
        <WithDialogs>
            <Page id="firewall" className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    <Stack hasGutter>
                        <LegacyFirewall tables={tables} onChange={() => { changes++; setGeneration(g => g + 1) }} />
                        <FirewallCards generation={tables?.reduce((sum, t) => sum + t.rules, 0) ?? 0}
                                       polls={polls} tables={tables}
                                       onChange={() => { changes++; setGeneration(g => g + 1) }} />
                        {tables && !problem && <LoggedCard tables={tables} />}
                        <TablesCard tables={tables} problem={problem} />
                    </Stack>
                </PageSection>
            </Page>
        </WithDialogs>
    );
};
