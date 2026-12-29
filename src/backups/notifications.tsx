/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Who is told when a backup or a system update fails while nobody looks at a page? */

import React, { useCallback, useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { useDialogs } from 'dialogs.jsx';

import { errorMessage } from '../helpers';
import {
    type Notifications, readNotifications, saveNotifications, testNotifications, turnOffNotifications,
} from '../machinedApi/backups';
import { ActionDialog } from '../components/machine/vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

const NotificationsDialog = ({ isSetUp, onDone }: { isSetUp: boolean, onDone: () => void }) => {
    const [address, setAddress] = useState("");
    const [token, setToken] = useState("");
    const [good, setGood] = useState("");
    return (
        <ActionDialog id="notifications-settings" title={isSetUp ? _("Edit notifications") : _("Set up notifications")}
                      failure={isSetUp ? _("The settings could not be saved") : _("Notifications could not be set up")} actionLabel={_("Save")}
                      problem={!address.trim()} onDone={onDone}
                      action={async () => { await saveNotifications({ address: address.trim(), token: token.trim(), good: good.trim() }) }}>
            {isSetUp && <p>{_("The saved addresses and token are not shown. Saving replaces all of them. Empty fields are cleared.")}</p>}
            <FormGroup label={_("Address")} fieldId="notifications-address">
                <TextInput id="notifications-address" type="url" autoComplete="off" value={address} onChange={(_ev, value) => setAddress(value)} />
                <FormHelper helperText={_("An ntfy topic such as https://ntfy.example.com/topic, or another webhook that accepts plain text.")} />
            </FormGroup>
            <FormGroup label={_("Access token")} fieldId="notifications-token">
                <TextInput id="notifications-token" type="password" autoComplete="new-password" value={token} onChange={(_ev, value) => setToken(value)} />
                <FormHelper helperText={_("Optional. Only for addresses that need one.")} />
            </FormGroup>
            <FormGroup label={_("Address for successful backups")} fieldId="notifications-good">
                <TextInput id="notifications-good" type="url" autoComplete="off" value={good} onChange={(_ev, value) => setGood(value)} />
                <FormHelper helperText={_("Optional. Called when all VMs and containers were backed up without a failure. A service such as healthchecks can then report missing calls.")} />
            </FormGroup>
        </ActionDialog>
    );
};

const TurnOffNotificationsDialog = ({ onDone }: { onDone: () => void }) =>
    <ActionDialog id="notifications-off" title={_("Turn off notifications?")} failure={_("Notifications could not be turned off")}
                  actionLabel={_("Turn off")} danger onDone={onDone} action={async () => { await turnOffNotifications() }}>
        <p>{_("The addresses and the token are deleted from the host. Failures are then shown only in Cockpit.")}</p>
    </ActionDialog>;

export const NotificationsCard = () => {
    const Dialogs = useDialogs();
    const [settings, setSettings] = useState<Notifications | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [test, setTest] = useState<{ isRunning?: boolean, failure?: string } | null>(null);

    const refresh = useCallback(() => {
        setTest(null);
        readNotifications().then(found => { setSettings(found); setProblem(null) }, ex => setProblem(errorMessage(ex)));
    }, []);
    useEffect(refresh, [refresh]);

    const sendTest = () => {
        setTest({ isRunning: true });
        testNotifications().then(() => setTest({}), ex => setTest({ failure: errorMessage(ex) }));
    };

    return (
        <Card id="notifications" className="ct-card">
            <CardHeader actions={{
                actions: <>
                    {settings &&
                        <Button id="notifications-test" variant="secondary" isLoading={!!test?.isRunning} isDisabled={!!test?.isRunning}
                                onClick={sendTest}>{_("Send test message")}</Button>}
                    <Button id="notifications-change" variant="secondary" isDisabled={!!test?.isRunning}
                            onClick={() => Dialogs.show(<NotificationsDialog isSetUp={!!settings} onDone={refresh} />)}>{settings ? _("Edit") : _("Set up")}</Button>
                    {settings &&
                        <Button id="notifications-turn-off" variant="secondary" isDisabled={!!test?.isRunning}
                                onClick={() => Dialogs.show(<TurnOffNotificationsDialog onDone={refresh} />)}>{_("Turn off")}</Button>}
                </>
            }}>
                <CardTitle component="h2">{_("Notifications")}</CardTitle>
            </CardHeader>
            <CardBody>
                {problem && <Alert isInline variant="danger" title={_("The notification settings could not be read")}>{problem}</Alert>}
                {test && !test.isRunning &&
                    <Alert id="notifications-result" isInline variant={test.failure ? "danger" : "success"}
                           title={test.failure ? _("The test message could not be sent") : _("The test message was sent")}>{test.failure}</Alert>}
                {settings
                    ? <DescriptionList isHorizontal>
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Failures")}</DescriptionListTerm>
                            <DescriptionListDescription>
                                {settings.token ? cockpit.format(_("Reported to $0, with an access token"), settings.server) : cockpit.format(_("Reported to $0"), settings.server)}
                            </DescriptionListDescription>
                        </DescriptionListGroup>
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Successful backups")}</DescriptionListTerm>
                            <DescriptionListDescription>{settings.good ? cockpit.format(_("Reported to $0"), settings.good) : _("Not reported")}</DescriptionListDescription>
                        </DescriptionListGroup>
                    </DescriptionList>
                    : !problem && <p>{_("Off. Failed backups and failed system updates are shown only in Cockpit.")}</p>}
            </CardBody>
        </Card>
    );
};
