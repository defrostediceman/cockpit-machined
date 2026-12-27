/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

var backupCommands = map[string]command{
	"setup":    {0, 0, setUp},
	"off":      {0, 0, turnOff},
	"start":    {0, many, start},
	"run":      {0, 0, runAll},
	"cleanup":  {0, 0, cleanup},
	"status":   {0, 0, status},
	"look":     {0, 0, look},
	"list":     {0, 0, listBackups},
	"show":     {1, 1, show},
	"forget":   {0, many, forget},
	"restore":  {1, 3, restore},
	"grow":     {3, 3, growDisk},
	"snapshot": {2, 2, takeSnapshot},
	"unused":   {1, 1, isUnused},
}

// What is left of a run or a restore that was cut short
func cleanup(ctx context.Context, _ []string) (any, error) {
	paused, _ := filepath.Glob(running + "/held-*.json")
	var last error
	for _, file := range paused {
		// podman of one user must not hold up the rest
		if err := resume(ctx, file); isProblem(err) {
			last = err
		} else if err != nil {
			return nil, err
		}
	}
	if err := tidy(); err != nil {
		return nil, err
	}
	return nil, last
}

// Also after each guest
func tidy() error {
	sockets, _ := filepath.Glob(root + "/run/cockpit-vm-*/qmp")
	for _, socket := range sockets {
		// a VM that does not answer does not keep the others from their backups
		if q, err := openQMP(strings.TrimPrefix(filepath.Base(filepath.Dir(socket)), "cockpit-vm-")); err == nil {
			q.thaw()
			q.close()
		}
	}
	shown, _ := filepath.Glob(exports + "/*")
	for _, file := range shown {
		for syscall.Unmount(file, syscall.MNT_DETACH) == nil {
			// there can be more than one on it
		}
	}
	left := []string{stage, exports, copies, progressFile}
	lock, err := lockRestore()
	if err == nil {
		defer lock.Close()
		for _, pattern := range []string{images + "/.cockpit-restore-*", vmDisks + "/.cockpit-restore-*", running + "/restore-*.json"} {
			files, _ := filepath.Glob(pattern)
			left = append(left, files...)
		}
		err = removeDownload()
	} else if isProblem(err) {
		// a restore still needs its files
		err = nil
	}
	for _, path := range left {
		err = errors.Join(err, os.RemoveAll(path))
	}
	return err
}

type request struct {
	// all when there are none
	Guests []string `json:"guests"`
}

// What the service does: back up what is due, or was asked for
func runAll(ctx context.Context, _ []string) (any, error) {
	status := exitStatus(0)
	for {
		again, good, err := runOnce(ctx)
		if err != nil {
			return nil, err
		}
		if !good {
			status = 1
		}
		// the timer could do nothing while this ran
		if !again {
			return status, nil
		}
	}
}

func runOnce(ctx context.Context) (again, good bool, err error) {
	var last *problem
	if _, err := cleanup(ctx, nil); isProblem(err) {
		p := problemOf(err)
		last = &p
	} else if err != nil {
		return false, false, err
	}
	c, err := loadConfig()
	if err != nil {
		return false, false, err
	}
	s, err := loadState()
	if err != nil {
		return false, false, err
	}
	var asked request
	wasAsked, err := readJSON(requestFile, &asked)
	if err != nil {
		return false, false, err
	}
	if err := os.RemoveAll(requestFile); err != nil {
		return false, false, err
	}
	slot := 0.0
	if c.Schedule != nil {
		if slot, err = lastSlot(*c.Schedule, time.Now()); err != nil {
			return false, false, err
		}
	}
	if !wasAsked && (slot == 0 || slot == s.Slot) {
		return false, true, nil
	}

	if c.hasContainers() {
		found, failed, err := findContainers(ctx, s.Seen)
		if err != nil {
			return false, false, err
		}
		s.Seen = found
		if last == nil {
			last = failed
		}
	}
	tags, err := includedTags(c, s)
	if err != nil {
		return false, false, err
	}
	guests := map[string]result{}
	for _, tag := range tags {
		if r, known := s.Guests[tag]; known {
			guests[tag] = r
		}
	}
	s.Guests, s.Started, s.Ended, s.Problem = guests, time.Now().Unix(), 0, last
	if err := s.save(c); err != nil {
		return false, false, err
	}
	if wasAsked {
		if len(asked.Guests) > 0 {
			tags = slices.DeleteFunc(tags, func(tag string) bool { return !slices.Contains(asked.Guests, tag) })
		}
	} else {
		tags = slices.DeleteFunc(tags, func(tag string) bool {
			good := s.Guests[tag].good()
			return int64(slot) <= good && good <= time.Now().Unix()
		})
	}
	done, err := s.backUp(ctx, c, tags)
	if err == nil {
		if !wasAsked {
			s.Slot = slot
		}
		err = s.cleanRepository(ctx, c, done)
	}
	if ctx.Err() != nil {
		return false, false, ctx.Err()
	}
	if err != nil {
		p := problemOf(err)
		s.Problem = &p
	}
	s.Ended = time.Now().Unix()
	if err := s.save(c); err != nil {
		return false, false, err
	}
	good = s.Problem == nil
	for _, r := range s.Guests {
		good = good && r.Code == nil
	}
	if good && len(asked.Guests) == 0 {
		call(ctx, "systemctl", "start", "--no-block", "cockpit-machined-notify@good.service")
	}
	return wasAsked || s.Slot == slot, good, nil
}

// Unless other backups were set up meanwhile
func (s *state) save(c config) error {
	now, _, err := readConfig()
	if err != nil || now.ID != c.ID {
		return err
	}
	return writeJSON(stateFile, s)
}

// Backs up these guests, and says which of them have a new backup
func (s *state) backUp(ctx context.Context, c config, queue []string) (done []string, err error) {
	if err := writeFile(progressFile, "{}", 0o600); err != nil {
		return nil, err
	}
	if err := openRepository(ctx, c); err != nil {
		return nil, err
	}
	total, again := len(queue), map[string]bool{}
	for len(queue) > 0 {
		tag := queue[0]
		queue = queue[1:]
		name, isVM := strings.CutPrefix(tag, "vm-")
		if isVM {
			names, err := vmNames()
			if err != nil {
				return done, err
			}
			if !slices.Contains(names, name) { // deleted meanwhile
				delete(s.Guests, tag)
				continue
			}
		}
		began := time.Now().Unix()
		progress := func(percent float64) error {
			return writeJSON(progressFile, map[string]any{"guest": tag, "index": total - len(queue), "count": total, "percent": percent})
		}
		var saved Saved
		if isVM {
			saved, err = backUpVM(ctx, c, name, progress)
		} else {
			saved, err = backUpContainer(ctx, c, tag, s.Seen[tag], progress)
		}
		if ctx.Err() != nil {
			return done, errors.Join(ctx.Err(), tidy())
		}

		r := s.Guests[tag]
		r.Tried, r.Code, r.Detail = began, nil, ""
		var p problem
		if err == nil {
			saved.Good, saved.Seconds = began, time.Now().Unix()-began
			r.Saved = &saved
			done = append(done, tag)
		} else {
			// the others still get their backups
			p = problemOf(err)
			fmt.Fprintf(os.Stderr, "%s: %s %s\n", name, p.Code, p.Detail)
			r.Code, r.Detail = &p.Code, p.Detail
		}
		if err := tidy(); err != nil {
			return done, err
		}
		if (p.Code == "CHANGED" || p.Code == "BUSY") && !again[tag] {
			again[tag] = true
			queue = append(queue, tag)
			// until its unit has started or stopped
			sleep(ctx, 3*time.Second)
			continue
		}
		s.Guests[tag] = r
		if err := s.save(c); err != nil {
			return done, err
		}
	}
	return done, nil
}

// What is not to be kept
func (s *state) cleanRepository(ctx context.Context, c config, done []string) error {
	if err := discard(ctx, c); err != nil {
		return err
	}
	for _, tag := range done {
		if err := retention(ctx, c, tag, s.Guests[tag].Snapshot); err != nil {
			p := problemOf(err)
			if p.Code != "CLOCK" {
				return err
			}
			s.Problem = &p
		}
	}
	return s.maintain(ctx, c)
}

func discard(ctx context.Context, c config) error {
	var bad []string
	if _, err := readJSON(discardFile, &bad); err != nil || len(bad) == 0 {
		return err
	}
	if _, err := restic(ctx, c, append([]string{"forget"}, bad...)...); err != nil {
		if isProblem(err) && !c.keepsSome() {
			// they stay out of the list when the server does not allow deleting
			return nil
		}
		return err
	}
	return os.RemoveAll(discardFile)
}

func retention(ctx context.Context, c config, tag, made string) error {
	if !c.keepsSome() {
		return nil
	}
	which := []string{"--host", c.Host, "--tag", tag}
	// after a clock that was wrong, the backup that was just made can be the oldest, and would be deleted
	last, err := listSnapshots(ctx, c, append(slices.Clone(which), "--latest", "1")...)
	if err != nil {
		return err
	}
	if len(last) != 1 || last[0].ID != made {
		return problem{"CLOCK", tag}
	}
	args := append(append([]string{"forget"}, which...), "--group-by", "")
	for _, period := range periods {
		if number := c.Keep[period]; number > 0 {
			args = append(args, fmt.Sprintf("--keep-%s=%d", period, number))
		}
	}
	_, err = restic(ctx, c, args...)
	return err
}

// Once a week: free what no backup needs any more, and read a part of the rest
func (s *state) maintain(ctx context.Context, c config) error {
	now := time.Now().Unix()
	if age := now - s.Checked; 0 <= age && age < 7*24*3600 {
		return nil
	}
	if c.keepsSome() {
		if _, err := restic(ctx, c, "prune"); err != nil {
			return err
		}
	}
	part := s.Part%13 + 1
	if _, err := restic(ctx, c, "check", fmt.Sprintf("--read-data-subset=%d/13", part)); err != nil {
		return err
	}
	// one that fails is read again the next time
	s.Checked, s.Part = now, part
	return nil
}
