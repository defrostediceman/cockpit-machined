/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Are the virtual machines and containers of this host backed up, and how do I get one back? */

import React, { useCallback, useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionCloseButton, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";
import { PlusCircleIcon } from "@patternfly/react-icons";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { WithDialogs, useDialogs } from 'dialogs.jsx';
import { useEvent } from "hooks";
import { superuser } from "superuser.js";
import * as timeformat from 'timeformat';

import { errorMessage } from '../helpers';
import {
    type Backup, type Result, type Settings, type Status,
    DAYS, backupHealth, guestName, isVm, listBackups, problemText, readStatus, startBackup, stopBackup,
} from '../machinedApi/backups';
import { type Message, ContainerLabel, DeleteBackupDialog, RestoreContainerDialog, RestoreDialog, SettingsDialog, TurnOffDialog, bytes, dayNames } from './dialogs';
import { NotificationsCard } from './notifications';

const _ = cockpit.gettext;

superuser.reload_page_on_change();

function useBackups() {
    const [status, setStatus] = useState<Status | null>(null);
    const [backups, setBackups] = useState<Backup[] | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [listProblem, setListProblem] = useState<string | null>(null);

    const refresh = useCallback(() => {
        readStatus().then(found => { setStatus(found); setProblem(null) }, ex => setProblem(errorMessage(ex)));
    }, []);
    useEffect(refresh, [refresh]);
    useEffect(() => {
        const timer = window.setInterval(() => { if (!cockpit.hidden) refresh(); }, status?.running ? 2000 : 10000);
        return () => window.clearInterval(timer);
    }, [refresh, status?.running]);

    // this asks the place of the backups, so only when there can be others
    const list = useCallback(() => {
        listBackups().then(found => { setBackups(found); setListProblem(null) }, ex => setListProblem(errorMessage(ex)));
    }, []);
    const repository = status?.config?.repository;
    useEffect(() => { if (repository) list(); }, [list, repository, status?.state.ended]);

    return { status, backups, problem, listProblem, reload: () => { refresh(); if (repository) list(); } };
}

const HealthAlert = ({ status, isStopping, onRun, onStop }: {
    status: Status, isStopping: boolean, onRun: (guests: string[]) => void, onStop: () => void,
}) => {
    const { state, progress } = status;
    const failed = Object.entries(state.guests ?? {}).filter(([, result]) => result.code);
    // those that were deleted or excluded since cannot be tried again; none stands for all
    const included = failed.map(([guest]) => guest).filter(guest => status.guests.includes(guest) && !status.config?.exclude.includes(guest));
    const again = <AlertActionLink id="backups-again" onClick={() => onRun([])}>{_("Try again")}</AlertActionLink>;
    switch (backupHealth(status)) {
    case "running": {
        const isWaiting = (progress?.still ?? 0) >= 60;
        return (
            <Alert id="backups-health" isInline variant={isWaiting ? "warning" : "info"}
                   title={progress?.guest
                       ? cockpit.format(_("Backing up $0 ($1 of $2): $3%"), guestName(progress.guest), progress.index, progress.count, Math.round(progress.percent! * 100))
                       : _("Backing up")}
                   actionLinks={<AlertActionLink id="backups-stop" isDisabled={isStopping} onClick={onStop}>{_("Stop")}</AlertActionLink>}>
                {isWaiting && cockpit.format(_("The last progress was $0. The backup disk or server may not be responding. The backup continues when it responds."),
                                             timeformat.distanceToNow(Date.now() - progress!.still! * 1000))}
            </Alert>
        );
    }
    case "problem":
        return <Alert id="backups-health" isInline variant="danger" title={_("The last backup failed")} actionLinks={again}>{problemText(state.problem!)}</Alert>;
    case "failed":
        return (
            <Alert id="backups-health" isInline variant="danger"
                   actionLinks={<>
                       <AlertActionLink id="backups-again" onClick={() => onRun(included)}>{_("Try again")}</AlertActionLink>
                       {failed.some(([, result]) => result.code == "RESTART_NEEDED") &&
                           <AlertActionLink onClick={() => cockpit.jump("/machined")}>{_("Open Virtual machines")}</AlertActionLink>}
                   </>}
                   title={cockpit.format(cockpit.ngettext("$0 backup failed", "$0 backups failed", failed.length), failed.length)}>
                {failed.map(([guest, result]) => <div key={guest}>{guestName(guest)}: {problemText(result as { code: string, detail: string }, guestName(guest))}</div>)}
            </Alert>
        );
    case "overdue":
        return <Alert id="backups-health" isInline variant="warning" title={_("The last scheduled backup did not complete")} actionLinks={again} />;
    case "stopped":
        return <Alert id="backups-health" isInline variant="warning" title={_("The last backup was stopped before it finished")} actionLinks={again} />;
    case "never":
        return <Alert id="backups-health" isInline variant="info" title={_("No backup has been made yet")} />;
    case "some":
        return <Alert id="backups-health" isInline variant="info" title={_("Not all VMs and containers have a backup")} />;
    case "good": {
        const oldest = Math.min(state.ended!, ...Object.values(state.guests ?? {}).map(result => result.good!));
        const partial = Object.entries(state.guests ?? {}).filter(([, result]) => result.leftOut?.length);
        const title = status.config?.containers ? _("All VMs and containers were backed up $0") : _("All VMs were backed up $0");
        return (
            <Alert id="backups-health" isInline variant="success" title={cockpit.format(title, timeformat.distanceToNow(oldest * 1000))}>
                {partial.map(([guest, result]) =>
                    <div key={guest}>{cockpit.format(_("Not in the backup of $0: $1"), guestName(guest), result.leftOut!.join(", "))}</div>)}
            </Alert>
        );
    }
    }
};

const scheduleText = ({ schedule }: Settings) =>
    !schedule
        ? _("Manual backups only")
        : schedule.days.length == DAYS.length
            ? cockpit.format(_("Every day at $0"), schedule.time)
            : cockpit.format(_("$0 at $1"), schedule.days.map(day => dayNames()[day]).join(", "), schedule.time);

const howTexts = (): Record<Backup["how"], string> => ({
    off: _("Off"), running: _("Running"), paused: _("Paused"), live: _("Running, files copied at different times"),
});

const GuestBackups = ({ backups, guests, emptyCaption, onDone, onRestored }: {
    backups: Backup[], guests: string[], emptyCaption: string, onDone: () => void, onRestored: (message: Message) => void,
}) => {
    const Dialogs = useDialogs();
    return (
        <ListingTable variant="compact" aria-label={_("Backups")} emptyCaption={emptyCaption}
                      columns={[_("Created"), _("State"), _("Size"), { title: "", props: { "aria-label": _("Actions") } }]}
                      rows={backups.map(backup => ({
                          columns: [
                              { title: timeformat.dateTime(backup.time) },
                              { title: howTexts()[backup.how] },
                              { title: bytes(backup.size) },
                              {
                                  title: <>
                                      <Button className="backups-restore-button" variant="secondary" size="sm"
                                              onClick={() => Dialogs.show(isVm(backup.guest)
                                                  ? <RestoreDialog {...{ backup, guests, onDone, onRestored }} />
                                                  : <RestoreContainerDialog {...{ backup, onDone, onRestored }} />)}>{_("Restore")}</Button>
                                      <Button className="backups-delete-button" variant="secondary" size="sm" isDanger
                                              onClick={() => Dialogs.show(<DeleteBackupDialog backup={backup} onDone={onDone} />)}>{_("Delete")}</Button>
                                  </>,
                                  props: { className: "pf-v6-c-table__action" },
                              },
                          ],
                          props: { key: backup.id },
                      }))} />
    );
};

const ResultLabel = ({ guest, result, excluded }: { guest: string, result: Result | undefined, excluded: boolean }) => {
    if (excluded)
        return <Label color="grey">{_("Excluded")}</Label>;
    if (!result)
        return null;
    if (result.code)
        return <Label color="red">{_("Failed")}</Label>;
    return result.leftOut?.length
        ? <Label color="orange">{isVm(guest) ? _("Some disks not included") : _("Some files not included")}</Label>
        : <Label color="green">{_("Successful")}</Label>;
};

const BackupsPage = ({ status, settings, backups, problem, listProblem, host, reload }: {
    status: Status, settings: Settings, backups: Backup[] | null, problem: string | null, listProblem: string | null, host: string, reload: () => void,
}) => {
    const Dialogs = useDialogs();
    const [failure, setFailure] = useState<Message | null>(null);
    const [restored, setRestored] = useState<Message | null>(null);
    const [isStopping, setStopping] = useState(false);
    const start = (guests: string[]) => {
        setFailure(null);
        startBackup(guests).catch(ex => setFailure({ title: _("The backup could not be started"), detail: errorMessage(ex) }))
                .finally(reload);
    };
    const stop = () => {
        setFailure(null);
        setStopping(true);
        stopBackup().catch(ex => setFailure({ title: _("The backup could not be stopped"), detail: errorMessage(ex) }))
                .finally(() => { setStopping(false); reload() });
    };

    // those of this host, then what only the backups know
    const groups = new Map<string, Backup[]>(status.guests.map(guest => [settings.host + "/" + guest, []]));
    for (const backup of backups ?? []) {
        const key = backup.host + "/" + backup.guest;
        groups.set(key, [...groups.get(key) ?? [], backup]);
    }
    const rows: ListingTableRowProps[] = [...groups].map(([key, found]) => {
        const guest = key.slice(key.lastIndexOf("/") + 1);
        const from = key.slice(0, key.lastIndexOf("/"));
        const isOurs = from == settings.host;
        const isThere = isOurs && status.guests.includes(guest);
        const result = isThere ? status.state.guests?.[guest] : undefined;
        const seen = isThere ? status.state.seen?.[guest] : undefined;
        return {
            columns: [
                {
                    title: <Flex gap={{ default: 'gapSm' }}>
                        {seen?.name ?? guestName(guest)}
                        <ContainerLabel guest={guest} user={seen?.user} />
                        {!isOurs
                            ? <Label color="grey">{cockpit.format(_("On $0"), from)}</Label>
                            : !isThere && (isVm(guest) || settings.containers) && <Label color="grey">{_("No longer on the host")}</Label>}
                    </Flex>,
                    header: true
                },
                { title: found[0] ? timeformat.dateTime(found[0].time) : backups ? _("Never") : "" },
                { title: <ResultLabel guest={guest} result={result} excluded={isThere && settings.exclude.includes(guest)} /> },
                { title: result?.code ? "" : bytes(result?.added) },
                {
                    title: isThere &&
                        <Button className="backups-run-button" variant="secondary" size="sm" isDisabled={status.running || settings.exclude.includes(guest)}
                                onClick={() => start([guest])}>{_("Back up")}</Button>,
                    props: { className: "pf-v6-c-table__action" },
                },
            ],
            expandedContent: <GuestBackups backups={found} guests={status.guests} onDone={reload} onRestored={setRestored}
                                           emptyCaption={backups ? _("No backups") : listProblem ? _("The backups could not be listed") : _("Loading...")} />,
            props: { key, ...({ "data-row-name": guestName(guest) } as object) },
        };
    });

    const change = () => Dialogs.show(<SettingsDialog status={status} host={host} onDone={reload} />);

    return (
        <Page id="backups" className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <Stack hasGutter>
                    {problem && <Alert isInline variant="danger" title={_("The backup state could not be refreshed and may be out of date")}>{problem}</Alert>}
                    {failure && <Alert isInline variant="danger" title={failure.title}>{failure.detail}</Alert>}
                    {restored &&
                        <Alert id="backups-restored" isInline variant="success" title={restored.title}
                               actionClose={<AlertActionCloseButton onClose={() => setRestored(null)} />}>
                            {restored.detail}
                        </Alert>}
                    <HealthAlert status={status} isStopping={isStopping} onRun={start} onStop={stop} />
                    {settings.sameDisk &&
                        <Alert id="backups-same-disk" isInline variant="warning" title={_("Backups are on the same disk as the VMs and containers")}>
                            {_("If the disk fails, the backups are also lost.")}
                        </Alert>}
                    {settings.containers === undefined &&
                        <Alert id="backups-no-containers" isInline variant="info" title={_("Containers are not backed up")}
                               actionLinks={<AlertActionLink id="backups-add-containers" onClick={change}>{_("Edit settings")}</AlertActionLink>} />}
                    <Card id="backups-list" className="ct-card">
                        <CardHeader actions={{
                            actions: <>
                                <Button id="backups-run" variant="primary" isDisabled={status.running} onClick={() => start([])}>{_("Back up now")}</Button>
                                <Button id="backups-change" variant="secondary" onClick={change}>{_("Edit settings")}</Button>
                                <Button id="backups-turn-off" variant="secondary"
                                        onClick={() => Dialogs.show(<TurnOffDialog settings={settings} onDone={reload} />)}>{_("Turn off")}</Button>
                            </>
                        }}>
                            <CardTitle component="h1">{_("Backups")}</CardTitle>
                        </CardHeader>
                        <CardBody>
                            <DescriptionList isHorizontal>
                                <DescriptionListGroup>
                                    <DescriptionListTerm>{_("Back up to")}</DescriptionListTerm>
                                    <DescriptionListDescription>{settings.repository}</DescriptionListDescription>
                                </DescriptionListGroup>
                                <DescriptionListGroup>
                                    <DescriptionListTerm>{_("Schedule")}</DescriptionListTerm>
                                    <DescriptionListDescription>{scheduleText(settings)}</DescriptionListDescription>
                                </DescriptionListGroup>
                            </DescriptionList>
                            {listProblem && <Alert isInline variant="warning" title={_("The backups could not be listed")}>{listProblem}</Alert>}
                            <ListingTable variant="compact" aria-label={_("VMs and containers")} emptyCaption={_("No VMs or containers")}
                                          columns={[_("Name"), _("Last backup"), _("Result"), _("New data"), { title: "", props: { "aria-label": _("Actions") } }]}
                                          rows={rows} />
                        </CardBody>
                    </Card>
                    <NotificationsCard />
                </Stack>
            </PageSection>
        </Page>
    );
};

const SetUp = ({ status, host, reload }: { status: Status, host: string, reload: () => void }) => {
    const Dialogs = useDialogs();
    return (
        <EmptyStatePanel icon={PlusCircleIcon} title={_("Backups are not set up")}
                         paragraph={_("Create encrypted backups of VMs and containers on another disk or server.")}
                         action={_("Set up backups")}
                         onAction={() => Dialogs.show(<SettingsDialog status={status} host={host} onDone={reload} />)} />
    );
};

export const BackupsApp = () => {
    useEvent(superuser, "changed");
    const { status, backups, problem, listProblem, reload } = useBackups();
    const [host, setHost] = useState("");
    useEffect(() => {
        cockpit.file("/etc/hostname").read()
                .then(name => setHost(name?.trim() || "localhost"), () => setHost("localhost"));
    }, []);

    if (status?.config)
        return <WithDialogs><BackupsPage {...{ status, backups, problem, listProblem, host, reload }} settings={status.config} /></WithDialogs>;
    return (
        <WithDialogs>
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {superuser.allowed === false
                        ? <EmptyStatePanel title={_("Administrative access is needed for backups")} />
                        : !status
                            ? problem ? <EmptyStatePanel title={_("The backup state could not be read")} paragraph={problem} /> : <EmptyStatePanel title={_("Loading...")} loading />
                            : !status.restic
                                ? <EmptyStatePanel title={_("restic is not installed")} paragraph={_("Install the restic package or add it to the system image.")} />
                                : <SetUp {...{ status, host, reload }} />}
                    {status && <NotificationsCard />}
                </PageSection>
            </Page>
        </WithDialogs>
    );
};
