/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2016 Red Hat, Inc.
 */

import React from 'react';

import type { ConnectionName } from './types';
import { appState } from './state';

import { AlertGroup, type AlertProps } from "@patternfly/react-core/dist/esm/components/Alert";
import { Page, PageSection, } from "@patternfly/react-core/dist/esm/components/Page";
import { ExclamationCircleIcon } from '@patternfly/react-icons';
import { superuser } from "superuser.js";
import { isVm } from './helpers';
import cockpit from 'cockpit';

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { MachinesList } from "./components/machines/machinesList.jsx";
import { MachineDetailsPage } from './components/machine/machineDetailsPage.jsx';
import { machineResourceId } from './components/machine/machineActions.jsx';
import { InlineNotification } from 'cockpit-components-inline-notification.jsx';
import { useEvent, useOn, usePageLocation } from "hooks";

const _ = cockpit.gettext;

superuser.reload_page_on_change();

export interface Notification {
    text: string;
    detail: string;
    type?: AlertProps["variant"];
    resourceId?: string;
}

function getInlineNotifications(resourceId?: string) {
    const notes = appState.notifications.map((notification, index) => {
        if (!resourceId || notification.resourceId == resourceId) {
            return (
                <InlineNotification
                    key={index}
                    type={notification.type || 'danger'}
                    isLiveRegion
                    isInline={false}
                    onDismiss={() => appState.dismissNotification(index)}
                    text={notification.text}
                    detail={notification.detail}
                />
            );
        } else
            return null;
    }).filter(Boolean);
    if (notes.length > 0) {
        return (
            <AlertGroup isToast>
                {notes}
            </AlertGroup>
        );
    } else
        return null;
}

export const App = () => {
    useOn(appState, "changed");
    useEvent(superuser, "changed");
    const { path } = usePageLocation();

    appState.init();

    if (appState.loadingResources)
        return <AppLoading />;

    if (appState.availableConnections().length == 0)
        return <AppServiceNotAvailable />;

    if (path.length > 0 && path[0] == 'machine') {
        const { name, connection } = cockpit.location.options;
        if (typeof name == "string" && (connection == "system" || connection == "session"))
            return <AppMachine name={name} connection={connection} />;
    }

    return (
        <>
            {getInlineNotifications()}
            {/* containers have a page of their own */}
            <MachinesList machines={appState.listedMachines().filter(isVm)} />
        </>
    );
};

const AppLoading = () => {
    return (
        <Page className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <EmptyStatePanel title={ _("Loading resources") } loading />
            </PageSection>
        </Page>
    );
};

const AppServiceNotAvailable = () => {
    return (
        <Page className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <EmptyStatePanel
                    icon={ ExclamationCircleIcon }
                    title={ _("systemd-machined is not available") }
                    paragraph={<>
                        {_("Install the systemd-container package to manage containers and virtual machines here.")}
                        {appState.connections.system?.problem &&
                            <><br /><small>{appState.connections.system.problem}</small></>}
                    </>}
                    action={_("Troubleshoot")}
                    actionVariant="link"
                    onAction={() => cockpit.jump("/system/services#/systemd-machined.service")}
                />
            </PageSection>
        </Page>
    );
};

const AppMachine = ({
    name,
    connection,
} : {
    name: string,
    connection: ConnectionName,
}) => {
    const machine = appState.machines.find(m => m.name == name && m.connectionName == connection);
    if (!machine) {
        return (
            <>
                {getInlineNotifications()}
                <EmptyStatePanel title={ cockpit.format(connection == "system"
                    ? _("The system has no VM $0")
                    : _("Your user session has no VM $0"), name) }
                    action={_("Go to VMs list")}
                    actionVariant="link"
                    onAction={() => cockpit.location.go([])}
                    icon={ExclamationCircleIcon} />
            </>
        );
    }

    // Containers and the images that they are made from have a page of
    // their own, which also keeps settings and a unit for them.  Here they
    // are neither shown nor changed.
    if (!isVm(machine)) {
        return (
            <>
                {getInlineNotifications()}
                <EmptyStatePanel title={ cockpit.format(_("$0 is not a virtual machine"), name) }
                    paragraph={_("Containers and their images are managed on the Containers page.")}
                    action={_("Go to VMs list")}
                    actionVariant="link"
                    onAction={() => cockpit.location.go([])}
                    icon={ExclamationCircleIcon} />
            </>
        );
    }

    return (
        <>
            {getInlineNotifications(machineResourceId(machine))}
            <MachineDetailsPage machine={machine} key={machineResourceId(machine)} />
        </>
    );
};
