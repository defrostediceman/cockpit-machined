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
import { Progress } from "@patternfly/react-core/dist/esm/components/Progress";
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";
import { TextArea } from "@patternfly/react-core/dist/esm/components/TextArea";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { FormHelper } from 'cockpit-components-form-helper.jsx';
import * as timeformat from 'timeformat';

import { errorMessage } from '../helpers';
import { validMachineName } from '../machinedApi/engine';
import {
    type Backup, type BackupDetails, type Host, type Settings, type Status,
    DAYS, deleteBackup, guestName, newPassword, readBackup, readHost, recoverySheet, restoreBackup, restoreProgress, restoredConfig, saveSettings, turnOff,
} from '../machinedApi/backups';
import { ActionDialog } from '../components/machine/vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

export const dayNames = (): Record<string, string> => ({
    Mon: _("Monday"), Tue: _("Tuesday"), Wed: _("Wednesday"), Thu: _("Thursday"), Fri: _("Friday"), Sat: _("Saturday"), Sun: _("Sunday"),
});

const keepNames = (): Record<keyof Settings["keep"], string> => ({
    last: _("Last backups"), daily: _("Days"), weekly: _("Weeks"), monthly: _("Months"),
});

const DEFAULTS: Omit<Settings, "host"> = {
    repository: "",
    exclude: [],
    schedule: { time: "02:00", days: DAYS },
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
    const [settings, setSettings] = useState<Settings>(old ?? { ...DEFAULTS, host });
    const [create, setCreate] = useState(true);
    const [generated] = useState(newPassword);
    const [typed, setTyped] = useState("");
    const [env, setEnv] = useState("");
    const [stored, setStored] = useState(false);
    const { repository, schedule, keep, exclude } = settings;
    const change = (part: Partial<Settings>) => setSettings({ ...settings, ...part });

    // the password only matters for another place
    const moves = repository != old?.repository;
    const password = !moves ? "" : create ? generated : typed;
    const incomplete = !repository.trim() || (moves && (create ? !stored : !typed)) || (schedule && (!schedule.time || !schedule.days.length));

    return (
        <ActionDialog id="backups-settings" title={old ? _("Backup settings") : _("Set up backups")}
                      failure={_("Backups could not be set up")} actionLabel={old ? _("Save") : _("Set up")}
                      problem={incomplete} onDone={onDone}
                      action={async () => {
                          await saveSettings({ ...settings, repository: repository.trim() },
                                             { password, env: moves ? env.split("\n").filter(Boolean) : [], create: moves && create });
                      }}>
            <FormGroup label={_("Back up to")} fieldId="backups-repository">
                <TextInput id="backups-repository" value={repository} onChange={(_ev, value) => change({ repository: value })} />
                <FormHelper helperText={_("A directory on a mounted network share or another disk, or an address of restic such as sftp:backup@server:/srv/backup")} />
            </FormGroup>
            {moves && <>
                <FormGroup label={_("Password")} fieldId="backups-create" isStack hasNoPaddingTop>
                    <Radio id="backups-create" name="backups-create" label={_("Start new backups at this place")}
                           isChecked={create} onChange={() => setCreate(true)}
                           body={create && <>
                               <code id="backups-password">{generated}</code>{" "}
                               <Button variant="link" isInline onClick={() => download("backup-recovery.txt", recoverySheet({ ...settings, repository: repository.trim() }, generated))}>
                                   {_("Download recovery sheet")}
                               </Button>
                               <Checkbox id="backups-stored" isChecked={stored} onChange={(_ev, checked) => setStored(checked)}
                                         label={_("I have stored the password outside of this host. Without it nobody can read the backups.")} />
                           </>} />
                    <Radio id="backups-existing" name="backups-create" label={_("Use the backups that are there")}
                           isChecked={!create} onChange={() => setCreate(false)}
                           body={!create &&
                               <TextInput id="backups-typed" type="password" aria-label={_("Password")} value={typed} onChange={(_ev, value) => setTyped(value)} />} />
                </FormGroup>
                <ExpandableSection toggleText={_("Credentials")}>
                    <TextArea id="backups-env" aria-label={_("Credentials")} value={env} onChange={(_ev, value) => setEnv(value)} />
                    <FormHelper helperText={_("Variables for restic, one on each line, such as AWS_ACCESS_KEY_ID=…")} />
                </ExpandableSection>
            </>}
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
            <FormGroup label={_("Keep")} className="backups-keep">
                <div className="backups-days">
                    {(Object.keys(keep) as (keyof Settings["keep"])[]).map(key =>
                        <label key={key} htmlFor={"backups-keep-" + key}>
                            {keepNames()[key]}
                            <TextInput id={"backups-keep-" + key} type="number" min={0} max={9999} value={keep[key]}
                                       onChange={(_ev, value) => change({ keep: { ...keep, [key]: Math.trunc(Number(value)) } })} />
                        </label>)}
                </div>
                <FormHelper helperText={_("Of each virtual machine. The others are deleted after a backup. With 0 everywhere, all backups are kept.")} />
            </FormGroup>
            {status.guests.length > 0 &&
                <FormGroup label={_("Virtual machines")} isStack hasNoPaddingTop>
                    {status.guests.map(guest =>
                        <Checkbox key={guest} id={"backups-guest-" + guest} label={guestName(guest)} isChecked={!exclude.includes(guest)}
                                  onChange={(_ev, checked) => change({ exclude: checked ? exclude.filter(g => g != guest) : [...exclude, guest] })} />)}
                    <FormHelper helperText={_("New ones are included.")} />
                </FormGroup>}
        </ActionDialog>
    );
};

export const TurnOffDialog = ({ settings, onDone }: { settings: Settings, onDone: () => void }) =>
    <ActionDialog id="backups-off" title={_("Turn backups off?")} failure={_("Backups could not be turned off")}
                  actionLabel={_("Turn off")} danger onDone={onDone} action={async () => { await turnOff() }}>
        <p>{cockpit.format(_("The backups at $0 stay. This host forgets their password, which is needed to use them again."), settings.repository)}</p>
    </ActionDialog>;

export const DeleteBackupDialog = ({ backup, onDone }: { backup: Backup, onDone: () => void }) =>
    <ActionDialog id="backups-delete" title={_("Delete backup?")} failure={_("The backup could not be deleted")}
                  actionLabel={_("Delete")} danger onDone={onDone} action={async () => { await deleteBackup(backup.id) }}>
        <p>{cockpit.format(_("The backup of $0 from $1 is deleted. Its space is freed within a week."), guestName(backup.guest), timeformat.dateTime(backup.time))}</p>
    </ActionDialog>;

export const RestoreDialog = ({ backup, guests, onDone }: { backup: Backup, guests: string[], onDone: () => void }) => {
    const original = guestName(backup.guest);
    const isBackedUp = guests.includes(backup.guest);
    const [name, setName] = useState(isBackedUp ? original + "-restored" : original);
    const [details, setDetails] = useState<BackupDetails | null>(null);
    const [host, setHost] = useState<Host | null>(null);
    // null until they are changed
    const [autostart, setAutostart] = useState<boolean | null>(null);
    const [share, setShare] = useState<boolean | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [percent, setPercent] = useState<number | null>(null);

    useEffect(() => {
        readBackup(backup.id)
                .then(async found => { setHost(await readHost(found)); setDetails(found) })
                .catch(ex => setProblem(errorMessage(ex)));
    }, [backup.id]);

    useEffect(() => {
        const file = cockpit.file(restoreProgress(name), { superuser: "require", syntax: JSON });
        file.watch((content: { percent: number } | null) => setPercent(content ? Math.round(content.percent * 100) : null));
        return () => file.close();
    }, [name]);

    const isThere = isBackedUp || !!host?.hasOriginal;
    const taken = guests.includes("vm-" + name) || (isThere && name == original);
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
                      action={() => restoreBackup(backup, { ...plan!, shares: shares ? plan!.shares : [] }, name, starts)}>
            {problem && <Alert variant="danger" isInline title={_("The backup could not be read")}>{problem}</Alert>}
            <p>{cockpit.format(_("Creates a new virtual machine from the backup of $0. It is not started."), timeformat.dateTime(backup.time))}</p>
            <FormGroup label={_("Name")} fieldId="backups-restore-name">
                <TextInput id="backups-restore-name" value={name} isDisabled={percent !== null} onChange={(_ev, value) => setName(value)} />
                <FormHelper helperTextInvalid={taken ? _("This name is in use") : null} />
            </FormGroup>
            {plan && !isThere && !isFromHere && (plan.config.mac || !!plan.config.cards?.length) &&
                <Alert id="backups-restore-elsewhere" variant="warning" isInline title={_("This backup is of another host")}>
                    {cockpit.format(_("$0 can still be running there. The new virtual machine has the same MAC addresses, so both must not run in one network."), original)}
                </Alert>}
            {details?.autostart &&
                <Checkbox id="backups-restore-autostart" label={_("Start when the host boots")} isChecked={starts} isDisabled={percent !== null}
                          onChange={(_ev, checked) => setAutostart(checked)}
                          description={isThere
                              ? cockpit.format(_("$0 is still on this host, and both would run after the next boot."), original)
                              : isFromHere
                                  ? cockpit.format(_("$0 started at boot when it was backed up."), original)
                                  : cockpit.format(_("$0 can still be running on another host."), original)} />}
            {plan && plan.shares.length > 0 &&
                <Checkbox id="backups-restore-shares" label={_("Give it access to these directories of this host")} isChecked={shares} isDisabled={percent !== null}
                          onChange={(_ev, checked) => setShare(checked)}
                          description={plan.shares.map(({ source, target, readOnly }) =>
                              <div key={target}>{source} ({readOnly ? _("read-only") : _("writeable")})</div>)} />}
            {plan && plan.leftOut.length > 0 &&
                <Alert id="backups-restore-left-out" variant="warning" isInline title={_("Not everything is restored")}>
                    {plan.leftOut.map(text => <div key={text}>{text}</div>)}
                </Alert>}
            {percent !== null && <Progress id="backups-restore-progress" aria-label={_("Restoring")} value={percent} />}
        </ActionDialog>
    );
};
