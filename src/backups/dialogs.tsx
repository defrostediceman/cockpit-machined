/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { ExpandableSection } from "@patternfly/react-core/dist/esm/components/ExpandableSection";
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { Progress } from "@patternfly/react-core/dist/esm/components/Progress";
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";
import { TextArea } from "@patternfly/react-core/dist/esm/components/TextArea";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack, StackItem } from "@patternfly/react-core/dist/esm/layouts/Stack";
import { FormHelper } from 'cockpit-components-form-helper.jsx';
import * as timeformat from 'timeformat';

import { errorMessage } from '../helpers';
import { validMachineName } from '../machinedApi/engine';
import {
    type Backup, type BackupDetails, type Container, type ContainerDetails, type Host, type Settings, type Status,
    DAYS, deleteBackup, findContainers, guestName, isVm, newPassword, readBackup, readContainerBackup, readHost, recoverySheet, restoreBackup,
    restoreContainer, restoreProgress, restoredConfig, saveSettings, turnOff,
} from '../machinedApi/backups';
import { ActionDialog } from '../components/machine/vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

/* What the page says after something was done */
export interface Message { title: string, detail: React.ReactNode }

export const bytes = (size: number | null | undefined) => size == null ? "" : cockpit.format_bytes(size, { base2: true });

export const ContainerLabel = ({ guest, user }: { guest: string, user: string | undefined }) => isVm(guest)
    ? null
    : <>
        <Label color="grey">{guest.startsWith("ct-") ? _("Container") : _("Podman")}</Label>
        {user && <Label color="grey">{user}</Label>}
    </>;

export const dayNames = (): Record<string, string> => ({
    Mon: _("Monday"), Tue: _("Tuesday"), Wed: _("Wednesday"), Thu: _("Thursday"), Fri: _("Friday"), Sat: _("Saturday"), Sun: _("Sunday"),
});

const keepNames = (): Record<keyof Settings["keep"], string> => ({
    last: _("Latest"), daily: _("Daily"), weekly: _("Weekly"), monthly: _("Monthly"),
});

const DEFAULTS: Omit<Settings, "host"> = {
    repository: "",
    exclude: [],
    containers: true,
    // also exists on the night the clocks go forward, and is ahead of updates at 04:00
    schedule: { time: "03:00", days: DAYS },
    keep: { last: 3, daily: 7, weekly: 4, monthly: 6 },
};

const download = (name: string, text: string) => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    link.download = name;
    link.click();
    URL.revokeObjectURL(link.href);
};

export const SettingsDialog = ({ status, host, onDone }: { status: Status, host: string, onDone: () => void }) => {
    const old = status.config;
    const [settings, setSettings] = useState<Settings>(old ? { ...old, containers: !!old.containers } : { ...DEFAULTS, host });
    const [create, setCreate] = useState(true);
    const [generated] = useState(newPassword);
    const [typed, setTyped] = useState("");
    const [env, setEnv] = useState("");
    const [stored, setStored] = useState(false);
    const [found, setFound] = useState<Record<string, Container> | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const { repository, schedule, keep, exclude, containers } = settings;
    const change = (part: Partial<Settings>) => setSettings({ ...settings, ...part });
    const include = (item: string, checked: boolean) => change({ exclude: checked ? exclude.filter(other => other != item) : [...exclude, item] });

    useEffect(() => {
        if (containers)
            findContainers().then(({ containers, problem }) => { setFound(containers); setProblem(problem) }, ex => setProblem(errorMessage(ex)));
    }, [containers]);

    const vms = status.guests.filter(isVm);
    // the password only matters for another place
    const moves = repository != old?.repository;
    const password = !moves ? "" : create ? generated : typed;
    const incomplete = !repository.trim() || (moves && (create ? !stored : !typed)) || (schedule && (!schedule.time || !schedule.days.length));

    return (
        <ActionDialog id="backups-settings" title={old ? _("Edit backup settings") : _("Set up backups")}
                      failure={old ? _("The settings could not be saved") : _("Backups could not be set up")} actionLabel={old ? _("Save") : _("Set up")}
                      variant="medium" problem={incomplete} onDone={onDone}
                      action={async () => {
                          await saveSettings({ ...settings, repository: repository.trim() },
                                             { password, env: moves ? env.split("\n").filter(Boolean) : [], create: moves && create });
                      }}>
            <FormGroup label={_("Back up to")} fieldId="backups-repository">
                <TextInput id="backups-repository" value={repository} onChange={(_ev, value) => change({ repository: value })} />
                <FormHelper helperText={_("A directory on another disk or a mounted network share, or a restic address such as sftp:backup@server:/srv/backup.")} />
                {moves &&
                    <ExpandableSection toggleText={_("Credentials")}>
                        <TextArea id="backups-env" aria-label={_("Credentials")} value={env} onChange={(_ev, value) => setEnv(value)} />
                        <FormHelper helperText={_("Environment variables such as AWS_ACCESS_KEY_ID=… for restic, one per line.")} />
                    </ExpandableSection>}
            </FormGroup>
            {moves &&
                <FormGroup label={_("Password")} fieldId="backups-create" isStack hasNoPaddingTop>
                    <Radio id="backups-create" name="backups-create" label={_("Create a new backup repository")}
                           isChecked={create} onChange={() => setCreate(true)}
                           body={create && <Stack hasGutter>
                               <code id="backups-password">{generated}</code>
                               <StackItem>
                                   <Button variant="link" isInline onClick={() => download("backup-recovery.txt", recoverySheet({ ...settings, repository: repository.trim() }, generated))}>
                                       {_("Download recovery sheet")}
                                   </Button>
                               </StackItem>
                               <Checkbox id="backups-stored" isChecked={stored} onChange={(_ev, checked) => setStored(checked)}
                                         label={_("I have stored the password outside the host. The backups cannot be read without it.")} />
                           </Stack>} />
                    <Radio id="backups-existing" name="backups-create" label={_("Use an existing backup repository")}
                           isChecked={!create} onChange={() => setCreate(false)}
                           body={!create &&
                               <TextInput id="backups-typed" type="password" aria-label={_("Password")} value={typed} onChange={(_ev, value) => setTyped(value)} />} />
                </FormGroup>}
            <FormGroup label={_("Schedule")} fieldId="backups-scheduled" isStack hasNoPaddingTop>
                <Checkbox id="backups-scheduled" label={_("Back up on a schedule")} isChecked={!!schedule}
                          onChange={(_ev, checked) => change({ schedule: checked ? DEFAULTS.schedule : null })} />
                {schedule && <>
                    <TextInput id="backups-time" type="time" aria-label={_("Time")} value={schedule.time}
                               onChange={(_ev, time) => change({ schedule: { ...schedule, time } })} />
                    <div className="backups-days">
                        {DAYS.map(day =>
                            <Checkbox key={day} id={"backups-day-" + day} label={dayNames()[day]} isChecked={schedule.days.includes(day)}
                                      onChange={(_ev, checked) => change({ schedule: { ...schedule, days: DAYS.filter(d => d == day ? checked : schedule.days.includes(d)) } })} />)}
                    </div>
                </>}
            </FormGroup>
            <FormGroup label={_("Keep")}>
                <div className="backups-keep">
                    {(Object.keys(keepNames()) as (keyof Settings["keep"])[]).map(key =>
                        <label key={key} htmlFor={"backups-keep-" + key}>
                            {keepNames()[key]}
                            <TextInput id={"backups-keep-" + key} type="number" min={0} max={9999} value={keep[key]}
                                       onChange={(_ev, value) => change({ keep: { ...keep, [key]: Math.trunc(Number(value)) } })} />
                        </label>)}
                </div>
                <FormHelper helperText={_("Number of backups to keep for each VM and container. All others are deleted after each backup. Set all to 0 to keep every backup.")} />
            </FormGroup>
            {vms.length > 0 &&
                <FormGroup label={_("VMs")} isStack hasNoPaddingTop>
                    {vms.map(guest =>
                        <Checkbox key={guest} id={"backups-guest-" + guest} label={guestName(guest)} isChecked={!exclude.includes(guest)}
                                  onChange={(_ev, checked) => include(guest, checked)} />)}
                    <FormHelper helperText={_("New VMs are included.")} />
                </FormGroup>}
            <FormGroup label={_("Containers")} isStack hasNoPaddingTop>
                <Checkbox id="backups-containers" label={_("Include containers")} isChecked={!!containers}
                          description={_("Running containers are paused for up to a minute during a backup.")}
                          onChange={(_ev, checked) => change({ containers: checked })} />
                {containers && problem &&
                    <Alert variant="warning" isInline title={found ? _("Some containers could not be listed") : _("The containers could not be listed")}>{problem}</Alert>}
                {containers && (!found
                    ? !problem && <FormHelper helperText={_("Loading containers...")} />
                    : <>
                        <div className="backups-containers">
                            {Object.entries(found).map(([guest, { name, user, paths }]) =>
                                <Checkbox key={guest} id={"backups-guest-" + guest} isChecked={!exclude.includes(guest)}
                                          label={<Flex gap={{ default: 'gapSm' }}>{name}<ContainerLabel guest={guest} user={user} /></Flex>}
                                          onChange={(_ev, checked) => include(guest, checked)}
                                          body={!exclude.includes(guest) && paths.filter(({ kind }) => kind == "data").map(({ path, size }) =>
                                              <Checkbox key={path} id={`backups-guest-${guest}:${path}`}
                                                        label={<>{path} <span className="backups-subtle">{bytes(size)}</span></>}
                                                        isChecked={!exclude.includes(`${guest}:${path}`)}
                                                        onChange={(_ev, checked) => include(`${guest}:${path}`, checked)} />)} />)}
                        </div>
                        <FormHelper helperText={_("New containers are included. Podman containers are backed up only if they run as a systemd service. They are listed after the service has started.")} />
                    </>)}
            </FormGroup>
        </ActionDialog>
    );
};

export const TurnOffDialog = ({ settings, onDone }: { settings: Settings, onDone: () => void }) =>
    <ActionDialog id="backups-off" title={_("Turn off backups?")} failure={_("Backups could not be turned off")}
                  actionLabel={_("Turn off")} danger onDone={onDone} action={async () => { await turnOff() }}>
        <p>{cockpit.format(_("The backups in $0 are kept. The password is deleted from the host. Without a stored copy, the backups cannot be read."), settings.repository)}</p>
    </ActionDialog>;

export const DeleteBackupDialog = ({ backup, onDone }: { backup: Backup, onDone: () => void }) =>
    <ActionDialog id="backups-delete" title={_("Delete backup?")} failure={_("The backup could not be deleted")}
                  actionLabel={_("Delete")} danger onDone={onDone} action={async () => { await deleteBackup(backup.id) }}>
        <p>{cockpit.format(_("This permanently deletes the backup of $0 from $1. The space is freed within a week."), guestName(backup.guest), timeformat.dateTime(backup.time))}</p>
    </ActionDialog>;

/* In percent, while there is one */
function useRestoreProgress(name: string) {
    const [percent, setPercent] = useState<number | null>(null);
    useEffect(() => {
        const file = cockpit.file(restoreProgress(name), { superuser: "require", syntax: JSON });
        file.watch((content: { percent: number } | null) => setPercent(content ? Math.round(content.percent * 100) : null));
        return () => file.close();
    }, [name]);
    return percent;
}

const Reading = () => <p className="backups-subtle">{_("Reading the backup...")}</p>;

export const RestoreDialog = ({ backup, guests, onDone, onRestored }: {
    backup: Backup, guests: string[], onDone: () => void, onRestored: (message: Message) => void,
}) => {
    const original = guestName(backup.guest);
    const isBackedUp = guests.includes(backup.guest);
    const [name, setName] = useState(isBackedUp ? original + "-restored" : original);
    const [details, setDetails] = useState<BackupDetails | null>(null);
    const [host, setHost] = useState<Host | null>(null);
    // null until they are changed
    const [autostart, setAutostart] = useState<boolean | null>(null);
    const [share, setShare] = useState<boolean | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const percent = useRestoreProgress(name);

    useEffect(() => {
        readBackup(backup.id)
                .then(async found => { setHost(await readHost(found)); setDetails(found) })
                .catch(ex => setProblem(errorMessage(ex)));
    }, [backup.id]);

    const isThere = isBackedUp || !!host?.hasOriginal;
    const taken = guests.includes("vm-" + name) || (isThere && name == original);
    const nameProblem = taken
        ? _("This name is already in use.")
        : name && !validMachineName(name) ? _("Use letters, digits, dashes, underscores and single dots, up to 64 characters.") : null;
    // two with the same address must not be in one network
    const plan = details && host && restoredConfig(name, details, host, !isThere);
    const isFromHere = details?.machineId == host?.machineId;
    const isOnlyOne = !isThere && isFromHere;
    const starts = !!details?.autostart && (autostart ?? isOnlyOne);
    const shares = share ?? isOnlyOne;
    return (
        <ActionDialog id="backups-restore" title={cockpit.format(_("Restore $0"), original)}
                      failure={_("The restore was not completed")} actionLabel={_("Restore")}
                      problem={!plan || taken || !validMachineName(name)} onDone={onDone}
                      action={async () => {
                          await restoreBackup(backup, { ...plan!, shares: shares ? plan!.shares : [] }, name, starts);
                          onRestored({ title: cockpit.format(_("$0 was restored"), name), detail: _("The VM is not started.") });
                      }}>
            {problem && <Alert variant="danger" isInline title={_("The backup could not be read")}>{problem}</Alert>}
            <p>{cockpit.format(_("Creates a new VM from the backup of $0. The VM is not started."), timeformat.dateTime(backup.time))}</p>
            {!plan && !problem && <Reading />}
            <FormGroup label={_("Name")} fieldId="backups-restore-name">
                <TextInput id="backups-restore-name" value={name} isDisabled={percent !== null}
                           validated={nameProblem ? "error" : "default"} onChange={(_ev, value) => setName(value)} />
                <FormHelper helperTextInvalid={nameProblem} />
            </FormGroup>
            {plan && !isThere && !isFromHere && (plan.config.mac || !!plan.config.cards?.length) &&
                <Alert id="backups-restore-elsewhere" variant="warning" isInline title={_("This backup is from another host")}>
                    {cockpit.format(_("$0 may still be running there. The new VM has the same MAC addresses. Do not run both in the same network."), original)}
                </Alert>}
            {details?.autostart &&
                <Checkbox id="backups-restore-autostart" label={_("Start when the host boots")} isChecked={starts} isDisabled={percent !== null}
                          onChange={(_ev, checked) => setAutostart(checked)}
                          description={isThere
                              ? cockpit.format(_("$0 is still on the host. Both would run after the next reboot."), original)
                              : isFromHere
                                  ? cockpit.format(_("Autostart was on for $0 when it was backed up."), original)
                                  : cockpit.format(_("$0 may still be running on another host."), original)} />}
            {plan && plan.shares.length > 0 &&
                <Checkbox id="backups-restore-shares" label={_("Allow access to these host directories")} isChecked={shares} isDisabled={percent !== null}
                          onChange={(_ev, checked) => setShare(checked)}
                          description={plan.shares.map(({ source, target, readOnly }) =>
                              <div key={target}>{source} ({readOnly ? _("read-only") : _("writable")})</div>)} />}
            {plan && plan.leftOut.length > 0 &&
                <Alert id="backups-restore-left-out" variant="warning" isInline title={_("Not everything is restored")}>
                    {plan.leftOut.map(text => <div key={text}>{text}</div>)}
                </Alert>}
            {percent !== null && <Progress id="backups-restore-progress" aria-label={_("Restoring")} value={percent} />}
        </ActionDialog>
    );
};

const Paths = ({ label, paths }: { label: string, paths: string[] }) => paths.length == 0
    ? null
    : <FormGroup label={label} hasNoPaddingTop>{paths.map(path => <div key={path}>{path}</div>)}</FormGroup>;

export const RestoreContainerDialog = ({ backup, onDone, onRestored }: {
    backup: Backup, onDone: () => void, onRestored: (message: Message) => void,
}) => {
    const [details, setDetails] = useState<ContainerDetails | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const percent = useRestoreProgress(backup.id);

    useEffect(() => {
        readContainerBackup(backup.id).then(setDetails, ex => setProblem(errorMessage(ex)));
    }, [backup.id]);

    const beside = (details?.paths ?? []).flatMap(({ path, target }) => target && target != path ? [target] : []);
    const next = beside.length
        ? _("The container keeps its current files. To use the restored files, stop it and swap the directories.")
        : _("Check the files, then start the container.");
    return (
        <ActionDialog id="backups-restore" title={cockpit.format(_("Restore $0"), guestName(backup.guest))}
                      failure={_("The restore was not completed")} actionLabel={_("Restore")}
                      problem={!details} onDone={onDone}
                      action={async () => {
                          await restoreContainer(backup.id);
                          onRestored({
                              title: cockpit.format(_("The files of $0 were restored"), guestName(backup.guest)),
                              detail: <>{next}{beside.map(path => <div key={path}>{path}</div>)}</>,
                          });
                      }}>
            {problem && <Alert variant="danger" isInline title={_("The backup could not be read")}>{problem}</Alert>}
            <p>
                {cockpit.format(_("Restores the files from the backup of $0. Nothing on the host is replaced, started or stopped."), timeformat.dateTime(backup.time))}{" "}
                {details && next}
            </p>
            {!details && !problem && <Reading />}
            <p>{_("Restored files and settings can run programs as root. Only restore backups from hosts that you trust.")}</p>
            {details && <>
                <Paths label={_("Original location")} paths={details.paths.filter(({ path, kind, target }) => target == path && kind != "settings").map(({ path }) => path)} />
                <Paths label={_("New location")} paths={beside} />
                <Paths label={_("Settings files")} paths={details.paths.filter(({ kind, target }) => target && kind == "settings").map(({ path }) => path)} />
                <Paths label={_("Not in this backup")} paths={details.leftOut} />
            </>}
            {percent !== null && <Progress id="backups-restore-progress" aria-label={_("Restoring")} value={percent} />}
        </ActionDialog>
    );
};
