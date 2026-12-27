/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Which version of its image does this host run, and is there a newer one? */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionCloseButton } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { Switch } from "@patternfly/react-core/dist/esm/components/Switch";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { WithDialogs, useDialogs } from 'dialogs.jsx';
import { useEvent } from "hooks";
import { superuser } from "superuser.js";
import * as timeformat from "timeformat";

import {
    type AutoUpdate, type Found, type HostImage, type Job, type Version,
    cancelUpdate, checkForUpdate, forgetUpdate, isBootcHost, previousIsNewer, readAutoUpdate, readHostImage, readJob, setAutoUpdate, setRollback, startUpdate,
} from '../machinedApi/bootc';
import { hasSystemDefinitions } from '../machinedApi/sysupdate';
import { errorMessage, logDebug } from '../shared/util';
import { AutoUpdateDialog, BootcRestartDialog, RollbackDialog } from './dialogs';
import { EtcCard } from './etc';
import { FileSystemsCard } from './filesystems';
import { JOB_INTERVAL, REFRESH_INTERVAL, UpdateProgress } from './progress';
import { SysupdateCard } from './sysupdate';

const _ = cockpit.gettext;

superuser.reload_page_on_change();

function useHostImage() {
    const [host, setHost] = useState<HostImage | null>(null);
    const [auto, setAuto] = useState<AutoUpdate | null>(null);
    const [job, setJob] = useState<Job | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const turns = useRef({ latest: 0, host: 0, waiting: false });

    /* With OSTree, "bootc status" waits until an update has ended.  So what is
     * known about that is shown first, and only a page that has no versions to
     * show yet asks for them meanwhile: they do not change until it has ended.
     */
    const refresh = useCallback(async () => {
        const now = turns.current;
        const turn = ++now.latest;
        const readHost = async () => {
            try {
                const newHost = await readHostImage();
                if (turn > now.host) {
                    now.host = turn;
                    setHost(newHost);
                    setProblem(null);
                }
            } catch (ex) {
                if (turn == now.latest)
                    setProblem(errorMessage(ex));
            }
        };
        try {
            const [newJob, newAuto] = await Promise.all([
                readJob(),
                readAutoUpdate().catch(ex => { logDebug("no state of automatic updates", ex); return null }),
            ]);
            if (turn != now.latest)
                return;
            setJob(newJob);
            setAuto(newAuto);
            if (newJob.state != "running" && !newAuto?.running) {
                await readHost();
            } else if (!now.host && !now.waiting) {
                now.waiting = true;
                readHost().finally(() => { now.waiting = false });
            }
        } catch (ex) {
            if (turn == now.latest)
                setProblem(errorMessage(ex));
        }
    }, []);

    useEffect(() => {
        refresh();
        const timer = window.setInterval(() => { if (!cockpit.hidden) refresh(); }, REFRESH_INTERVAL);
        return () => window.clearInterval(timer);
    }, [refresh]);

    // the progress of an update, and the versions once it or an automatic one has ended
    const running = job?.state == "running" || !!auto?.running;
    useEffect(() => {
        if (!running)
            return;
        const timer = window.setInterval(async () => {
            try {
                const now = await readJob();
                if (now.state == "running")
                    setJob(now);
                else
                    refresh();
            } catch (ex) {
                logDebug("no progress of the update", ex);
            }
        }, JOB_INTERVAL);
        return () => window.clearInterval(timer);
    }, [running, refresh]);

    return { host, auto, job, problem, refresh };
}

const shortDigest = (digest: string | null) => digest ? digest.replace(/^sha256:/, "").slice(0, 12) : "";

const FoundAlert = ({ found }: { found: Found }) => {
    switch (found) {
    case "available":
        return <Alert isInline variant="info" id="system-image-found" title={_("An update is available")} />;
    case "current":
        return <Alert isInline variant="success" id="system-image-found" title={_("This host is up to date")} />;
    case "staged":
        return <Alert isInline variant="success" id="system-image-found" title={_("The latest version is staged and starts with the next restart")} />;
    case "previous":
        return (
            <Alert isInline variant="info" id="system-image-found" title={_("The latest version is already on this host, as the rollback version")}>
                {_("To use it again, roll back to it. Otherwise wait for a newer version.")}
            </Alert>
        );
    }
};

const SystemImagePage = ({ host, auto, job, problem, refresh, sysupdate }: {
    host: HostImage, auto: AutoUpdate | null, job: Job | null, problem: string | null, refresh: () => Promise<void>, sysupdate: boolean
}) => {
    const Dialogs = useDialogs();
    const [found, setFound] = useState<Found | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<{ title: string, detail: string } | null>(null);

    const updating = job?.state == "running";
    const locked = updating || !!busy || !!auto?.running;

    // what the registry was asked for no longer holds once the versions are others
    const versions = [host.booted, host.staged, host.rollback].map(v => v?.digest).join(" ");
    useEffect(() => setFound(null), [versions]);

    const run = async (name: string, title: string, action: () => Promise<void>) => {
        setBusy(name);
        setError(null);
        try {
            await action();
        } catch (ex) {
            setError({ title, detail: errorMessage(ex) });
        }
        await refresh();
        setBusy(null);
    };

    const row = (id: string, version: Version, state: React.ReactNode, next: boolean, action?: React.ReactNode): ListingTableRowProps => ({
        columns: [
            { title: state },
            { title: version.version ?? "" },
            { title: version.built ? timeformat.dateTime(version.built) : "" },
            { title: <code title={version.digest ?? ""}>{shortDigest(version.digest)}</code> },
            { title: next ? <Label color="blue">{_("Next restart")}</Label> : null },
            { title: action ?? null, props: { className: "pf-v6-c-table__action" } },
        ],
        props: { key: id, ...({ "data-row-id": id } as object) },
    });

    const rows: ListingTableRowProps[] = [];
    if (host.staged)
        rows.push(row("staged", host.staged, <Label color="blue">{_("Staged")}</Label>, !host.rollbackQueued && !host.staged.downloadOnly));
    if (host.booted)
        rows.push(row("booted", host.booted, <Label color="green">{_("Booted")}</Label>, !host.rollbackQueued && (!host.staged || host.staged.downloadOnly)));
    if (host.rollback)
        rows.push(row("rollback", host.rollback, <Label color="grey">{_("Rollback")}</Label>, host.rollbackQueued,
                      host.rollbackQueued
                          ? <Button variant="secondary" size="sm" id="system-image-stay" isDisabled={locked} isLoading={busy == "stay"}
                                    onClick={() => run("stay", _("The selection could not be changed"), () => setRollback(false))}>
                              {_("Keep booted version")}
                          </Button>
                          : <Button variant="secondary" size="sm" id="system-image-rollback" isDisabled={locked}
                                    onClick={() => Dialogs.show(<RollbackDialog host={host} auto={auto} onDone={refresh} />)}>
                              {_("Roll back")}
                          </Button>));

    const image = host.staged ?? host.booted;
    const pending = !!host.staged || host.rollbackQueued;

    return (
        <Page id="system-image" className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <Stack hasGutter>
                    {problem &&
                        <Alert isInline variant="danger" id="system-image-problem"
                               title={_("The state of this host could not be read. The information shown may be out of date.")}>
                            {problem}
                        </Alert>}
                    {error &&
                        <Alert isInline variant="danger" id="system-image-error" title={error.title}
                               actionClose={<AlertActionCloseButton onClose={() => setError(null)} />}>
                            <span className="system-image-log">{error.detail}</span>
                        </Alert>}
                    {job?.state == "failed" &&
                        <Alert isInline variant="danger" id="system-image-failed" title={_("The last update failed")}
                               actionClose={<AlertActionCloseButton onClose={() => run("forget", _("The message could not be removed"), forgetUpdate)} />}>
                            <span className="system-image-log">{job.log}</span>
                        </Alert>}
                    {/* the same image can have another digest in the registry, as when it was compressed again */}
                    {job?.state == "done" && !host.staged &&
                        <Alert isInline variant="info" id="system-image-no-update" title={_("bootc did not install a new version")}
                               actionClose={<AlertActionCloseButton onClose={() => run("forget", _("The message could not be removed"), forgetUpdate)} />}>
                            <span className="system-image-log">{job.log}</span>
                        </Alert>}
                    {host.usrOverlay?.writable &&
                        <Alert isInline variant="warning" id="system-image-overlay"
                               title={host.usrOverlay.persistent ? _("/usr has been made writable for a hotfix") : _("/usr has been made writable until the next restart")}>
                            {host.usrOverlay.persistent
                                ? _("Changes made in /usr are lost with the next update.")
                                : _("Changes made in /usr are lost with the restart.")}
                        </Alert>}
                    {previousIsNewer(host) &&
                        <Alert isInline variant="warning" id="system-image-not-started" title={_("The rollback version is newer than the booted one")}>
                            {_("The newer version did not start, or this host was rolled back.")}
                        </Alert>}
                    <Card id="system-image-versions" className="ct-card">
                        <CardHeader actions={{
                            actions: (
                                <Flex>
                                    <Button variant="secondary" id="system-image-check" isDisabled={locked || !image?.image} isLoading={busy == "check"}
                                            onClick={() => run("check", _("The check for updates failed"), async () => setFound(await checkForUpdate(host)))}>
                                        {_("Check for updates")}
                                    </Button>
                                    {found == "available" &&
                                        <Button variant={pending ? "secondary" : "primary"} id="system-image-update" isDisabled={locked} isLoading={busy == "update"}
                                                onClick={() => run("update", _("The update could not be started"), startUpdate)}>
                                            {_("Download update")}
                                        </Button>}
                                    {pending &&
                                        <Button variant="primary" id="system-image-restart" isDisabled={locked}
                                                onClick={() => Dialogs.show(<BootcRestartDialog host={host} onDone={refresh} />)}>
                                            {_("Restart")}
                                        </Button>}
                                </Flex>
                            )
                        }}>
                            <CardTitle component="h2">{_("System image")}</CardTitle>
                        </CardHeader>
                        <CardBody>
                            <Stack hasGutter>
                                <DescriptionList isHorizontal>
                                    <DescriptionListGroup>
                                        <DescriptionListTerm>{_("Image")}</DescriptionListTerm>
                                        <DescriptionListDescription id="system-image-name" className="system-image-name">
                                            {image?.image ?? _("This host does not follow an image")}
                                        </DescriptionListDescription>
                                    </DescriptionListGroup>
                                </DescriptionList>
                                {updating
                                    ? <UpdateProgress job={job}>
                                        <Button variant="secondary" id="system-image-cancel" isDisabled={!!busy} isLoading={busy == "cancel"}
                                                onClick={() => run("cancel", _("The update could not be cancelled"), cancelUpdate)}>
                                            {_("Cancel")}
                                        </Button>
                                    </UpdateProgress>
                                    : found && <FoundAlert found={found} />}
                                <ListingTable variant="compact" aria-label={_("Versions")}
                                              emptyCaption={_("This host was not started from an image")}
                                              columns={[_("State"), _("Version"), _("Built"), _("Digest"), "", ""]}
                                              rows={rows} />
                            </Stack>
                        </CardBody>
                    </Card>
                    {sysupdate && <SysupdateCard />}
                    <FileSystemsCard host={host} />
                    <EtcCard host={host} locked={updating || !!auto?.running} />
                    {auto?.exists &&
                        <Card id="system-image-auto" className="ct-card">
                            <CardHeader>
                                <CardTitle component="h2">{_("Automatic updates")}</CardTitle>
                            </CardHeader>
                            <CardBody>
                                <Stack hasGutter>
                                    <Switch id="system-image-auto-switch" isChecked={auto.enabled} isDisabled={locked}
                                            label={auto.restarts === false
                                                ? _("Download updates automatically, for the next restart")
                                                : auto.restarts
                                                    ? _("Install updates automatically and restart the host")
                                                    : _("Run the update service of this host automatically")}
                                            onChange={(_event, on) => {
                                                if (on && auto.restarts !== false)
                                                    Dialogs.show(<AutoUpdateDialog auto={auto} onDone={refresh} />);
                                                else
                                                    run("auto", _("Automatic updates could not be changed"), () => setAutoUpdate(on));
                                            }} />
                                    <div id="system-image-auto-state">
                                        {auto.running
                                            ? _("An automatic update is running")
                                            : auto.next
                                                ? cockpit.format(_("Next update: $0"), timeformat.dateTime(auto.next))
                                                : auto.enabled && !auto.active && _("Turned on, but not running: the conditions of the timer are not met on this host")}
                                    </div>
                                </Stack>
                            </CardBody>
                        </Card>}
                </Stack>
            </PageSection>
        </Page>
    );
};

const BootcImage = ({ sysupdate }: { sysupdate: boolean }) => {
    const { host, auto, job, problem, refresh } = useHostImage();

    if (!host) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {problem
                        ? <EmptyStatePanel title={_("The system image could not be read")} paragraph={problem} />
                        : job?.state == "running"
                            ? <Card id="system-image-updating" className="ct-card">
                                <CardHeader>
                                    <CardTitle component="h2">{_("The system image is being updated")}</CardTitle>
                                </CardHeader>
                                <CardBody>
                                    <Stack hasGutter>
                                        <UpdateProgress job={job} />
                                        {_("The versions are shown when the update has finished.")}
                                    </Stack>
                                </CardBody>
                            </Card>
                            : <EmptyStatePanel title={auto?.running ? _("An automatic update is running") : _("Loading...")} loading />}
                </PageSection>
            </Page>
        );
    }
    return <SystemImagePage host={host} auto={auto} job={job} problem={problem} refresh={refresh} sysupdate={sysupdate} />;
};

export const SystemImageApp = () => {
    useEvent(superuser, "changed");
    const { allowed } = superuser;
    const [updaters, setUpdaters] = useState<{ bootc: boolean, sysupdate: boolean } | null>(null);

    // both only answer administrators, and whether this is one is not known at first
    useEffect(() => {
        if (allowed)
            Promise.all([isBootcHost(), hasSystemDefinitions()]).then(([bootc, sysupdate]) => setUpdaters({ bootc, sysupdate }));
    }, [allowed]);

    if (updaters?.bootc)
        return <WithDialogs><BootcImage sysupdate={updaters.sysupdate} /></WithDialogs>;
    return (
        <WithDialogs>
            <Page id="system-image" className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {allowed === false
                        ? <EmptyStatePanel title={_("Administrative access is required")}
                                           paragraph={_("The system image is shown only to administrators.")} />
                        : !updaters
                            ? <EmptyStatePanel title={_("Loading...")} loading />
                            : updaters.sysupdate
                                ? <SysupdateCard />
                                : <EmptyStatePanel title={_("This host has no system image")}
                                                   paragraph={_("It does not boot with bootc, and systemd-sysupdate has no definitions for the system.")} />}
                </PageSection>
            </Page>
        </WithDialogs>
    );
};
