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
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { WithDialogs, useDialogs } from 'dialogs.jsx';
import { useEvent } from "hooks";
import { superuser } from "superuser.js";
import * as timeformat from "timeformat";

import {
    type AutoUpdate, type Found, type HostImage, type Version,
    ROLLBACK_COMMAND, UPDATE_COMMAND, autoUpdateCommand, checkForUpdate, isBootcHost, previousIsNewer, readAutoUpdate, readHostImage,
} from '../machinedApi/bootc';
import { hasSystemDefinitions } from '../machinedApi/sysupdate';
import { Command } from '../shared/command';
import { useRefresh } from '../shared/refresh';
import { errorMessage, logDebug } from '../shared/util';
import { BootcRestartDialog } from './dialogs';
import { EtcCard } from './etc';
import { FileSystemsCard } from './filesystems';
import { REFRESH_INTERVAL, SysupdateCard } from './sysupdate';

const _ = cockpit.gettext;

superuser.reload_page_on_change();

function useHostImage() {
    const [host, setHost] = useState<HostImage | null>(null);
    const [auto, setAuto] = useState<AutoUpdate | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const reading = useRef<Promise<void> | null>(null);

    const refresh = useCallback(() => {
        readAutoUpdate().then(setAuto, ex => { logDebug("no state of automatic updates", ex); setAuto(null) });
        // with OSTree, "bootc status" waits until an update has ended, so there is only one at a time
        reading.current ??= readHostImage()
                .then(newHost => { setHost(newHost); setProblem(null) }, ex => setProblem(errorMessage(ex)))
                .finally(() => { reading.current = null });
        return reading.current;
    }, []);

    useRefresh(refresh, REFRESH_INTERVAL);

    return { host, auto, problem, refresh };
}

const shortDigest = (digest: string | null) => digest ? digest.replace(/^sha256:/, "").slice(0, 12) : "";

const FoundAlert = ({ found, host }: { found: Found, host: HostImage }) => {
    switch (found) {
    case "available":
        return (
            <Alert isInline variant="info" id="system-image-found" title={_("An update is available")}>
                {_("Run this command on the host to download it for the next reboot:")}
                <Command>{UPDATE_COMMAND}</Command>
            </Alert>
        );
    case "current":
        return <Alert isInline variant="success" id="system-image-found" title={_("The host is up to date")} />;
    case "staged":
        return (
            <Alert isInline variant="success" id="system-image-found"
                      title={host.staged?.downloadOnly ? _("The latest version is downloaded") : _("The latest version is staged")} />
        );
    case "previous":
        return (
            <Alert isInline variant="info" id="system-image-found" title={_("The latest version is the rollback version")}>
                {_("Roll back to use it, or wait for a newer version.")}
            </Alert>
        );
    }
};

/* A version that is only downloaded needs more than a restart, which the button of the page does */
const PendingAlert = ({ host }: { host: HostImage }) => {
    if (host.staged?.downloadOnly && !host.rollbackQueued) {
        return (
            <Alert isInline variant="info" id="system-image-pending" title={_("Reboot the host to use the downloaded version")}>
                {_("Use the button on this page. Any other reboot does not start this version.")}
            </Alert>
        );
    }
    return (
        <Alert isInline variant="info" id="system-image-pending"
               title={host.rollbackQueued ? _("Reboot the host to use the rollback version") : _("Reboot the host to use the staged version")} />
    );
};

const SystemImagePage = ({ host, auto, problem, refresh, sysupdate }: {
    host: HostImage, auto: AutoUpdate | null, problem: string | null, refresh: () => Promise<void>, sysupdate: boolean
}) => {
    const Dialogs = useDialogs();
    const [found, setFound] = useState<Found | null>(null);
    const [checking, setChecking] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const locked = checking || !!auto?.running;

    // what the registry was asked for no longer holds once the versions are others
    const versions = [host.booted, host.staged, host.rollback].map(v => v?.digest).join(" ");
    useEffect(() => setFound(null), [versions]);

    const onCheck = async () => {
        setChecking(true);
        setError(null);
        setFound(null);
        try {
            setFound(await checkForUpdate(host));
        } catch (ex) {
            setError(errorMessage(ex));
        }
        setChecking(false);
    };

    const row = (id: string, version: Version, state: React.ReactNode, next: boolean): ListingTableRowProps => ({
        columns: [
            {
                title: (
                    <Flex columnGap={{ default: 'columnGapSm' }}>
                        {state}
                        {next && <Label color="blue">{_("Next reboot")}</Label>}
                    </Flex>
                )
            },
            { title: version.version ?? "" },
            { title: version.built ? timeformat.dateTime(version.built) : "" },
            { title: <code title={version.digest ?? ""}>{shortDigest(version.digest)}</code> },
        ],
        props: { key: id, ...({ "data-row-id": id } as object) },
    });

    const rows: ListingTableRowProps[] = [];
    if (host.staged) {
        rows.push(row("staged", host.staged, <Label color="blue">{host.staged.downloadOnly ? _("Downloaded") : _("Staged")}</Label>,
                      !host.rollbackQueued && !host.staged.downloadOnly));
    }
    if (host.booted)
        rows.push(row("booted", host.booted, <Label color="green">{_("Booted")}</Label>, !host.rollbackQueued && (!host.staged || host.staged.downloadOnly)));
    if (host.rollback)
        rows.push(row("rollback", host.rollback, <Label color="grey">{_("Rollback")}</Label>, host.rollbackQueued));

    const image = host.staged ?? host.booted;
    const pending = !!host.staged || host.rollbackQueued;
    const autoState = auto?.next
        ? cockpit.format(_("Next update: $0"), timeformat.dateTime(auto.next))
        : auto?.enabled && !auto.active && _("The timer is turned on but not running, because its conditions are not met.");

    return (
        <Page id="system-image" className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <Stack hasGutter>
                    {problem &&
                        <Alert isInline variant="danger" id="system-image-problem"
                               title={_("The state of the system image could not be refreshed and may be out of date")}>
                            {problem}
                        </Alert>}
                    {error &&
                        <Alert isInline variant="danger" id="system-image-error" title={_("The check for updates failed")}
                               actionClose={<AlertActionCloseButton onClose={() => setError(null)} />}>
                            <span className="system-image-log">{error}</span>
                        </Alert>}
                    {host.usrOverlay?.writable &&
                        <Alert isInline variant="warning" id="system-image-overlay"
                               title={host.usrOverlay.persistent ? _("/usr is writable for a hotfix") : _("/usr is writable until the next reboot")}>
                            {host.usrOverlay.persistent
                                ? _("Changes in /usr are lost with the next update.")
                                : _("Changes in /usr are lost with the next reboot.")}
                        </Alert>}
                    {previousIsNewer(host) &&
                        <Alert isInline variant="warning" id="system-image-not-started" title={_("The rollback version is newer than the booted version")}>
                            {_("The newer version did not start, or the host was rolled back.")}
                        </Alert>}
                    <Card id="system-image-versions" className="ct-card">
                        <CardHeader actions={{
                            actions: (
                                <Flex>
                                    <Button variant="secondary" id="system-image-check" isDisabled={locked || !image?.image} isLoading={checking} onClick={onCheck}>
                                        {_("Check for updates")}
                                    </Button>
                                    {pending &&
                                        <Button variant="primary" id="system-image-restart" isDisabled={locked}
                                                onClick={() => Dialogs.show(<BootcRestartDialog host={host} onDone={refresh} />)}>
                                            {_("Reboot host")}
                                        </Button>}
                                </Flex>
                            )
                        }}>
                            <CardTitle component="h1">{_("System image")}</CardTitle>
                        </CardHeader>
                        <CardBody>
                            <Stack hasGutter>
                                <DescriptionList isHorizontal>
                                    <DescriptionListGroup>
                                        <DescriptionListTerm>{_("Image")}</DescriptionListTerm>
                                        <DescriptionListDescription id="system-image-name" className="system-image-name">
                                            {image?.image ?? _("No image is set for updates")}
                                        </DescriptionListDescription>
                                    </DescriptionListGroup>
                                </DescriptionList>
                                {auto?.running &&
                                    <Alert isInline variant="info" id="system-image-auto-running" title={_("An automatic update is running")} />}
                                {found && <FoundAlert found={found} host={host} />}
                                {pending && <PendingAlert host={host} />}
                                <ListingTable variant="compact" aria-label={_("Versions")}
                                              emptyCaption={_("The host was not started from an image")}
                                              columns={[_("State"), _("Version"), _("Built"), _("Digest")]}
                                              rows={rows} />
                                {host.rollback &&
                                    <div id="system-image-rollback">
                                        {host.rollbackQueued
                                            ? _("Run this command on the host to cancel the rollback:")
                                            : _("Run this command on the host to start the rollback version with the next reboot. It discards a staged version. Changes made in /etc since that version ran are not carried over. Run it again to cancel the rollback.")}
                                        <Command>{ROLLBACK_COMMAND}</Command>
                                    </div>}
                            </Stack>
                        </CardBody>
                    </Card>
                    {sysupdate && <SysupdateCard heading="h2" />}
                    {auto?.exists &&
                        <Card id="system-image-auto" className="ct-card">
                            <CardHeader>
                                <CardTitle component="h2">{_("Automatic updates")}</CardTitle>
                            </CardHeader>
                            <CardBody>
                                <Stack hasGutter>
                                    {!auto.enabled
                                        ? _("Automatic updates are off.")
                                        : auto.restarts === false
                                            ? _("Updates are downloaded automatically and used after the next reboot.")
                                            : auto.restarts
                                                ? _("Updates are installed automatically, and the host reboots without confirmation.")
                                                : _("A customised update service runs automatically. It may reboot the host.")}
                                    {autoState && <div id="system-image-auto-state">{autoState}</div>}
                                    <div id="system-image-auto-change">
                                        {auto.enabled
                                            ? _("Run this command on the host to turn off automatic updates:")
                                            : auto.restarts === false
                                                ? _("Run this command on the host to turn on automatic updates:")
                                                : _("Run this command on the host to turn on automatic updates. An update can then reboot the host without confirmation and stop all VMs and containers.")}
                                        <Command>{autoUpdateCommand(auto)}</Command>
                                    </div>
                                </Stack>
                            </CardBody>
                        </Card>}
                    <FileSystemsCard host={host} />
                    <EtcCard host={host} locked={!!auto?.running} />
                </Stack>
            </PageSection>
        </Page>
    );
};

const BootcImage = ({ sysupdate }: { sysupdate: boolean }) => {
    const { host, auto, problem, refresh } = useHostImage();

    if (!host) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {problem
                        ? <EmptyStatePanel title={_("The system image could not be read")} paragraph={problem} />
                        : <EmptyStatePanel title={_("Loading...")} loading paragraph={_("This takes longer while an update is running.")} />}
                </PageSection>
            </Page>
        );
    }
    return <SystemImagePage host={host} auto={auto} problem={problem} refresh={refresh} sysupdate={sysupdate} />;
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
                        ? <EmptyStatePanel title={_("Administrative access is needed to see the system image")} />
                        : !updaters
                            ? <EmptyStatePanel title={_("Loading...")} loading />
                            : updaters.sysupdate
                                ? <SysupdateCard heading="h1" />
                                : <EmptyStatePanel title={_("The host has no system image")}
                                                   paragraph={_("Neither bootc nor systemd-sysupdate is set up for the system.")} />}
                </PageSection>
            </Page>
        </WithDialogs>
    );
};
