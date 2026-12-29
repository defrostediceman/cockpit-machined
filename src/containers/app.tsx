/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The page of cockpit-podman, for systemd-nspawn */

import React, { useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertGroup } from "@patternfly/react-core/dist/esm/components/Alert";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { SearchInput } from "@patternfly/react-core/dist/esm/components/SearchInput";
import { Toolbar, ToolbarContent, ToolbarItem } from "@patternfly/react-core/dist/esm/components/Toolbar";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";
import { ExclamationCircleIcon } from '@patternfly/react-icons';

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { InlineNotification } from 'cockpit-components-inline-notification.jsx';
import { WithDialogs } from 'dialogs.jsx';
import { useEvent, useOn } from "hooks";
import { superuser } from "superuser.js";

import type { Machine } from '../types';
import { appState } from '../state';
import { containerState } from './state';
import { Containers } from './Containers';
import { Images } from './Images';

const _ = cockpit.gettext;

superuser.reload_page_on_change();

export const ContainersApp = () => {
    useOn(appState, "changed");
    useOn(containerState, "changed");
    useEvent(superuser, "changed");
    const [ownerFilter, setOwnerFilter] = useState("all");
    const [textFilter, setTextFilter] = useState("");
    const [containersFilter, setContainersFilter] = useState("all");

    appState.init();
    containerState.init();

    // Until the settings files have been looked for, nobody can tell which
    // tree of the system is an image and which one a container
    if (appState.loadingResources || !containerState.loaded) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    <EmptyStatePanel title={_("Loading...")} loading />
                </PageSection>
            </Page>
        );
    }

    if (appState.availableConnections().length == 0) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    <EmptyStatePanel
                        icon={ExclamationCircleIcon}
                        title={_("systemd-machined is not available")}
                        paragraph={_("Install the systemd-container package to use this page.")}
                        action={_("Troubleshoot")}
                        actionVariant="link"
                        onAction={() => cockpit.jump("/system/services#/systemd-machined.service")} />
                </PageSection>
            </Page>
        );
    }

    const owned = (m: Machine) => ownerFilter == "all" || m.connectionName == ownerFilter;
    const twoOwners = appState.availableConnections().length >= 2;
    // The files of the system are closed to everybody but root.  Without
    // them its trees are neither shown as images nor as containers.
    const unread = !!appState.connections.system?.available && !containerState.store.readable;

    return (
        <WithDialogs>
            <Page id="overview" key="overview" className="pf-m-no-sidebar">
                <AlertGroup isToast>
                    {appState.notifications.map((notification, index) => (
                        <InlineNotification key={index}
                                            type={notification.type || 'danger'}
                                            isLiveRegion
                                            isInline={false}
                                            onDismiss={() => appState.dismissNotification(index)}
                                            text={notification.text}
                                            detail={notification.detail} />
                    ))}
                </AlertGroup>
                <PageSection hasBodyWrapper={false} className="content-filter">
                    <Toolbar inset={{ sm: 'insetSm', default: 'insetNone' }}>
                        <ToolbarContent alignItems='baseline'>
                            {twoOwners &&
                                <>
                                    <ToolbarItem variant="label" htmlFor="containers-containers-owner">{_("Owner")}</ToolbarItem>
                                    <ToolbarItem>
                                        <FormSelect id="containers-containers-owner" aria-label={_("Owner")} value={ownerFilter}
                                                    onChange={(_event, value) => setOwnerFilter(value)}>
                                            <FormSelectOption value="system" label={_("System")} />
                                            <FormSelectOption value="session" label={appState.loggedUser?.name ?? _("User")} />
                                            <FormSelectOption value="all" label={_("All")} />
                                        </FormSelect>
                                    </ToolbarItem>
                                </>}
                            <ToolbarItem>
                                <SearchInput id="containers-filter"
                                             placeholder={_("Filter containers and images")}
                                             value={textFilter}
                                             onChange={(_event, value) => setTextFilter(value)}
                                             onClear={() => setTextFilter('')} />
                            </ToolbarItem>
                        </ToolbarContent>
                    </Toolbar>
                </PageSection>
                <PageSection hasBodyWrapper={false} className='ct-pagesection-mobile'>
                    <Stack hasGutter>
                        {unread &&
                            <Alert id="containers-limited-access" isInline variant={superuser.allowed ? "warning" : "info"}
                                   title={superuser.allowed
                                       ? _("Container settings could not be read, so system images and stopped containers are not shown")
                                       : _("Administrative access is needed to see system images and stopped containers")} />}
                        <Images images={containerState.images().filter(owned)} textFilter={textFilter} unread={unread} />
                        <Containers containers={containerState.containers().filter(owned)}
                                    filter={containersFilter}
                                    onFilterChange={setContainersFilter}
                                    textFilter={textFilter}
                                    unread={unread} />
                    </Stack>
                </PageSection>
            </Page>
        </WithDialogs>
    );
};
