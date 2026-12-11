package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	httppprof "net/http/pprof"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"syscall"
	"time"

	"github.com/klauspost/compress/zstd"

	"timeshadedb"
	"timeshadedb/internal/api"
	"timeshadedb/internal/core"
	"timeshadedb/internal/ingest"
	"timeshadedb/internal/movers"
	"timeshadedb/internal/overlays"
	"timeshadedb/internal/pyramid"
	"timeshadedb/internal/terrain"
	"timeshadedb/internal/tileenc"
)

func init() {
	register(Command{
		Name:    "serve",
		Summary: "serve a database: HTTP API, ingest, live events and the viewer",
		Run:     cmdServe,
	})
}

func cmdServe(ctx context.Context, args []string) error {
	return runServe(ctx, os.Stdout, os.Stderr, args)
}

// serverOptions are the parsed serve flags.
type serverOptions struct {
	db, listen, ingestToken, readToken, pprof, webDir, clock string
	memBudget                                                int64
	window, commitEvery, terrainGrace, moverGrace, slowLog   time.Duration
	sourceHold                                               time.Duration
	noViewer, stdinExit, salvageOverlays, quiet              bool
	// intervals is the coarse level schedule (--pyramid-intervals), pyramid.Options.Intervals.
	intervals []core.TimeMs
}

// defaultPyramidIntervals is pyramid.DefaultIntervals as the --pyramid-intervals default.
const defaultPyramidIntervals = "15m,1h,8h"

func parseServe(stdout io.Writer, args []string) (*serverOptions, error) {
	o := &serverOptions{}
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&o.db, "db", "", "database root (created if missing)")
	fs.StringVar(&o.listen, "listen", "127.0.0.1:8080", "listen address; port 0 picks a free port (the first stdout line is \"listening on <addr>\")")
	fs.StringVar(&o.ingestToken, "ingest-token", "", "bearer token required by POST /api/v3/ingest (required when not listening on loopback)")
	fs.StringVar(&o.readToken, "read-token", "", "bearer token required by every API read (optional)")
	fs.Int64Var(&o.memBudget, "mem-budget", 256<<20, "total cache and buffer budget in bytes")
	fs.DurationVar(&o.window, "window", 60*time.Second, "terrain window for new datastores")
	fs.DurationVar(&o.commitEvery, "commit-every", time.Second, "commit loop period")
	fs.DurationVar(&o.terrainGrace, "terrain-grace", 10*time.Second, "how far behind the clock terrain windows close")
	fs.DurationVar(&o.moverGrace, "mover-grace", 15*time.Second, "how far behind the clock mover windows close (at least 10s)")
	fs.DurationVar(&o.slowLog, "slow-log", 0, "log requests slower than this (0: off)")
	fs.StringVar(&o.clock, "clock", "wall", "map clock: wall (live capture) or data (the newest ingested recv_ms, for replaying recorded captures)")
	fs.DurationVar(&o.sourceHold, "source-hold", time.Hour, "how long a source that went quiet (or every source, after a restart) holds the horizon of its maps at its newest data, so its backlog is not late (0: the horizon follows the clock alone)")
	intervals := fs.String("pyramid-intervals", defaultPyramidIntervals, "minimum spacing of stored coarse versions, comma-separated: z-1, z-2, ...; the last one repeats for coarser levels, and each must be a multiple of the previous one (shorter ones cost disk space; static exports show them, since they have no live coarse tiles)")
	fs.StringVar(&o.pprof, "pprof", "", "serve net/http/pprof on this separate address")
	fs.StringVar(&o.webDir, "web-dir", "", "serve the viewer from this directory instead of the embedded bundle")
	fs.BoolVar(&o.noViewer, "no-viewer", false, "do not serve the viewer")
	fs.BoolVar(&o.stdinExit, "exit-on-stdin-close", false, "shut down when stdin closes (for a parent process such as the Clusterio plugin)")
	fs.BoolVar(&o.salvageOverlays, "salvage-overlays", false, "open overlay logs damaged before their end, keeping the damaged file aside")
	fs.BoolVar(&o.quiet, "quiet", false, "log only errors")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fs.SetOutput(stdout)
			fmt.Fprintln(stdout, "usage: timeshadedb serve --db <dir> [flags]")
			fs.PrintDefaults()
			return nil, nil
		}
		return nil, fmt.Errorf("serve: %w", err)
	}
	if fs.NArg() != 0 {
		return nil, errors.New("serve: unexpected arguments")
	}
	if o.db == "" {
		return nil, errors.New("serve: --db is required")
	}
	if o.window <= 0 || o.window%time.Millisecond != 0 {
		return nil, fmt.Errorf("serve: bad --window %v", o.window)
	}
	if o.memBudget < 32<<20 {
		return nil, errors.New("serve: --mem-budget must be at least 32 MiB")
	}
	if o.sourceHold < 0 {
		return nil, fmt.Errorf("serve: bad --source-hold %v", o.sourceHold)
	}
	iv, err := parsePyramidIntervals(*intervals)
	if err != nil {
		return nil, fmt.Errorf("serve: bad --pyramid-intervals %q: %w", *intervals, err)
	}
	o.intervals = iv
	if o.clock != "wall" && o.clock != "data" {
		return nil, fmt.Errorf("serve: bad --clock %q (wall or data)", o.clock)
	}
	if o.clock == "data" {
		// A replay posts recorded data, often several bodies at once, so bodies arrive out
		// of order by tens of seconds; close windows further behind the data.
		set := map[string]bool{}
		fs.Visit(func(f *flag.Flag) { set[f.Name] = true })
		if !set["terrain-grace"] {
			o.terrainGrace = 2 * time.Minute
		}
		if !set["mover-grace"] {
			o.moverGrace = 2 * time.Minute
		}
	}
	host, _, err := net.SplitHostPort(o.listen)
	if err != nil {
		return nil, fmt.Errorf("serve: bad --listen: %w", err)
	}
	if !isLoopback(host) && o.ingestToken == "" {
		return nil, errors.New("serve: --ingest-token is required when listening on anything but loopback")
	}
	return o, nil
}

// parsePyramidIntervals parses --pyramid-intervals: Go durations, comma-separated, each a
// positive whole number of milliseconds and a multiple of the one before (as
// pyramid.New requires).
func parsePyramidIntervals(s string) ([]core.TimeMs, error) {
	var out []core.TimeMs
	for i, f := range strings.Split(s, ",") {
		d, err := time.ParseDuration(strings.TrimSpace(f))
		if err != nil {
			return nil, err
		}
		if d <= 0 || d%time.Millisecond != 0 {
			return nil, fmt.Errorf("%v is not a positive whole number of milliseconds", d)
		}
		iv := core.TimeMs(d.Milliseconds())
		if i > 0 && iv%out[i-1] != 0 {
			return nil, fmt.Errorf("%v is not a multiple of the level before", d)
		}
		out = append(out, iv)
	}
	return out, nil
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// server is an opened database with its API server.
type server struct {
	ter     *terrain.Store
	pyr     *pyramid.Pyramid
	rend    *tileenc.Renderer
	mov     *movers.Store
	ovl     *overlays.Store
	api     *api.Server
	opened  time.Duration
	closers []func() error
}

// Close closes the stores in reverse order of opening.
func (v *server) Close() error {
	var errs []error
	for i := len(v.closers) - 1; i >= 0; i-- {
		errs = append(errs, v.closers[i]())
	}
	return errors.Join(errs...)
}

// openServer opens every store under o.db and builds the API server. The memory
// budget is split: to the terrain store 3/32 for decoded tiles, 1/8 for
// open windows (Apply refuses batches beyond it, counting every update of a batch as a
// new open chunk: 1/16 was too little for the synthetic soak at 100x and 3/32 for the
// test data's 60 s stream) and 3/64 for idle indexes; 1/8 to the encoded-response cache, 1/16 to decoded coarse images, 1/32 to overlay caches
// and an eighth bounds the mover open rows (held only while a burst outruns the commit
// loop). The rest of the budget is the working memory of ingest and reads, the encoders
// and the collector's headroom: with full caches the live heap measured about 190 MiB
// at 3/8 + 3/16 + 3/32, and the process must stay within the budget + 64 MiB
// (runServe).
func openServer(ctx context.Context, o *serverOptions, logf func(string, ...any)) (*server, error) {
	t0 := time.Now()
	if err := os.MkdirAll(o.db, 0o755); err != nil {
		return nil, err
	}
	v := &server{}
	fail := func(err error) (*server, error) { return nil, errors.Join(err, v.Close()) }
	clock := ingest.WallClock
	// refClock is the movers' MaxAhead reference: the wall clock, also for a replay on
	// the data clock (whose data lies in the past; ingest clamps message times to the
	// wall clock plus 10 s), so a gap in replayed data is not taken for a broken clock.
	refClock := ingest.WallClock
	var dataClock *ingest.DataClock
	if o.clock == "data" {
		dataClock = &ingest.DataClock{}
		clock = dataClock.Now
	}
	sources, err := ingest.OpenSources(o.db, o.sourceHold, nil)
	if err != nil {
		logf("%v", err)
	}

	topt := terrain.Options{DecodedCacheBytes: o.memBudget * 3 / 32, OpenWindowBytes: o.memBudget / 8, MaxIndexBytes: o.memBudget * 3 / 64,
		MinTime: terrain.DefaultMinTime}
	topt.Window = core.TimeMs(o.window.Milliseconds())
	// Each commit worker holds decoded tiles and an encoder; bound them for memory.
	topt.Workers = min(runtime.GOMAXPROCS(0), 8)
	topt.Logf = logf
	ter, err := terrain.Open(o.db, topt)
	if err != nil {
		return nil, fmt.Errorf("terrain: %w", err)
	}
	v.ter = ter
	v.closers = append(v.closers, ter.Close)

	// Coarse series load lazily (and are preloaded in the background), so the server
	// listens at once whatever the size of the history.
	// SpeedBetterCompression rather than the default best: the best encoder holds about
	// 34 MiB of tables for the life of the server, and the coarse tiles a live server
	// builds come out only about 4% larger (imports keep the best level).
	pyr, err := pyramid.New(ctx, ter, ter.SeriesStore(), pyramid.Options{CacheBytes: o.memBudget / 16, Lazy: true,
		ZstdLevel: zstd.SpeedBetterCompression, Intervals: o.intervals})
	if err != nil {
		return fail(fmt.Errorf("pyramid: %w", err))
	}
	v.pyr = pyr
	v.closers = append(v.closers, pyr.Close)

	rend, err := tileenc.NewRenderer(pyr, ter, tileenc.Options{CacheBytes: o.memBudget / 8})
	if err != nil {
		return fail(err)
	}
	v.rend = rend
	v.closers = append(v.closers, rend.Close)

	// An eighth of the budget for the open mover windows, counted per row (about 150 bytes
	// a row, more with carriages); beyond it whole windows wait in their logs on disk.
	mov, err := movers.Open(o.db, movers.Options{SyncInterval: time.Second, OpenBytes: o.memBudget / 8, Clock: refClock, Logf: logf,
		LightEncoder: true})
	if err != nil {
		return fail(fmt.Errorf("movers: %w", err))
	}
	v.mov = mov
	v.closers = append(v.closers, mov.Close)

	ovl, err := overlays.Open(o.db, overlays.Options{CacheBytes: o.memBudget / 32, Salvage: o.salvageOverlays})
	if err != nil {
		if errors.Is(err, overlays.ErrCorrupt) {
			err = fmt.Errorf("%w (start with --salvage-overlays to keep the damaged log aside and continue)", err)
		}
		return fail(fmt.Errorf("overlays: %w", err))
	}
	v.ovl = ovl
	v.closers = append(v.closers, ovl.Close)

	// The newest data per map: the data clock starts from it, and maps no source on record
	// feeds are held at it until a source shows up (ingest.Sources.HoldUnknown).
	newest, err := ingest.NewestData(ctx, ter, mov)
	if err != nil {
		return fail(err)
	}
	if dataClock != nil {
		for _, t := range newest {
			dataClock.Observe(t)
		}
	}
	sources.HoldUnknown(newest)
	maps, err := ingest.OpenMaps(o.db)
	if err != nil {
		return fail(err)
	}
	var web fs.FS
	switch {
	case o.noViewer:
	case o.webDir != "":
		web = os.DirFS(o.webDir)
	default:
		if web, err = timeshadedb.WebDistFS(); err != nil {
			return fail(err)
		}
	}
	srv, err := api.New(api.Config{
		Terrain:      ter,
		Tiles:        pyr,
		Renderer:     rend,
		Movers:       mov,
		Overlays:     ovl,
		Maps:         maps,
		IconsDir:     filepath.Join(o.db, "icons"),
		Web:          web,
		ReadToken:    o.readToken,
		IngestToken:  o.ingestToken,
		Clock:        clock,
		CommitEvery:  o.commitEvery,
		TerrainGrace: core.TimeMs(o.terrainGrace.Milliseconds()),
		MoverGrace:   core.TimeMs(o.moverGrace.Milliseconds()),
		Sources:      sources,
		MemBudget:    o.memBudget,
		SlowLog:      o.slowLog,
		Logf:         logf,
	})
	if err != nil {
		return fail(err)
	}
	in := ingest.New(ingest.Stores{Terrain: ter, Movers: mov, Overlays: ovl, Maps: maps}, ingest.Options{
		Clock:     clock,
		DataClock: dataClock,
		Sources:   sources,
		Notifier:  srv.Notifier(),
		Logf:      logf,
	})
	srv.SetIngester(in)
	v.api = srv
	v.opened = time.Since(t0)
	return v, nil
}

func runServe(ctx context.Context, stdout, stderr io.Writer, args []string) error {
	o, err := parseServe(stdout, args)
	if err != nil || o == nil {
		return err
	}
	logger := log.New(stderr, "serve: ", log.LstdFlags|log.Lmicroseconds)
	logf := logger.Printf
	quietf := logf
	if o.quiet {
		quietf = func(string, ...any) {}
	}
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	if o.stdinExit {
		var cancel context.CancelFunc
		ctx, cancel = context.WithCancel(ctx)
		defer cancel()
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			quietf("stdin closed, shutting down")
			cancel()
		}()
	}

	// The budget is the process's Go memory: caches (about half of it, openServer),
	// buffers and the collector's headroom. The soft limit holds the runtime's mapped
	// memory near it under load; on Windows the committed private bytes measured about
	// 30 MiB above that (runtime metadata, the executable's writable pages) and the
	// working set up to there, so RSS stays within the mem-budget + 64 MiB target. About
	// 50 MiB (codecs, ingest buffers) does not scale with the budget, so below 256 MiB a
	// full-speed ingest goes past that bound (docs/API.md 8). GOMEMLIMIT overrides.
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(o.memBudget)
	}
	v, err := openServer(ctx, o, logf)
	if err != nil {
		return err
	}
	defer func() {
		if v != nil {
			_ = v.Close()
		}
	}()
	ln, err := net.Listen("tcp", o.listen)
	if err != nil {
		return err
	}
	// The first stdout line names the address (docs/README.md).
	fmt.Fprintf(stdout, "listening on %s\n", ln.Addr())
	quietf("opened %s in %v (viewer: %v)", o.db, v.opened.Round(time.Millisecond), !o.noViewer && (o.webDir != "" || timeshadedb.WebBundleBuilt()))

	if o.pprof != "" {
		pl, err := net.Listen("tcp", o.pprof)
		if err != nil {
			return fmt.Errorf("pprof: %w", err)
		}
		quietf("pprof on %s", pl.Addr())
		go func() { _ = http.Serve(pl, pprofMux()) }()
		defer pl.Close()
	}

	hs := &http.Server{
		Handler:           v.api,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		ErrorLog:          log.New(stderr, "serve http: ", log.LstdFlags|log.Lmicroseconds),
	}
	// Shutdown waits for handlers; live streams would hold it until its timeout.
	hs.RegisterOnShutdown(v.api.CloseLive)
	srvErr := make(chan error, 1)
	go func() { srvErr <- hs.Serve(ln) }()
	loopCtx, stopLoop := context.WithCancel(context.WithoutCancel(ctx))
	loopDone := make(chan struct{})
	go func() {
		defer close(loopDone)
		_ = v.api.Run(loopCtx)
	}()
	go func() {
		t0 := time.Now()
		if err := v.pyr.Preload(loopCtx); err != nil && !errors.Is(err, context.Canceled) {
			logf("pyramid preload: %v", err)
			return
		}
		quietf("coarse levels loaded in %v", time.Since(t0).Round(time.Millisecond))
	}()

	select {
	case <-ctx.Done():
	case err = <-srvErr:
	}
	quietf("shutting down")
	shCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if hs.Shutdown(shCtx) != nil {
		// Requests still running after the timeout: cut their connections, which ends
		// their contexts, and wait for ingest below before the stores close.
		_ = hs.Close()
	}
	v.api.WaitIngest()
	stopLoop()
	<-loopDone
	// Build every pending coarse tile at the horizon, so the latest state is stored.
	if _, ferr := v.pyr.Flush(context.Background()); ferr != nil {
		logf("pyramid flush: %v", ferr)
	}
	cerr := v.Close()
	v = nil
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		return errors.Join(err, cerr)
	}
	return cerr
}

// pprofMux serves net/http/pprof's handlers (--pprof), registered here rather than through the package's side
// effect on http.DefaultServeMux, so they do not depend on an import elsewhere.
func pprofMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/debug/pprof/", httppprof.Index)
	mux.HandleFunc("/debug/pprof/cmdline", httppprof.Cmdline)
	mux.HandleFunc("/debug/pprof/profile", httppprof.Profile)
	mux.HandleFunc("/debug/pprof/symbol", httppprof.Symbol)
	mux.HandleFunc("/debug/pprof/trace", httppprof.Trace)
	return mux
}
