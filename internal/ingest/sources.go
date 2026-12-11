package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"timeshadedb/internal/core"
)

// Sources is the ingest state kept per forwarder source (envelope "src";
// docs/API.md 5 "Horizon", FORMAT.md 5.8):
//
//   - per map the source fed, W: the newest message time applied from it, or the newest
//     receive time of a caught_up envelope (the forwarder has nothing older pending).
//     While the source is held, the commit loop closes no window of that map past W minus
//     its grace (Holds), so data the source still sends in time order is never late: a
//     backlog after a downtime lands where it belongs. A live source's W is a few seconds
//     behind the clock, so it holds nothing back beyond that.
//   - seen: per map, when the server last had data or a caught_up envelope for it from
//     the source (wall clock). A source holds a map until it was quiet for Hold of the
//     server's running time: the time the server was down (from the last save of the
//     table to start) does not count, so after a restart a source that was holding its
//     map when the server stopped holds it for the rest of its Hold, and its backlog from
//     the downtime is not late. A source that stopped for good (or stopped feeding one
//     of its maps) releases its maps after Hold, restarts included, or at once when its
//     forwarder said it ended (an ended envelope: the game exited), until it sends again.
//   - maps with data that no source on record feeds (HoldUnknown: a database from before
//     sources.json, or one whose sources.json was lost) are held at their newest data
//     from the start for Hold, until a source sends data or caught_up for them, so a
//     forwarder that reconnects some time after the restart still finds its backlog
//     ahead of the horizon.
//   - the last applied envelope's (seq, recv_ms): envelopes of a retried body up to it
//     are skipped as duplicates, so a retry neither runs the journey rules again nor
//     re-anchors the clock (Duplicate).
//
// The table is saved to <db>/sources.json by Save (the commit loop calls it every step).
// It is safe for concurrent use.
type Sources struct {
	path string
	hold time.Duration
	wall func() time.Time

	mu    sync.Mutex
	m     map[string]*source
	dirty bool
	// unknown are the maps HoldUnknown holds, at their newest data, since start.
	unknown map[string]core.TimeMs
	start   int64
	// saved is when Save last wrote the file (wall ms).
	saved int64
}

type source struct {
	Src    string                 `json:"src"`
	Seq    *int64                 `json:"seq,omitempty"`
	Recv   core.TimeMs            `json:"recv_ms,omitempty"`
	SeenMs int64                  `json:"seen_ms"`
	Maps   map[string]core.TimeMs `json:"maps"`
	// MapSeen is, per map, when the source last had data or caught_up for it (wall ms;
	// SeenMs for a map without an entry), moved later by each downtime of the server since
	// (OpenSources), so the hold counts only the server's running time across any number
	// of restarts. SeenMs is not moved: the forget check uses the real time.
	MapSeen map[string]int64 `json:"map_seen_ms,omitempty"`
	Ended   bool             `json:"ended,omitempty"`
	// heard counts the envelopes heard from the source (Heard, Seen), so an end applied
	// after newer data was parsed does not end the source again (End).
	heard uint64
}

// mapSeen returns when the source last had data or caught_up for mapKey, in the
// server's running time (MapSeen).
func (e *source) mapSeen(mapKey string) int64 {
	if t, ok := e.MapSeen[mapKey]; ok {
		return t
	}
	return e.SeenMs
}

type sourcesFile struct {
	Version int `json:"version"`
	// SavedMs is the wall clock of the write: the server ran until about then.
	SavedMs int64     `json:"saved_ms,omitempty"`
	Sources []*source `json:"sources"`
}

// sourcesResave is how often Save rewrites an unchanged table, so its saved_ms tells a
// restarted server about when the last one stopped.
const sourcesResave = time.Minute

// sourceForget is how long a source that is not heard from stays in the table.
const sourceForget = 7 * 24 * time.Hour

// OpenSources loads <dir>/sources.json (when dir is not empty) and returns the table.
// hold is how long a source holds its maps after it was last heard from (0: sources
// hold nothing, the horizon follows the clock alone). wall is the wall clock (nil:
// time.Now). An unreadable file is logged by the caller through the error and ignored.
func OpenSources(dir string, hold time.Duration, wall func() time.Time) (*Sources, error) {
	if wall == nil {
		wall = time.Now
	}
	s := &Sources{hold: hold, wall: wall, m: map[string]*source{}, start: wall().UnixMilli()}
	if dir == "" {
		return s, nil
	}
	s.path = filepath.Join(dir, "sources.json")
	b, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return s, err
	}
	var f sourcesFile
	if err := json.Unmarshal(b, &f); err != nil || f.Version != 1 {
		return s, fmt.Errorf("ingest: %s is not readable, starting without sources: %v", s.path, err)
	}
	now := wall()
	last := f.SavedMs
	for _, src := range f.Sources {
		if src == nil || src.Src == "" || now.Sub(time.UnixMilli(src.SeenMs)) > sourceForget {
			continue
		}
		if src.Maps == nil {
			src.Maps = map[string]core.TimeMs{}
		}
		// SeenMs stays as saved, so the forget check counts from when the source was
		// really last heard from. MapSeen is moved by the downtime below, so a source that
		// was already released before the restart does not hold its maps again.
		last = max(last, src.SeenMs)
		for _, t := range src.MapSeen {
			last = max(last, t)
		}
		s.m[src.Src] = src
	}
	if last > 0 && last < s.start {
		// The server was down from the table's last save (or the newest time a source was
		// heard from, for a file without one) to start: that time does not count against
		// a hold. Moving MapSeen and saving it keeps the downtimes of earlier restarts too.
		down := s.start - last
		for _, src := range s.m {
			moved := make(map[string]int64, len(src.Maps)+len(src.MapSeen))
			for mk := range src.Maps {
				moved[mk] = src.mapSeen(mk) + down
			}
			for mk, t := range src.MapSeen {
				moved[mk] = t + down
			}
			src.MapSeen = moved
		}
		s.dirty = true
	}
	return s, nil
}

// Hold returns how long a source holds its maps after it was last heard from.
func (s *Sources) Hold() time.Duration { return s.hold }

// held reports whether e still holds mapKey at now: it was quiet for the map for no
// more than Hold of the server's running time. Callers hold s.mu.
func (s *Sources) held(e *source, mapKey string, now int64) bool {
	return now-e.mapSeen(mapKey) <= s.hold.Milliseconds()
}

// HoldUnknown holds each map of newest (map key: the newest data time in the database)
// that no source on record feeds at that time, from start (OpenSources) until Hold after
// it, or until a source sends data or caught_up for the map or a source of it ends. The
// server calls it once after opening the stores: without it a forwarder that reconnects
// with its backlog a few commit steps after a restart would find the horizon moved past
// its data, because the server does not know the source yet.
func (s *Sources) HoldUnknown(newest map[string]core.TimeMs) {
	s.mu.Lock()
	defer s.mu.Unlock()
	known := map[string]bool{}
	for _, e := range s.m {
		for mk := range e.Maps {
			known[mk] = true
		}
	}
	for mk, t := range newest {
		if known[mk] {
			continue
		}
		if s.unknown == nil {
			s.unknown = map[string]core.TimeMs{}
		}
		s.unknown[mk] = t
	}
}

// unknownHolds returns the holds of HoldUnknown still in force. Callers hold s.mu.
func (s *Sources) unknownHolds(now int64) map[string]core.TimeMs {
	if len(s.unknown) > 0 && now-s.start > s.hold.Milliseconds() {
		s.unknown = nil
	}
	return s.unknown
}
func (s *Sources) get(src string) *source {
	e := s.m[src]
	if e == nil {
		e = &source{Src: src, Maps: map[string]core.TimeMs{}}
		s.m[src] = e
	}
	return e
}

// Heard records an envelope of src: the source is heard from now.
func (s *Sources) Heard(src string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.get(src)
	e.SeenMs = s.wall().UnixMilli()
	e.Ended = false
	e.heard++
	s.dirty = true
}

// Seen records data of src for mapKey (a chunk update or mover sample, or a caught_up
// envelope): the source is heard from now. A map the source has not fed before starts
// held at t, so the commit loop cannot close its windows past the source's first data
// before that data is applied. Other messages (overlays, map info, traces) have no
// horizon and hold nothing.
func (s *Sources) Seen(src, mapKey string, t core.TimeMs) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.get(src)
	e.SeenMs = s.wall().UnixMilli()
	e.Ended = false
	e.heard++
	if _, ok := e.Maps[mapKey]; !ok {
		e.Maps[mapKey] = t
	}
	if e.MapSeen == nil {
		e.MapSeen = map[string]int64{}
	}
	e.MapSeen[mapKey] = e.SeenMs
	// The source holds the map from here on (at t, before its data is applied).
	delete(s.unknown, mapKey)
	s.dirty = true
}

// Duplicate reports whether an envelope of src with seq and recv was applied already: a
// seq at or below the last applied one, received no later than it. (A forwarder that
// restarts numbers on from a higher seq; an envelope received later than the last applied
// one cannot be a retry, whatever its seq.)
func (s *Sources) Duplicate(src string, seq int64, recv core.TimeMs) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.m[src]
	return e != nil && e.Seq != nil && seq <= *e.Seq && recv <= e.Recv
}

// srcMap keys per-map source state in a batch.
type srcMap struct{ src, mapKey string }

// seqMark is the last envelope of a source applied in a batch.
type seqMark struct {
	seq  int64
	recv core.TimeMs
}

// Applied records a batch the stores took: per (source, map) the newest message time
// (or caught_up receive time) it held, and per source its last envelope.
func (s *Sources) Applied(w map[srcMap]core.TimeMs, marks map[string]seqMark) {
	if len(w) == 0 && len(marks) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, t := range w {
		e := s.get(k.src)
		if cur, ok := e.Maps[k.mapKey]; !ok || t > cur {
			e.Maps[k.mapKey] = t
		}
	}
	for src, mk := range marks {
		e := s.get(src)
		if e.Seq == nil || mk.seq > *e.Seq || mk.recv > e.Recv {
			v := mk.seq
			e.Seq, e.Recv = &v, mk.recv
		}
	}
	s.dirty = true
}

// HeardCount returns how many envelopes were heard from src (Heard, Seen): the generation
// an ended envelope passes to End.
func (s *Sources) HeardCount(src string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.m[src]; e != nil {
		return e.heard
	}
	return 0
}

// End records that src stopped (an ended envelope, applied): it holds nothing until it
// sends again. heard is HeardCount when the ended envelope was read: when the source was
// heard from since (it restarted, and ingest read its newer envelopes before the end was
// applied), the end is past and ignored.
func (s *Sources) End(src string, heard uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.m[src]; e != nil && e.heard == heard {
		e.Ended = true
		for mk := range e.Maps {
			delete(s.unknown, mk)
		}
		s.dirty = true
	}
}

// Holds returns, per map key, the lowest W of the sources holding it: the sources that
// had data or caught_up for it within Hold and did not end (and the holds of
// HoldUnknown). The commit loop closes no window of the map past it minus its grace.
// Maps no source holds are absent. With Hold 0 it is empty.
func (s *Sources) Holds() map[string]core.TimeMs {
	if s.hold <= 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.wall().UnixMilli()
	out := map[string]core.TimeMs{}
	for mk, t := range s.unknownHolds(now) {
		out[mk] = t
	}
	for _, e := range s.m {
		if e.Ended {
			continue
		}
		for mk, t := range e.Maps {
			if !s.held(e, mk, now) {
				continue
			}
			if cur, ok := out[mk]; !ok || t < cur {
				out[mk] = t
			}
		}
	}
	return out
}

// UnknownSource names the hold of HoldUnknown in HeldBy.
const UnknownSource = "(unknown since the restart)"

// HeldBy returns, per map, the sources holding it with their W (for the log and tests).
func (s *Sources) HeldBy() map[string]map[string]core.TimeMs {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.wall().UnixMilli()
	out := map[string]map[string]core.TimeMs{}
	if s.hold <= 0 {
		return out
	}
	for mk, t := range s.unknownHolds(now) {
		out[mk] = map[string]core.TimeMs{UnknownSource: t}
	}
	for _, e := range s.m {
		if e.Ended {
			continue
		}
		for mk, t := range e.Maps {
			if !s.held(e, mk, now) {
				continue
			}
			if out[mk] == nil {
				out[mk] = map[string]core.TimeMs{}
			}
			out[mk][e.Src] = t
		}
	}
	return out
}

// Save writes sources.json when something changed, and at least every minute while it
// knows a source (tmp + rename), dropping sources not heard from for a week.
func (s *Sources) Save() error {
	if s.path == "" {
		return nil
	}
	s.mu.Lock()
	now := s.wall()
	if !s.dirty && (len(s.m) == 0 || now.UnixMilli()-s.saved < sourcesResave.Milliseconds()) {
		s.mu.Unlock()
		return nil
	}
	f := sourcesFile{Version: 1, SavedMs: now.UnixMilli()}
	for k, e := range s.m {
		if now.Sub(time.UnixMilli(e.SeenMs)) > sourceForget {
			delete(s.m, k)
			continue
		}
		c := *e
		c.Maps = make(map[string]core.TimeMs, len(e.Maps))
		for mk, t := range e.Maps {
			c.Maps[mk] = t
		}
		if e.MapSeen != nil {
			c.MapSeen = make(map[string]int64, len(e.MapSeen))
			for mk, t := range e.MapSeen {
				c.MapSeen[mk] = t
			}
		}
		f.Sources = append(f.Sources, &c)
	}
	s.dirty = false
	s.mu.Unlock()
	sort.Slice(f.Sources, func(i, j int) bool { return f.Sources[i].Src < f.Sources[j].Src })
	b, err := json.Marshal(f)
	if err == nil {
		tmp := s.path + ".tmp"
		if err = os.WriteFile(tmp, b, 0o644); err == nil {
			err = os.Rename(tmp, s.path)
		}
	}
	s.mu.Lock()
	if err != nil {
		s.dirty = true
	} else {
		s.saved = f.SavedMs
	}
	s.mu.Unlock()
	return err
}

// NewestData returns, per map key, the newest data time in the terrain and mover stores
// (open windows included): what a server holds maps no source on record feeds at
// (HoldUnknown), and where a data clock starts.
func NewestData(ctx context.Context, ter core.TerrainStore, mov core.MoverStore) (map[string]core.TimeMs, error) {
	newest := map[string]core.TimeMs{}
	note := func(mapKey string, t core.TimeMs) {
		if t > 0 && t > newest[mapKey] {
			newest[mapKey] = t
		}
	}
	infos, err := ter.Datastores(ctx)
	if err != nil {
		return nil, err
	}
	for _, info := range infos {
		note(info.Key.Map, info.LastT)
	}
	sfcs, err := mov.Surfaces(ctx)
	if err != nil {
		return nil, err
	}
	for _, si := range sfcs {
		note(si.Key.Map, si.LastT)
	}
	return newest, nil
}
