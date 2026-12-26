/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The list of logged packets */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { ListingTable } from "cockpit-components-table.jsx";
import * as timeformat from "timeformat";

import { errorMessage } from '../shared/util';
import type { FirewallTable } from './engine';
import { type Logged, readLog } from './log';

const _ = cockpit.gettext;

/* How many packets the page keeps */
const KEEP = 200;

type Row = Exclude<Logged, { busy: number }>;

const columnsOf = (row: Row) => "missed" in row
    ? ["", "", "", _("More packets than are listed"), ""]
    : [row.links.join(" \u2192 "), row.from ?? "", row.to ?? "", row.what, row.prefix || cockpit.format(_("group $0"), row.group)];

export const LoggedCard = ({ tables }: { tables: FirewallTable[] }) => {
    const [rows, setRows] = useState<Row[]>([]);
    const [busy, setBusy] = useState<number[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [shown, setShown] = useState(!cockpit.hidden);
    // Another page of Cockpit ends the reading.  Another tab of the browser does not: that is where traffic to test with comes from.
    useEffect(() => {
        const look = () => { if (!document.hidden) setShown(!cockpit.hidden); };
        cockpit.addEventListener("visibilitychange", look);
        return () => cockpit.removeEventListener("visibilitychange", look);
    }, []);
    const groups = [...new Set(tables.flatMap(t => t.groups))].sort().join(" ");

    useEffect(() => {
        setBusy([]);
        setError(null);
        if (!groups || !shown)
            return;
        let stopped = false;
        const reader = readLog(groups.split(" "), logged => {
            if (stopped)
                return;
            const fresh = logged.flatMap(l => "busy" in l ? [] : [l]).reverse();
            setRows(rows => [...fresh, ...rows].slice(0, KEEP));
            setBusy(busy => [...busy, ...logged.flatMap(l => "busy" in l ? [l.busy] : [])]);
        });
        reader.catch(ex => { if (!stopped) setError(errorMessage(ex)); });
        return () => { stopped = true; reader.close() };
    }, [groups, shown]);

    return (
        <Card id="firewall-logged" className="ct-card">
            <CardHeader>
                <CardTitle component="h2">{_("Logged packets")}</CardTitle>
            </CardHeader>
            <CardBody>
                <Stack hasGutter>
                    {error && <Alert variant="warning" isInline title={_("Logged packets cannot be read")}>{error}</Alert>}
                    {busy.length > 0 &&
                        <Alert id="firewall-logged-busy" variant="info" isInline
                               title={cockpit.format(_("Another program, or this page in another window, reads NFLOG group $0. Its packets are not listed here."), busy.join(", "))} />}
                    <ListingTable variant="compact" aria-label={_("Logged packets")}
                                  emptyCaption={groups ? _("No packets yet") : _("No rule logs packets. Edit a rule or the policy of a chain to log them.")}
                                  columns={[_("Time"), _("Interface"), _("From"), _("To"), _("What"), _("Rule")]}
                                  rows={rows.map(row => ({
                                      columns: [timeformat.timeSeconds(row.time * 1000), ...columnsOf(row)],
                                  }))} />
                </Stack>
            </CardBody>
        </Card>
    );
};
