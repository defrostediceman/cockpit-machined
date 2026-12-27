/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"context"
	"maps"
	"slices"
	"strings"
)

type schedule struct {
	Time string   `json:"time"`
	Days []string `json:"days"`
}

type config struct {
	Repository string `json:"repository"`
	// what the backups of this host are filed under
	Host     string         `json:"host"`
	Exclude  []string       `json:"exclude"`
	Schedule *schedule      `json:"schedule"`
	Keep     map[string]int `json:"keep"`
	// without it an earlier version has set this up, and nobody was asked if containers may be paused
	Containers *bool  `json:"containers,omitempty"`
	ID         string `json:"id"`
	SameDisk   bool   `json:"sameDisk"`
}

func (c config) hasContainers() bool {
	return c.Containers != nil && *c.Containers
}

func (c config) keepsSome() bool {
	for _, number := range c.Keep {
		if number > 0 {
			return true
		}
	}
	return false
}

// The last backup of a guest, and what is known of the last good one
type result struct {
	Tried  int64   `json:"tried"`
	Code   *string `json:"code"`
	Detail string  `json:"detail"`
	*Saved
}

type Saved struct {
	Snapshot string   `json:"snapshot"`
	How      string   `json:"how"`
	Added    int64    `json:"added"`
	LeftOut  []string `json:"leftOut"`
	Good     int64    `json:"good"`
	Seconds  int64    `json:"seconds"`
}

func (r result) good() int64 {
	if r.Saved == nil {
		return 0
	}
	return r.Saved.Good
}

type state struct {
	Guests map[string]result `json:"guests,omitzero"`
	// the containers that were found the last time
	Seen map[string]container `json:"seen,omitzero"`
	// when the last run on schedule was due.  Earlier versions write it with a fraction.
	Slot    float64  `json:"slot,omitempty"`
	Started int64    `json:"started,omitempty"`
	Ended   int64    `json:"ended,omitempty"`
	Problem *problem `json:"problem,omitempty"`
	// when the backups were checked, and which part of them
	Checked int64 `json:"checked,omitempty"`
	Part    int   `json:"part,omitempty"`
}

func readConfig() (config, bool, error) {
	var c config
	found, err := readJSON(configFile, &c)
	return c, found, err
}

func loadConfig() (config, error) {
	c, found, err := readConfig()
	if err == nil && !found {
		err = problem{"NOT_SET_UP", ""}
	}
	return c, err
}

func loadState() (state, error) {
	var s state
	_, err := readJSON(stateFile, &s)
	return s, err
}

func tagOf(name string) string {
	return "vm-" + name
}

func guestTags(c config, s state) ([]string, error) {
	names, err := vmNames()
	tags := []string{}
	for _, name := range names {
		tags = append(tags, tagOf(name))
	}
	if c.hasContainers() {
		tags = append(tags, slices.Sorted(maps.Keys(s.Seen))...)
	}
	return tags, err
}

func includedTags(c config, s state) ([]string, error) {
	tags, err := guestTags(c, s)
	return slices.DeleteFunc(tags, func(tag string) bool { return slices.Contains(c.Exclude, tag) }), err
}

func activeState(ctx context.Context, unit string) (string, error) {
	text, err := output(ctx, "systemctl", "show", "-P", "ActiveState", unit)
	return strings.TrimSpace(text), err
}

func isRunning(ctx context.Context) (bool, error) {
	active, err := activeState(ctx, service)
	return active == "activating", err
}
