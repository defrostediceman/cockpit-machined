/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The versions of the system that systemd-sysupdate keeps on this host */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionCloseButton } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { ListingTable } from "cockpit-components-table.jsx";
import { useDialogs } from 'dialogs.jsx';

import { type Job, cancelUpdate, forgetUpdate, readJob, reboot } from '../machinedApi/bootc';
import { type System, type SystemVersion, checkForNewSystem, readSystem, startSystemUpdate } from '../machinedApi/sysupdate';
import { errorMessage } from '../shared/util';
import { RestartDialog } from './dialogs';
import { JOB_INTERVAL, REFRESH_INTERVAL, UpdateProgress } from './progress';

const _ = cockpit.gettext;

const StateLabel = ({ state }: { state: SystemVersion["state"] }) => {
    switch (state) {
    case "booted": return <Label color="green">{_("Booted")}</Label>;
    case "installed": return <Label color="grey">{_("Installed")}</Label>;
    case "downloaded": return <Label color="grey">{_("Downloaded")}</Label>;
    case "incomplete": return <Label color="orange">{_("Incomplete")}</Label>;
    case "failed": return <Label color="red">{_("Did not start")}</Label>;
    }
};

export const SysupdateCard = () => {
    const Dialogs = useDialogs();
    const [system, setSystem] = useState<System | null>(null);
    const [job, setJob] = useState<Job | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    // null when there is none, undefined when nobody has asked
    const [available, setAvailable] = useState<string | null | undefined>(undefined);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<{ title: string, detail: string } | null>(null);
    const turn = useRef(0);

    const updating = job?.state == "running";

    const refresh = useCallback(async () => {
        const mine = ++turn.current;
        try {
            // in this order, so that an update that has ended is in what is read next
            const newJob = await readJob("system-update");
            const newSystem = await readSystem();
            if (mine != turn.current)
                return;
            setJob(newJob);
            setSystem(newSystem);
            setProblem(null);
        } catch (ex) {
            if (mine == turn.current)
                setProblem(errorMessage(ex));
        }
    }, []);

    useEffect(() => {
        refresh();
        const timer = window.setInterval(() => { if (!cockpit.hidden) refresh(); }, REFRESH_INTERVAL);
        return () => window.clearInterval(timer);
    }, [refresh]);

    // the progress of an update, and the versions once it has ended
    useEffect(() => {
        if (!updating)
            return;
        const timer = window.setInterval(() => readJob("system-update").then(
            now => { if (now.state == "running") setJob(now); else refresh(); },
            ex => setProblem(errorMessage(ex))), JOB_INTERVAL);
        return () => window.clearInterval(timer);
    }, [updating, refresh]);

    // what the server was asked for no longer holds once the versions are others
    const versions = system?.versions.map(v => v.version + v.state).join(" ");
    useEffect(() => setAvailable(undefined), [versions]);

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

    const forget = () => run("forget", _("The message could not be removed"), () => forgetUpdate("system-update"));
    const locked = !system || updating || !!busy || system.automatic;
    const next = system?.next;

    return (
        <Card id="sysupdate" className="ct-card">
            <CardHeader actions={{
                actions: (
                    <Flex>
                        <Button variant="secondary" id="sysupdate-check" isDisabled={locked} isLoading={busy == "check"}
                                onClick={() => run("check", _("The check for updates failed"), async () => setAvailable(await checkForNewSystem()))}>
                            {_("Check for updates")}
                        </Button>
                        {available &&
                            <Button variant={next ? "secondary" : "primary"} id="sysupdate-update" isDisabled={locked} isLoading={busy == "update"}
                                    onClick={() => run("update", _("The update could not be started"), startSystemUpdate)}>
                                {_("Install update")}
                            </Button>}
                        {next &&
                            <Button variant="primary" id="sysupdate-restart" isDisabled={locked}
                                    onClick={() => Dialogs.show(
                                        <RestartDialog next={cockpit.format(_("The host starts with version $0."), next)}
                                                       onApply={reboot} onDone={refresh} />)}>
                                {_("Restart")}
                            </Button>}
                    </Flex>
                )
            }}>
                <CardTitle component="h2">{_("System updates")}</CardTitle>
            </CardHeader>
            <CardBody>
                <Stack hasGutter>
                    {_("systemd-sysupdate installs new versions of the system beside the one that runs.")}
                    {problem &&
                        <Alert isInline variant="danger" id="sysupdate-problem" title={_("The versions of the system could not be read")}>
                            <span className="system-image-log">{problem}</span>
                        </Alert>}
                    {error &&
                        <Alert isInline variant="danger" id="sysupdate-error" title={error.title}
                               actionClose={<AlertActionCloseButton onClose={() => setError(null)} />}>
                            <span className="system-image-log">{error.detail}</span>
                        </Alert>}
                    {job?.state == "failed" &&
                        <Alert isInline variant="danger" id="sysupdate-failed" title={_("The last update failed")}
                               actionClose={<AlertActionCloseButton onClose={forget} />}>
                            <span className="system-image-log">{job.log}</span>
                        </Alert>}
                    {job?.state == "done" && system?.booted && !next &&
                        <Alert isInline variant="info" id="sysupdate-no-update" title={_("No newer version was installed")}
                               actionClose={<AlertActionCloseButton onClose={forget} />}>
                            <span className="system-image-log">{job.log}</span>
                        </Alert>}
                    {system && !system.booted &&
                        <Alert isInline variant="warning" id="sysupdate-unknown" title={_("The version that runs is not known")}>
                            {_("IMAGE_VERSION is missing from /etc/os-release. After an update, restart the host to use the new version.")}
                        </Alert>}
                    {system?.automatic && <Alert isInline variant="info" id="sysupdate-automatic" title={_("An automatic update is running")} />}
                    {updating
                        ? <UpdateProgress id="sysupdate-progress" job={job}>
                            <Button variant="secondary" id="sysupdate-cancel" isDisabled={!!busy} isLoading={busy == "cancel"}
                                    onClick={() => run("cancel", _("The update could not be cancelled"), () => cancelUpdate("system-update"))}>
                                {_("Cancel")}
                            </Button>
                        </UpdateProgress>
                        : available !== undefined &&
                            <Alert isInline variant={available ? "info" : "success"} id="sysupdate-found"
                                   title={available ? cockpit.format(_("Version $0 is available"), available) : _("There is no newer version")} />}
                    {next && !updating &&
                        <Alert isInline variant="info" id="sysupdate-next"
                               title={cockpit.format(_("Version $0 is installed and is used after a restart"), next)} />}
                    {system &&
                        <ListingTable variant="compact" aria-label={_("Versions")}
                                      emptyCaption={_("No version is installed")}
                                      columns={[_("State"), _("Version")]}
                                      rows={system.versions.map(({ version, state }) => ({
                                          columns: [{ title: <StateLabel state={state} /> }, { title: version }],
                                          props: { key: version, ...({ "data-version": version, "data-state": state } as object) },
                                      }))} />}
                </Stack>
            </CardBody>
        </Card>
    );
};
