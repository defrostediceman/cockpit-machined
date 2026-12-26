/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The files in /etc that are not as in the booted image */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Label, LabelGroup } from "@patternfly/react-core/dist/esm/components/Label";
import { SearchInput } from "@patternfly/react-core/dist/esm/components/SearchInput";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { ListingTable } from "cockpit-components-table.jsx";

import { type HostImage } from '../machinedApi/bootc';
import {
    type Difference, type Entry, type EtcFile, type EtcSources,
    canCompareEtc, readEtc, readEtcDifferences,
} from '../machinedApi/imageetc';
import { errorMessage } from '../shared/util';

const _ = cockpit.gettext;

const SHOWN = 200;

const FileState = ({ file }: { file: EtcFile }) => (
    <LabelGroup numLabels={3}>
        {file.state == "added"
            ? <Label color="green">{_("Added")}</Label>
            : file.state == "removed"
                ? <Label color="red">{_("Removed")}</Label>
                : <Label color="blue">{_("Modified")}</Label>}
        {file.notApplied && <Label color="orange">{_("Image change not applied")}</Label>}
        {file.notAppliedNext && <Label color="orange">{_("Staged change will not be applied")}</Label>}
    </LabelGroup>
);

const typeText = (entry: Entry) => entry.type == "d" ? _("Directory") : entry.type == "l" ? cockpit.format(_("Link to $0"), entry.target) : _("File");

/* What is not in the content: "Permissions: 644 in the image, 600 on this host" */
const attributes = ({ image, host }: EtcFile): string[] =>
    [
        [_("Type"), image && typeText(image), host && typeText(host)],
        [_("Permissions"), image?.mode, host?.mode],
        [_("Owner"), image?.owner, host?.owner],
    ].filter(([_title, a, b]) => a && b && a != b)
            .map(([title, a, b]) => cockpit.format(_("$0: $1 in the image, $2 on this host"), title, a, b));

const differenceTitle = (of: Difference["of"]): string => ({
    host: _("Difference between the booted image and this host"),
    update: _("Change in the booted image that was not applied"),
    nextUpdate: _("Change in the staged image that will not be applied"),
})[of];

const FileDetails = ({ sources, file }: { sources: EtcSources, file: EtcFile }) => {
    const [differences, setDifferences] = useState<Difference[] | null>(null);
    const [problem, setProblem] = useState<string | null>(null);

    useEffect(() => {
        let current = true;
        readEtcDifferences(sources, file).then(
            result => { if (current) setDifferences(result); },
            ex => { if (current) setProblem(errorMessage(ex)); });
        return () => { current = false };
    }, [sources, file]);

    return (
        <Stack hasGutter className="system-image-etc-details">
            {attributes(file).map(line => <div key={line}>{line}</div>)}
            {problem && <Alert isInline isPlain variant="danger" title={_("The files could not be compared")}>{problem}</Alert>}
            {!problem && !differences && <div className="system-image-subtle">{_("Comparing...")}</div>}
            {differences?.some(d => d.text === null) &&
                <div className="system-image-subtle">{_("The content is not shown, because not every user on this host can read the file.")}</div>}
            {differences?.filter(d => d.text).map(d => (
                <div key={d.of} data-difference={d.of}>
                    {differenceTitle(d.of)}
                    <pre className="system-image-diff">{d.text}</pre>
                </div>
            ))}
        </Stack>
    );
};

export const EtcCard = ({ host, locked }: { host: HostImage, locked: boolean }) => {
    const [etc, setEtc] = useState<Awaited<ReturnType<typeof readEtc>> | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [filter, setFilter] = useState("");
    const [expanded, setExpanded] = useState<Record<string, boolean>>({});
    const [showExpected, setShowExpected] = useState(false);
    const latest = useRef(0);

    const compare = useCallback(async (which: HostImage) => {
        const turn = ++latest.current;
        setBusy(true);
        try {
            const result = await readEtc(which);
            if (turn == latest.current) {
                setEtc(result);
                setProblem(null);
            }
        } catch (ex) {
            if (turn == latest.current)
                setProblem(errorMessage(ex));
        }
        if (turn == latest.current)
            setBusy(false);
    }, []);

    // reading all of /etc is only worth it when the versions are others, or on request
    const versions = JSON.stringify([host.booted, host.staged, host.rollback].map(v => v?.deployment));
    useEffect(() => {
        if (canCompareEtc(host) && !locked)
            compare(host);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [versions, locked, compare]);

    if (!canCompareEtc(host))
        return null;

    const files = etc?.files ?? [];
    const expected = files.filter(file => file.expected).length;
    const listed = files.filter(file => showExpected || !file.expected);
    const matching = listed.filter(file => ("/etc/" + file.path).includes(filter.trim()));
    const notApplied = files.filter(file => file.notApplied && !file.expected).length;
    const notAppliedNext = files.filter(file => file.notAppliedNext && !file.expected).length;

    return (
        <Card id="system-image-etc" className="ct-card">
            <CardHeader actions={{
                actions: (
                    <Button variant="secondary" id="system-image-etc-compare" isDisabled={busy || locked} isLoading={busy}
                            onClick={() => compare(host)}>
                        {_("Compare again")}
                    </Button>
                )
            }}>
                <CardTitle component="h2">{_("Differences in /etc")}</CardTitle>
            </CardHeader>
            <CardBody>
                <Stack hasGutter>
                    {problem &&
                        <Alert isInline variant="danger" id="system-image-etc-problem" title={_("/etc could not be compared with the image")}>
                            {problem}
                        </Alert>}
                    {notApplied > 0 &&
                        <Alert isInline variant="warning" id="system-image-etc-not-applied"
                               title={cockpit.format(cockpit.ngettext("The change to $0 file in the booted image was not applied",
                                                                      "The changes to $0 files in the booted image were not applied", notApplied), notApplied)}>
                            {_("What was modified on this host before the update takes precedence over the image.")}
                        </Alert>}
                    {notAppliedNext > 0 &&
                        <Alert isInline variant="warning" id="system-image-etc-not-applied-next"
                               title={cockpit.format(cockpit.ngettext("The change to $0 file in the staged image will not be applied",
                                                                      "The changes to $0 files in the staged image will not be applied", notAppliedNext), notAppliedNext)}>
                            {_("What is modified on this host takes precedence over the image.")}
                        </Alert>}
                    {etc &&
                        <div className="system-image-subtle" id="system-image-etc-note">
                            {etc.transient
                                ? _("Changes to /etc are lost with the next restart.")
                                : etc.hasPrevious
                                    ? _("These files are not as in the booted image. An update does not replace them.")
                                    : _("These files are not as in the booted image. An update does not replace them. Whether the image has changed them can only be told after an update.")}
                        </div>}
                    <Flex>
                        {(listed.length > 10 || filter) &&
                            <SearchInput className="system-image-etc-filter" aria-label={_("Filter files")} placeholder={_("Filter files")}
                                         value={filter} onChange={(_event, value) => setFilter(value)} onClear={() => setFilter("")} />}
                        {expected > 0 &&
                            <Checkbox id="system-image-etc-expected" isChecked={showExpected} onChange={(_event, value) => setShowExpected(value)}
                                      label={cockpit.format(_("Show expected differences ($0)"), expected)} />}
                    </Flex>
                    {etc
                        ? <ListingTable variant="compact" aria-label={_("Differences in /etc")}
                                        emptyCaption={listed.length > 0
                                            ? _("No files match")
                                            : files.length > 0 ? _("Only expected differences, such as keys and accounts of this host") : _("/etc is as in the booted image")}
                                        columns={[_("File"), _("State")]}
                                        onExpand={setExpanded}
                                        rows={matching.slice(0, SHOWN).map(file => ({
                                            columns: [
                                                { title: "/etc/" + file.path, props: { className: "system-image-path" } },
                                                { title: <FileState file={file} /> },
                                            ],
                                            // the table also renders what is not expanded
                                            expandedContent: expanded[file.path] ? <FileDetails sources={etc.sources} file={file} /> : " ",
                                            hasPadding: true,
                                            props: { key: file.path, ...({ "data-file": "/etc/" + file.path } as object) },
                                        }))} />
                        : !problem && <div className="system-image-subtle">{_("Comparing...")}</div>}
                    {matching.length > SHOWN &&
                        <div className="system-image-subtle">{cockpit.format(_("$0 of $1 files are shown. Use the filter to find others."), SHOWN, matching.length)}</div>}
                </Stack>
            </CardBody>
        </Card>
    );
};
