/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The system and configuration extensions of the host */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionCloseButton, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { DropdownItem } from "@patternfly/react-core/dist/esm/components/Dropdown";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { KebabDropdown } from "cockpit-components-dropdown.jsx";
import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingPanel } from 'cockpit-components-listing-panel.jsx';
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { WithDialogs, useDialogs } from 'dialogs.jsx';
import { useEvent } from "hooks";
import { superuser } from "superuser.js";
import { distanceToNow } from 'timeformat';

import { errorMessage, logDebug } from '../helpers';
import {
    type Component, type Extension, type ExtensionStore,
    OWN_NAME, checkForUpdate, componentOf, filesOf, isPending, maskDurations, mismatch, readComponents, readExtensions,
    refreshExtensions, turnOn, updateComponent, versionOf,
} from '../machinedApi/extensions';
import { type EtcLayers, type Shipped, type ShippedFile, hiddenCount, readLayers, readShipped } from '../machinedApi/extensionfiles';
import { AddDialog, RemoveDialog, TurnOffDialog } from './dialogs';
import { Files } from './files';

const _ = cockpit.gettext;

const REFRESH_INTERVAL = 10000;

superuser.reload_page_on_change();

interface Known {
    store: ExtensionStore;
    components: Component[];
    /* How /etc is put together, and what is in use of each configuration extension */
    layers: EtcLayers | null;
    shipped: Shipped;
}

async function readEtc(extensions: Extension[]): Promise<{ layers: EtcLayers | null, shipped: Shipped }> {
    try {
        const layers = await readLayers();
        return { layers, shipped: layers && superuser.allowed ? await readShipped(layers, extensions) : new Map() };
    } catch (ex) {
        // the rest of the page does not need it
        logDebug("cannot tell which files of /etc are in use", ex);
        return { layers: null, shipped: new Map() };
    }
}

function useExtensions() {
    const [known, setKnown] = useState<Known | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const latest = useRef(0);

    const refresh = useCallback(async () => {
        const turn = ++latest.current;
        try {
            const store = await readExtensions();
            const [components, etc] = await Promise.all([readComponents(store.extensions), readEtc(store.extensions)]);
            // only the newest look counts, however long the others take
            if (turn == latest.current) {
                setKnown({ store, components, ...etc });
                setProblem(null);
            }
        } catch (ex) {
            if (turn == latest.current)
                setProblem(errorMessage(ex));
        }
    }, []);

    useEffect(() => {
        refresh();
        const timer = window.setInterval(() => { if (!cockpit.hidden) refresh(); }, REFRESH_INTERVAL);
        return () => window.clearInterval(timer);
    }, [refresh]);

    return { known, problem, refresh };
}

const State = ({ extension, store, files }: { extension: Extension, store: ExtensionStore, files: ShippedFile[] | null | undefined }) => {
    if (!extension.path)
        return <Label color="orange">{_("Removed, still merged")}</Label>;
    if (extension.masks.length > 0)
        return extension.merged ? <Label color="orange">{_("Off, still merged")}</Label> : <Label color="grey">{_("Off")}</Label>;
    if (extension.merged) {
        const hidden = hiddenCount(files);
        return (
            <Flex columnGap={{ default: 'columnGapXs' }}>
                <Label color="green">{_("Merged")}</Label>
                {hidden > 0 &&
                    <Label color="orange" className="extensions-hidden">
                        {cockpit.format(cockpit.ngettext("$0 file changed on this host", "$0 files changed on this host", hidden), hidden)}
                    </Label>}
            </Flex>
        );
    }
    if (mismatch(extension, store.host))
        return <Label color="red">{_("Not for this host")}</Label>;
    return <Label color="orange">{_("Not merged")}</Label>;
};

const Detail = ({ label, children }: { label: string, children: React.ReactNode }) => (
    <DescriptionListGroup>
        <DescriptionListTerm>{label}</DescriptionListTerm>
        <DescriptionListDescription className="extensions-path">{children}</DescriptionListDescription>
    </DescriptionListGroup>
);

const Details = ({ extension, store, component }: { extension: Extension, store: ExtensionStore, component?: Component }) => {
    const { release } = extension;
    const reason = mismatch(extension, store.host);
    const units = [release?.EXTENSION_RESTART_UNITS, release?.EXTENSION_RELOAD_OR_RESTART_UNITS].filter(Boolean).join(" ");
    const level = release?.[extension.class == "sysext" ? "SYSEXT_LEVEL" : "CONFEXT_LEVEL"];
    return (
        <DescriptionList isAutoFit>
            {reason && <Detail label={_("Not merged because")}>{reason}</Detail>}
            {extension.path && <Detail label={_("Path")}>{extension.path}</Detail>}
            {extension.target && extension.target != extension.path && <Detail label={_("Image")}>{extension.target}</Detail>}
            {extension.size !== null && <Detail label={_("Size")}>{cockpit.format_bytes(extension.size)}</Detail>}
            {extension.changed > 0 && <Detail label={_("Added")}>{distanceToNow(extension.changed * 1000)}</Detail>}
            {release?.ID &&
                <Detail label={_("Made for")}>
                    {release.ID == "_any" ? _("any system") : [release.ID, level ?? release.VERSION_ID, release.ARCHITECTURE].filter(Boolean).join(" ")}
                </Detail>}
            {units && <Detail label={_("Restarts")}>{units}</Detail>}
            {component && <Detail label={_("Updated by")}>{cockpit.format(_("systemd-sysupdate, component $0"), component.name)}</Detail>}
            {extension.masks.length > 0 && <Detail label={_("Turned off by")}>{extension.masks.join(", ")}</Detail>}
            {extension.path && !release &&
                <Detail label={_("Made for")}>
                    {superuser.allowed ? _("The image could not be read") : _("Administrative access is needed to look into the image")}
                </Detail>}
        </DescriptionList>
    );
};

/* What the last check for updates of a component said: a version, null for none, or why it failed */
type Updates = Record<string, { version: string | null } | { error: string }>;

const ExtensionsPage = ({ known, problem, refresh }: { known: Known, problem: string | null, refresh: () => Promise<void> }) => {
    const Dialogs = useDialogs();
    const { store, components, layers, shipped } = known;
    const [busy, setBusy] = useState<string | null>(null);
    const [failure, setFailure] = useState<{ title: string, detail: string } | null>(null);
    const [updates, setUpdates] = useState<Updates>({});
    const [reload, setReload] = useState(false);

    const pending = store.extensions.filter(e => isPending(e, store));
    const changeable = !!superuser.allowed && !busy;

    async function run(what: string, title: string, action: () => Promise<void>) {
        setBusy(what);
        setFailure(null);
        try {
            await action();
        } catch (ex) {
            setFailure({ title, detail: errorMessage(ex) });
        }
        await refresh();
        setBusy(null);
    }

    const onMerge = () => run("merge", _("The extensions could not be merged"), async () => {
        for (const extensionClass of ["sysext", "confext"] as const) {
            if (pending.some(e => e.class == extensionClass))
                await refreshExtensions(extensionClass);
        }
    });

    const onCheck = () => run("check", _("The check for updates failed"), async () => {
        const found = await Promise.all(components.map(async component => {
            try {
                return [component.name, { version: await checkForUpdate(component) }];
            } catch (ex) {
                return [component.name, { error: errorMessage(ex) }];
            }
        }));
        setUpdates(Object.fromEntries(found));
    });

    const onUpdate = (component: Component) => run("update-" + component.name, cockpit.format(_("The update of $0 failed"), component.name), async () => {
        const members = store.extensions.filter(e => componentOf(e, components) == component);
        await updateComponent(component, [...new Set(members.map(e => e.class))]);
        setUpdates(({ [component.name]: _done, ...others }) => others);
        if (members.some(e => e.class == "sysext" && e.name == OWN_NAME && e.masks.length == 0))
            setReload(true);
    });

    const rows: ListingTableRowProps[] = store.extensions.map(extension => {
        const key = `${extension.class}-${extension.name}`;
        const component = componentOf(extension, components);
        const update = component && updates[component.name];
        const off = extension.masks.length > 0;
        const removable = filesOf(extension).length > 0;
        const files = extension.class == "confext" && extension.merged ? shipped.get(extension.name) : undefined;

        let updateText: React.ReactNode = null;
        if (component && update && "version" in update && update.version) {
            updateText = (
                <Button variant="secondary" size="sm" id={`extensions-${key}-update`} isDisabled={!changeable}
                        isLoading={busy == "update-" + component.name} onClick={() => onUpdate(component)}>
                    {cockpit.format(_("Update to $0"), update.version)}
                </Button>
            );
        } else if (update && "version" in update) {
            updateText = _("Up to date");
        } else if (update) {
            updateText = <span title={update.error}>{_("Check failed")}</span>;
        } else if (component) {
            updateText = <span className="extensions-subtle">{_("Not checked")}</span>;
        }

        return {
            columns: [
                { title: extension.name, header: true, props: { modifier: "breakWord" } },
                { title: extension.class == "sysext" ? _("System") : _("Configuration") },
                { title: versionOf(extension) ?? component?.version ?? "" },
                { title: <State extension={extension} store={store} files={files} /> },
                { title: updateText },
                {
                    title: (
                        <Flex flexWrap={{ default: 'nowrap' }} justifyContent={{ default: 'justifyContentFlexEnd' }}
                              columnGap={{ default: 'columnGapXs' }}>
                            {off
                                ? <Button variant="secondary" size="sm" id={`extensions-${key}-on`} isDisabled={!changeable}
                                          isLoading={busy == "on-" + key}
                                          onClick={() => run("on-" + key, cockpit.format(_("$0 could not be turned on"), extension.name), () => turnOn(extension))}>
                                    {_("Turn on")}
                                </Button>
                                : (extension.merged || !mismatch(extension, store.host)) && maskDurations(extension).length > 0 &&
                                <Button variant="secondary" size="sm" id={`extensions-${key}-off`} isDisabled={!changeable}
                                        onClick={() => Dialogs.show(<TurnOffDialog extension={extension} onDone={refresh} />)}>
                                    {_("Turn off")}
                                </Button>}
                            {removable &&
                                <KebabDropdown position="right" toggleButtonId={`extensions-${key}-actions`} isDisabled={!changeable}
                                               dropdownItems={[
                                                   <DropdownItem key="remove" component="button" className="pf-m-danger"
                                                                 isDisabled={!!component}
                                                                 description={component && _("Its updates would bring it back. Turn it off instead.")}
                                                                 onClick={() => Dialogs.show(<RemoveDialog extension={extension} onDone={refresh} />)}>
                                                       {_("Remove")}
                                                   </DropdownItem>
                                               ]} />}
                        </Flex>
                    ),
                    props: { className: "pf-v6-c-table__action" },
                },
            ],
            expandedContent: <ListingPanel tabRenderers={[
                { name: _("Details"), renderer: Details, data: { extension, store, component } },
                ...extension.path ? [{ name: _("Files"), renderer: Files, data: { extension, layers, shipped: files, onDone: refresh } }] : [],
            ]} />,
            props: { key, ...({ "data-row-id": key, "data-row-name": extension.name } as object) },
        };
    });

    const actions = (
        <Flex>
            {components.length > 0 &&
                <Button variant="secondary" id="extensions-check" isDisabled={!changeable} isLoading={busy == "check"} onClick={onCheck}>
                    {_("Check for updates")}
                </Button>}
            <Button variant="primary" id="extensions-add" isDisabled={!changeable}
                    onClick={() => Dialogs.show(<AddDialog onDone={refresh} />)}>
                {_("Add extension")}
            </Button>
        </Flex>
    );

    return (
        <Page id="extensions" className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <Stack hasGutter>
                    {problem &&
                        <Alert isInline variant="danger" id="extensions-problem"
                               title={_("The extensions could not be read. What is shown here is from before.")}>
                            {problem}
                        </Alert>}
                    {superuser.allowed === false &&
                        <Alert isInline variant="info" id="extensions-limited"
                               title={_("Administrative access is needed to change extensions.")} />}
                    {failure &&
                        <Alert isInline variant="danger" id="extensions-failure" title={failure.title}
                               actionClose={<AlertActionCloseButton onClose={() => setFailure(null)} />}>
                            {failure.detail}
                        </Alert>}
                    {reload &&
                        <Alert isInline variant="success" id="extensions-reload" title={_("These pages were updated")}
                               actionLinks={<AlertActionLink onClick={() => window.location.reload()}>{_("Reload")}</AlertActionLink>}>
                            {_("What is shown here is still the version from before.")}
                        </Alert>}
                    {pending.length > 0 && !busy &&
                        <Alert isInline variant="warning" id="extensions-pending" title={_("Not all changes are merged yet")}
                               actionLinks={
                                   <AlertActionLink id="extensions-merge" isDisabled={!changeable} onClick={onMerge}>
                                       {_("Merge now")}
                                   </AlertActionLink>}>
                            {pending.map(e => e.name).join(", ")}
                        </Alert>}
                    <Card id="extensions-list" className="ct-card">
                        <CardHeader actions={{ actions }}>
                            <CardTitle component="h2">{_("Extensions")}</CardTitle>
                        </CardHeader>
                        <CardBody>
                            <ListingTable variant="compact"
                                          aria-label={_("Extensions")}
                                          emptyCaption={_("No extensions are installed")}
                                          columns={[
                                              _("Name"), _("Type"), _("Version"), _("State"), _("Updates"),
                                              { title: "", props: { screenReaderText: _("Actions") } },
                                          ]}
                                          rows={rows} />
                        </CardBody>
                    </Card>
                </Stack>
            </PageSection>
        </Page>
    );
};

export const ExtensionsApp = () => {
    useEvent(superuser, "changed");
    const { known, problem, refresh } = useExtensions();

    if (!known) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {problem
                        ? <EmptyStatePanel title={_("The extensions of this host could not be read")} paragraph={problem} />
                        : <EmptyStatePanel title={_("Loading...")} loading />}
                </PageSection>
            </Page>
        );
    }
    return (
        <WithDialogs>
            <ExtensionsPage known={known} problem={problem} refresh={refresh} />
        </WithDialogs>
    );
};
