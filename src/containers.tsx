/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */
import "cockpit-dark-theme";
import 'patternfly/patternfly-6-cockpit.scss';
import 'polyfills'; // once per application

import React from 'react';
import { createRoot } from 'react-dom/client';

import { ContainersApp } from './containers/app.jsx';

import "./containers/containers.scss";
import "./shared/layout.scss";

document.addEventListener("DOMContentLoaded", () => {
    createRoot(document.getElementById('app')!).render(<ContainersApp />);
});
