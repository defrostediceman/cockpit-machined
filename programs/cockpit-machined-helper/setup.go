/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	service = "cockpit-machined-backup.service"
	timer   = "cockpit-machined-backup.timer"
)

var (
	days    = []string{"Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"}
	periods = []string{"last", "daily", "weekly", "monthly"}

	validTime     = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)
	validVariable = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)
	// the service has another working directory
	validAddress = regexp.MustCompile(`^(/|[a-z0-9]+:)`)
	control      = regexp.MustCompile(`[\x00-\x1f\x7f]`)
)

// When the last run was due
func lastSlot(s schedule, now time.Time) (float64, error) {
	at, err := time.Parse("15:04", s.Time)
	today := now.Local()
	for back := range 8 {
		day := time.Date(today.Year(), today.Month(), today.Day()-back, 0, 0, 0, 0, time.UTC)
		slot := onClock(day, at.Hour(), at.Minute())
		if err == nil && !slot.After(now) && slices.Contains(s.Days, day.Format("Mon")) {
			return float64(slot.Unix()), nil
		}
	}
	return 0, problem{"SETTINGS", "the schedule is not valid"}
}

// When a clock shows this time on a day.  When it does so twice, the first time counts, and when it was put forward over it,
// the clock from before that.
func onClock(day time.Time, hour, minute int) time.Time {
	at := func(zone *time.Location) time.Time {
		return time.Date(day.Year(), day.Month(), day.Day(), hour, minute, 0, 0, zone).Local()
	}
	shows := func(t time.Time) bool { return t.Hour() == hour && t.Minute() == minute }
	_, offset := at(time.Local).Add(-24 * time.Hour).Zone()
	before := at(time.FixedZone("", offset))
	if now := at(time.Local); shows(now) && !shows(before) {
		return now
	}
	return before
}

// The settings of a configuration, and what is not in it
type wish struct {
	config
	Password string   `json:"password"`
	Env      []string `json:"env"`
	// a new place for backups
	Create bool `json:"create"`
}

func (w wish) isValid() bool {
	if !validAddress.MatchString(w.Repository) || strings.HasPrefix(w.Repository, "local:") || w.Host == "" || w.Exclude == nil {
		return false
	}
	if slices.ContainsFunc(append([]string{w.Repository, w.Host, w.Password}, w.Env...), control.MatchString) {
		return false
	}
	if slices.ContainsFunc(w.Env, func(line string) bool { return !validVariable.MatchString(line) }) {
		return false
	}
	for _, period := range periods {
		if number, ok := w.Keep[period]; !ok || number < 0 || number > 9999 {
			return false
		}
	}
	if s := w.Schedule; s != nil {
		if !validTime.MatchString(s.Time) || len(s.Days) == 0 || slices.ContainsFunc(s.Days, func(day string) bool { return !slices.Contains(days, day) }) {
			return false
		}
	}
	// restic leaves out blanks at the ends of a password, and "off" deletes all in the directory of the settings
	return len(w.Keep) == len(periods) && w.Password == strings.TrimSpace(w.Password) &&
		!(strings.HasPrefix(w.Repository, "/") && isBelow(realPath(w.Repository), realPath(data)))
}

func readWish() (wish, error) {
	var given map[string]json.RawMessage
	var w wish
	text, err := io.ReadAll(os.Stdin)
	if err != nil {
		return w, err
	}
	if json.Unmarshal(text, &given) != nil || json.Unmarshal(text, &w) != nil || !w.isValid() {
		return w, problem{"SETTINGS", ""}
	}
	// nothing is turned off as it was forgotten
	for _, key := range []string{"schedule", "password", "env", "create"} {
		if given[key] == nil {
			return w, problem{"SETTINGS", key + " is missing"}
		}
	}
	return w, nil
}

// The settings come on standard input.  Without a password only they change, and not where the backups are.
func setUp(ctx context.Context, _ []string) (any, error) {
	// reading does not end on a signal by itself
	ended := context.AfterFunc(ctx, func() { os.Exit(1) })
	w, err := readWish()
	ended()
	if err != nil {
		return nil, err
	}
	if runs, err := isRunning(ctx); err != nil {
		return nil, err
	} else if runs {
		return nil, problem{"RUNNING", ""}
	}
	old, wasSet, err := readConfig()
	if err != nil {
		return nil, err
	}
	c := w.config
	if w.Password != "" {
		if c.ID, err = w.tryRepository(ctx); err != nil {
			return nil, err
		}
		// a disk that fails would take both.  Two file systems can still be on one disk.
		c.SameDisk = strings.HasPrefix(c.Repository, "/") && findMount(ctx, "SOURCE", c.Repository) == findMount(ctx, "SOURCE", images)
	} else if wasSet && old.Repository == c.Repository && len(w.Env) == 0 {
		c.ID, c.SameDisk = old.ID, old.SameDisk
	} else {
		return nil, problem{"PASSWORD", ""}
	}
	if err := writeJSON(configFile, c); err != nil {
		return nil, err
	}
	s, err := loadState()
	if err != nil {
		return nil, err
	}
	if !wasSet || old.ID != c.ID {
		s = state{Seen: s.Seen}
	}
	if c.Schedule != nil {
		// or the first run would start at once
		if s.Slot, err = lastSlot(*c.Schedule, time.Now()); err != nil {
			return nil, err
		}
	}
	if err := writeJSON(stateFile, s); err != nil {
		return nil, err
	}

	unit, err := unitText(c.Repository)
	if err != nil {
		return nil, err
	}
	if err := writeFile(units+"/"+service, unit, 0o644); err != nil {
		return nil, err
	}
	if c.Schedule == nil {
		return nil, dropTimer(ctx)
	}
	if err := writeFile(units+"/"+timer, timerText(*c.Schedule), 0o644); err != nil {
		return nil, err
	}
	for _, args := range [][]string{{"daemon-reload"}, {"enable", timer}, {"restart", timer}} {
		if err := call(ctx, "systemctl", args...); err != nil {
			return nil, err
		}
	}
	return nil, nil
}

// Keeps the password and the credentials when they open the repository, or make one
func (w wish) tryRepository(ctx context.Context) (id string, err error) {
	trial := data + "/new"
	if err := os.RemoveAll(trial); err != nil {
		return "", err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(trial)) }()
	env := ""
	for _, line := range w.Env {
		env += line + "\n"
	}
	if err := errors.Join(writeFile(trial+"/password", w.Password+"\n", 0o600), writeFile(trial+"/env", env, 0o600)); err != nil {
		return "", err
	}
	if w.Create {
		if _, err := resticWith(ctx, w.config, trial, "init"); err != nil {
			return "", err
		}
	}
	if id, err = repositoryID(ctx, w.config, trial); err != nil {
		return "", err
	}
	return id, errors.Join(os.Rename(trial+"/password", data+"/password"), os.Rename(trial+"/env", data+"/env"))
}

func unitText(repository string) (string, error) {
	program, err := os.Executable()
	if err != nil {
		return "", err
	}
	mounted := ""
	if strings.HasPrefix(repository, "/") {
		path := strings.NewReplacer("%", "%%", `\`, `\\`, `"`, `\"`).Replace(filepath.Clean(repository))
		mounted = `WantsMountsFor="` + path + "\"\n"
	}
	return fmt.Sprintf(`# Written by Cockpit
[Unit]
Description=Backup of virtual machines and containers
Wants=network-online.target
After=network-online.target
%s
[Service]
Type=oneshot
ExecStart=%s backup run
ExecStopPost=%[2]s backup cleanup
Environment=HOME=/root TMPDIR=/var/tmp GOMAXPROCS=2
TimeoutStartSec=1d
Nice=10
IOSchedulingClass=idle
`, mounted, program), nil
}

func timerText(s schedule) string {
	chosen := slices.DeleteFunc(slices.Clone(days), func(day string) bool { return !slices.Contains(s.Days, day) })
	return fmt.Sprintf(`# Written by Cockpit
[Unit]
Description=Backup of virtual machines and containers

[Timer]
OnCalendar=%s *-*-* %s:00
# a run that this host was off for, or that was cut short
OnBootSec=15min

[Install]
WantedBy=timers.target
`, strings.Join(chosen, ","), s.Time)
}

func dropTimer(ctx context.Context) error {
	if exists(units + "/" + timer) {
		if err := call(ctx, "systemctl", "disable", "--now", timer); err != nil {
			return err
		}
		if err := os.Remove(units + "/" + timer); err != nil {
			return err
		}
	}
	return call(ctx, "systemctl", "daemon-reload")
}

// Forgets the settings and the password.  The backups stay where they are.
func turnOff(ctx context.Context, _ []string) (any, error) {
	if exists(units + "/" + service) {
		if err := call(ctx, "systemctl", "stop", service); err != nil {
			return nil, err
		}
		if err := os.Remove(units + "/" + service); err != nil {
			return nil, err
		}
	}
	if err := dropTimer(ctx); err != nil {
		return nil, err
	}
	return nil, os.RemoveAll(data)
}

func start(ctx context.Context, tags []string) (any, error) {
	c, err := loadConfig()
	if err != nil {
		return nil, err
	}
	s, err := loadState()
	if err != nil {
		return nil, err
	}
	known, err := includedTags(c, s)
	if err != nil {
		return nil, err
	}
	if slices.ContainsFunc(tags, func(tag string) bool { return !slices.Contains(known, tag) }) {
		return nil, problem{"SETTINGS", ""}
	}
	if runs, err := isRunning(ctx); err != nil {
		return nil, err
	} else if runs {
		return nil, problem{"RUNNING", ""}
	}
	if err := writeJSON(requestFile, request{append([]string{}, tags...)}); err != nil {
		return nil, err
	}
	return nil, call(ctx, "systemctl", "start", "--no-block", service)
}
