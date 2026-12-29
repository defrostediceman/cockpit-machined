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

import { reboot } from '../machinedApi/bootc';
import { type System, type SystemVersion, checkForNewSystem, readSystem, updateCommand } from '../machinedApi/sysupdate';
import { Command } from '../shared/command';
import { useRefresh } from '../shared/refresh';
import { errorMessage } from '../shared/util';
import { RestartDialog } from './dialogs';

const _ = cockpit.gettext;

export const REFRESH_INTERVAL = 30000;

const StateLabel = ({ state }: { state: SystemVersion["state"] }) => {
    switch (state) {
    case "booted": return <Label color="green">{_("Booted")}</Label>;
    case "installed": return <Label color="grey">{_("Installed")}</Label>;
    case "downloaded": return <Label color="grey">{_("Downloaded")}</Label>;
    case "incomplete": return <Label color="orange">{_("Incomplete")}</Label>;
    case "failed": return <Label color="red">{_("Did not start")}</Label>;
    }
};

/* The card can be the first of the page */
export const SysupdateCard = ({ heading }: { heading: "h1" | "h2" }) => {
    const Dialogs = useDialogs();
    const [system, setSystem] = useState<System | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    // null when there is none, undefined when nobody has asked
    const [available, setAvailable] = useState<string | null | undefined>(undefined);
    const [checking, setChecking] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const turn = useRef(0);

    const refresh = useCallback(async () => {
        const mine = ++turn.current;
        try {
            const newSystem = await readSystem();
            if (mine != turn.current)
                return;
            setSystem(newSystem);
            setProblem(null);
        } catch (ex) {
            if (mine == turn.current)
                setProblem(errorMessage(ex));
        }
    }, []);

    useRefresh(refresh, REFRESH_INTERVAL);

    // what the server was asked for no longer holds once the versions are others
    const versions = system?.versions.map(v => v.version + v.state).join(" ");
    useEffect(() => setAvailable(undefined), [versions]);

    const onCheck = async () => {
        setChecking(true);
        setError(null);
        setAvailable(undefined);
        try {
            setAvailable(await checkForNewSystem());
        } catch (ex) {
            setError(errorMessage(ex));
        }
        setChecking(false);
    };

    const locked = !system || checking || system.automatic;
    const update = system && updateCommand(system);
    const next = system?.next;

    return (
        <Card id="sysupdate" className="ct-card">
            <CardHeader actions={{
                actions: (
                    <Flex>
                        <Button variant="secondary" id="sysupdate-check" isDisabled={locked} isLoading={checking} onClick={onCheck}>
                            {_("Check for updates")}
                        </Button>
                        {next &&
                            <Button variant="primary" id="sysupdate-restart" isDisabled={locked}
                                    onClick={() => Dialogs.show(
                                        <RestartDialog next={cockpit.format(_("The host starts with version $0."), next)}
                                                       onApply={reboot} onDone={refresh} />)}>
                                {_("Reboot host")}
                            </Button>}
                    </Flex>
                )
            }}>
                <CardTitle component={heading}>{_("System updates")}</CardTitle>
            </CardHeader>
            <CardBody>
                <Stack hasGutter>
                    {_("systemd-sysupdate installs new versions. They are used after a reboot.")}
                    {problem &&
                        <Alert isInline variant="danger" id="sysupdate-problem" title={_("The system versions could not be read")}>
                            <span className="system-image-log">{problem}</span>
                        </Alert>}
                    {error &&
                        <Alert isInline variant="danger" id="sysupdate-error" title={_("The check for updates failed")}
                               actionClose={<AlertActionCloseButton onClose={() => setError(null)} />}>
                            <span className="system-image-log">{error}</span>
                        </Alert>}
                    {system && !system.booted &&
                        <Alert isInline variant="warning" id="sysupdate-unknown" title={_("The running version is unknown")}>
                            {_("IMAGE_VERSION is missing from /etc/os-release. After an update, reboot the host to use the new version.")}
                        </Alert>}
                    {system?.automatic && <Alert isInline variant="info" id="sysupdate-automatic" title={_("An automatic update is running")} />}
                    {available === null && <Alert isInline variant="success" id="sysupdate-found" title={_("No newer version is available")} />}
                    {available && !system?.automatic &&
                        <Alert isInline variant={update ? "info" : "warning"} id="sysupdate-found"
                               title={cockpit.format(_("Version $0 is available"), available)}>
                            {update
                                ? <>{_("Run this command on the host to install it:")}<Command>{update}</Command></>
                                : _("An update could delete the running version. Add ProtectVersion=%A to the definitions first.")}
                        </Alert>}
                    {next &&
                        <Alert isInline variant="info" id="sysupdate-next"
                               title={cockpit.format(_("Reboot the host to use version $0"), next)} />}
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
