<p align="center">
<a href="https://github.com/rwlove/PUMP/actions/workflows/container-publish.yml"><img src="https://github.com/rwlove/PUMP/actions/workflows/container-publish.yml/badge.svg" alt="Publish Container Images"></a>
<a href="https://goreportcard.com/report/github.com/rwlove/PUMP"><img src="https://goreportcard.com/badge/github.com/rwlove/PUMP" alt="Go Report Card"></a>
</p>

<p align="center"><img src="assets/logo.svg" alt="PUMP" width="320"></p>

**Please Use More Protein** — workout diary with daily set logging, body weight tracking, an exercise **Library** (managed groups, reusable routines/templates, and per-exercise primary/secondary focus muscles), training stats, and a whole-body **Health** dashboard fed by your fitness tracker via Android Health Connect.

| Exercise Library — groups, routines & exercise management |
|---|
| ![Exercise Library](assets/screenshot-library.png) |

| Gym touchscreen (`/gym/`) — the workout page laid out for a wall-mounted 1920×1080 touch display |
|---|
| ![Gym touchscreen](assets/screenshot-gym.png) |

| Overall Health | Workout | Stats: Distribution |
|---|---|---|
| ![Overall Health](assets/screenshot-health.png) | ![Workout](assets/screenshot-workout.png) | ![Stats Distribution](assets/screenshot-stats-overview.png) |

| Stats: Weight Moved | Stats: Body Weight | Config |
|---|---|---|
| ![Stats Weight Moved](assets/screenshot-stats-activity.png) | ![Stats Body Weight](assets/screenshot-stats-weight.png) | ![Config](assets/screenshot-config.png) |

| Stats: Steps | Stats: Heart Rate | Stats: Sleep |
|---|---|---|
| ![Stats Steps](assets/screenshot-stats-steps.png) | ![Stats Heart Rate](assets/screenshot-stats-hr.png) | ![Stats Sleep](assets/screenshot-stats-sleep.png) |

| Stats: Cardio | Stats: Balance | Stats: Records |
|---|---|---|
| ![Stats Cardio](assets/screenshot-stats-cardio.png) | ![Stats Balance](assets/screenshot-stats-balance.png) | ![Stats Records](assets/screenshot-stats-prs.png) |

| Stats: Overload | Stats: Consistency | Stats: Recovery |
|---|---|---|
| ![Stats Overload](assets/screenshot-stats-overload.png) | ![Stats Consistency](assets/screenshot-stats-consistency.png) | ![Stats Recovery](assets/screenshot-stats-recovery.png) |

| Stats: Grip & Hang — grip strength (left/right) and dead-hang time |
|---|
| ![Stats Grip & Hang](assets/screenshot-stats-grip.png) |

The Stats page groups its thirteen tabs into four sections: **Training** (Distribution, Weight Moved, Overload, Balance), **Progress** (Records, Consistency, Recovery), **Body** (Body Weight, Grip & Hang) and **Wearable** (Steps, Heart Rate, Sleep, Cardio). On phones a single grouped picker replaces the section buttons. The time range (last 7, 30 or 365 days, year to date, or all time) applies to every tab that uses one. Overload marks the best day in the range with a star and a guide line at its estimated 1RM.

- [Architecture](#architecture)
- [Configuration](#configuration)

## Architecture

```
Browser ──▶ pump  :8080  ──▶ PostgreSQL
            (UI + API)
```

The `pump` monolith serves both the web UI and the JSON API on a **single port (default `8080`)**.
There is no separate API or frontend port — all traffic goes through `:8080`.

| Path prefix | Purpose |
|---|---|
| `/` | Web UI (HTML, CSS, JS) |
| `/gym/` | Gym touchscreen page — the workout page for a wall-mounted landscape touch display ([below](#gym-touchscreen-gym)) |
| `/wall/` | Read-only wall view and camera-calibration wizard for the `pump-cv` sidecar |
| `/api/` | JSON REST API (used by `pump-cv` and other in-cluster integrations) |

Use image `ghcr.io/rwlove/pump`. Set `POSTGRES_DSN`. Front the deployment with an OIDC reverse proxy (e.g. `oauth2-proxy`) on the gateway — pump itself ships with no inbound auth.

### Optional: pump-cv camera sidecar

A separate Python service under [`cv/`](cv/) watches gym cameras, detects exercises/reps/sets, and writes them to PUMP via the per-set REST API. Disabled by default — enable on the config page (`CVAutoLog`) once cameras are installed and the sidecar is running. See [`docs/cv-autolog-plan.md`](docs/cv-autolog-plan.md) for the full design and [`cv/README.md`](cv/README.md) for runtime details.

### Optional: pump-voltra trainer sidecar

A separate Python service under [`voltra/`](voltra/) that reads sets, reps and
resistance off a **Beyond Power VOLTRA I** cable trainer over BLE and logs them
automatically. The trainer's resistance is electronic, so plate detection
cannot see it — without this, every Voltra set has to have its weight typed in
by hand.

Which exercises use the trainer is a per-exercise checkbox ("Uses Voltra
trainer") on the exercise configuration page, not a guess from the name.
Disabled by default — set `VOLTRA_AUTOLOG=true` on PUMP and `VOLTRA_ENABLED=true`
on the sidecar. See [`voltra/README.md`](voltra/README.md).

### Exercise catalog: unilateral loading, movement-pattern caution, and attachment variants

Two per-exercise flags on the exercise configuration page's underlying model
(no dedicated form fields yet — set via the catalog API or direct DB access
until a UI lands):

- **Unilateral** marks an exercise performed one side at a time, where the
  logged weight and rep count are the as-performed values for a *single*
  side — there is no left/right split in the data model, just one weight and
  one rep count per set, exactly like any other exercise. Because both sides
  did that work, every stat that aggregates load — the Balance tab's
  "volume" metric and the Weight Moved chart — doubles a unilateral
  exercise's per-set volume. The Epley e1RM-based Records and
  Overload tabs are unaffected, since a 1RM estimate reflects one
  side's peak force, not combined load.

  Exercises are **bilateral** (both sides together) by default
  (`unilateral = false`). A unilateral exercise is one catalog row, never a
  left/right pair, and its name starts with "Unilateral" so the flag is
  visible wherever the name appears (e.g. "Unilateral Lat Pulldown (Neutral
  Grip)"). Use only *unilateral* / *bilateral* for this. "Isolated",
  "isolateral" and "isometric" mean other things (single-joint isolation work,
  a brand of machine, a static hold).
- **Caution class** is a free-text tag that groups exercises sharing a
  movement-pattern caution (e.g. two different named exercises that load a
  joint the same way under load), independent of exercise name or
  attachment/grip variant. It exists because a purely name- or ID-based
  caution can be worked around by logging a mechanically-equivalent exercise
  under a different catalog entry — tagging the *pattern* instead of a
  specific exercise ID closes that gap. It's advisory metadata only (not
  enforced anywhere in the app yet); there is no fixed enum, so new values
  don't require a migration.

**Attachment/grip variants** (e.g. the same cable station with a wide bar vs.
a rope vs. a narrow handle) use no special schema at all — the existing
convention is simply a separate catalog row per variant, named descriptively
(e.g. "Cable Row (Wide Grip)"). This keeps each variant's own load history,
personal records, and progressive-overload trend independent, the same way
the catalog already separates e.g. flat and incline bench press.

Catalog renames, merges and deletions made directly on the live database
(rather than through a migration) are recorded in
[`docs/catalog-changes.md`](docs/catalog-changes.md).

### Health dashboard & wearable metrics

The **Health** page (`/health/`) is a one-page, whole-body view that pulls from every source PUMP tracks — body weight, strength training, and wearable metrics — as summary tiles (latest value, trend delta, sparkline) that deep-link into the matching Stats tab.

Wearable data is ingested generically from **Android Health Connect** via the [HC Webhook](https://github.com/mcnaveen/health-connect-webhook) bridge app, which POSTs a Health Connect envelope to **`POST /api/health`** (gated by `HEALTH_INGEST_KEY`). Each datum is stored in the `health_record` table, deduped on `(metric_type, start_time, end_time)`. The known types (steps, active calories, heart rate, resting heart rate, sleep, exercise) are charted on dedicated Stats tabs — **Steps**, **Heart Rate**, **Sleep**, **Cardio** — and every other Health Connect type is preserved generically, so no schema change is needed to ingest new metrics.

Notes on source coverage: sleep stages arrive as Health Connect numeric stage codes and are decoded into Deep/Light/REM/Awake minutes. A night's total sleep is time asleep: awake stages are never counted in it, and bed and wake times come from the night's main sleep (a nap adds its sleep to the day without moving the wake time). When a source exports raw `heart_rate` but no `resting_heart_rate`, the day's minimum heart rate is used as a resting-HR estimate, but only on days with at least 24 readings (a single daytime reading isn't a resting rate). The **Cardio** tab charts daily **active calories** (`active_calories`); per-session cardio also appears there once the bridge exports `ExerciseSession` records.

Cardio sessions can also be captured **directly from the gym treadmill** with no wearable involved. The treadmill's Z-Wave metering smart plug publishes its wattage to MQTT (via `zwave-js-ui`); when `TREADMILL_MQTT_ENABLED` is set, PUMP subscribes to that feed, detects a workout with a wattage threshold + off-debounce state machine (a session runs from the first reading at or above the threshold to the reading where power drops below it), and writes each session as an `exercise` record (duration only — a plug can't measure distance). These land on the **Cardio** tab alongside wearable sessions and dedupe on `(metric_type, start_time, end_time)` like every other health record. See the `TREADMILL_MQTT_*` settings below.

### Training plans (prescription layer)

A coach — a person or an external agent — can author a training block (a **program** of prescribed sessions and items) through a REST API. Because the athlete trains autoregulated — by feel, no schedule — the sessions form a repeating **queue** in rotation order rather than being calendar-dated: the workout page presents the **next session in the queue** as a plan header, and a **"Start plan"** button (labelled with the session, e.g. "Start Legs", beside the always-available "Routines" picker) loads that session's exercises, sets, and reps into the log like a saved routine, which the athlete adjusts and saves as usual. A split **day picker** jumps to a different session, and a **"Mark complete"** control advances the queue to the next session. The athlete's post-session feedback (session RPE + a next-day 0–3 soreness rating) is captured from the page's **Rate session** button. Plan authoring writes are gated by `PLAN_INGEST_KEY`; reads are open. PUMP presents plans — it does not do the programming, and there is no in-app plan editor. Full endpoint contract and a worked authoring example: [`docs/prescription-api.md`](docs/prescription-api.md).

### Gym touchscreen (`/gym/`)

Every set row on the workout page (and so on `/gym/`) shows the same set from the exercise's previous session (**LAST 135×12**): set N against set N, nothing when that session had fewer sets. Once a set is logged the hint turns green with ▲ if it beat last time's estimated 1RM and red with ▼ if it fell short, so trading weight for reps is judged fairly. A set with a plan target is judged against the plan first: below it is red ▼, and meeting it is green, ▲ if it also beat last time and ✓ if not, so a planned back-off day isn't shown as a failure.

`/gym/` is the workout page laid out for a wall-mounted 1920×1080 landscape touchscreen driven by a small kiosk PC: today's log under a rest timer, with no page scroll; the exercise picker (with the plan card) in a drawer off a rail at the left edge; and the progress charts in a panel off a rail at the right edge. The picker drawer opens by itself on an empty day and closes once an exercise is added. The charts panel stays open or closed as last left, and the log takes the width when it's closed. It renders the workout page's own templates and scripts, so every logging operation (plan loading, ✓, edits, deletes, Voltra load, live sync with a phone) behaves exactly as on `/`. On top of that it adds:

- **On-screen number entry.** A kiosk has no soft keyboard, so tapping a set's weight or reps opens a grid of values beside the finger: 1–20 reps, or 16 weights in the exercise's step around the current one, with last time's value and the plan's tagged. One tap sets the number; *Log set* ticks the row, and *Keypad…* types anything off the grid. Other number fields open the keypad directly. Either way it writes the field like a keyboard would, so the page's normal autosave handles it.
- **Rest timer.** Starts when a set is logged (✓, or a Voltra set completing) and shows the next set. At zero it beeps and turns solid green, "Go" with the next set's weight × reps, counting the time over until the next set is logged. It remembers the rest length chosen for each exercise on that screen, and survives a reload.
- **Progress charts.** A deck of charts for the current exercise (the set on the trainer, else the row just touched, else the next set to log, else the next planned exercise), drawn from its full history. The first page follows the moment: *before a set* shows this set against last time, rep maxes, the rep records to beat and the 90-day trend; *resting* shows the next set in large type (last time's alongside) over today's estimated 1RM against the record; *done* scores today against last time and the best. Strength, Sets & volume and Records pages are a swipe away. Planned sets not yet logged are drawn as an outlined plan, never as a lift, and an exercise with no history gets a first-time page.
- **Session complete.** Once every planned set is logged (or the day is marked complete), the panel lists each exercise against last time, with records and "plan met", and asks for the session RPE (6–10) in one tap. That's the same rating as the phone's *Rate session*.
- **Voice commands.** With a USB mic on the kiosk, say "pump" and then a command: "135 for 8", "set two ten reps", "add hammer curls", "rest ninety", "load forty", "undo". The mic listens only while the screen is awake. Wake-word detection (openWakeWord), transcription (faster-whisper) and the short spoken reply (Kokoro) all run in-cluster, and audio is never stored. Each command goes through the same controls as a tap and shows in a banner with Undo. See the `WYOMING_*` settings below.
- **Standby.** A black screen on `POST /api/wall/sleep` (tap to wake), and a self-reload when a new build is deployed, held until no rest is running, no number is being entered and nothing is unsaved.

Kiosk hardware, browser setup and switching the panel off with the room: [`docs/gym-kiosk.md`](docs/gym-kiosk.md).

## Configuration

All configuration is via environment variables. No config file is required.

### `pump`

| Variable | Description | Default |
|---|---|---|
| `PORT` | Listen port | `8080` |
| `HOST` | Listen address | `0.0.0.0` |
| `POSTGRES_DSN` | PostgreSQL connection string **(required)** | — |
| `API_KEY` | Sent as `X-Api-Key` when proxying to `pump-cv` (server-to-server only — pump has no inbound auth) | `""` |
| `WEIGHT_INGEST_KEY` | When set, `POST /api/weight` requires header `X-Api-Key` matching this value. Enables off-cluster ingest (e.g. a BLE-scale ESPHome device) via an oauth2-bypassing internal Route scoped to `/api/weight`. Unset preserves the legacy no-inbound-auth posture. Every stored reading records where it came from — write path (`api`/`web`), User-Agent, client IP, the raw posted value, first/last receive time and how many identical re-sends were merged into it — returned by `GET /api/weight` and logged on each post, so a weigh-in can be traced to the device that sent it. | `""` |
| `WEIGHT_MIN_LBS` | Lower bound (lbs) for body weights from `POST /api/weight` and the manual Log Weight forms. A reading below this is rejected `422` and logged (`warn`) instead of stored — a backstop below the scale firmware's own band, so a bad reading from any source can't corrupt the log. A rejected manual entry gets a page saying why nothing was saved. Repeated identical readings for a day (the scale re-sends each weigh-in several times) are stored once. | `50` |
| `WEIGHT_MAX_LBS` | Upper bound (lbs) for the same weight paths. A reading above this is rejected `422` and logged. | `500` |
| `HEALTH_INGEST_KEY` | When set, `POST /api/health` requires header `X-Api-Key` matching this value. Enables off-cluster wearable-metrics ingest from Android Health Connect (via the HC Webhook bridge app) over a path-scoped internal Route. The endpoint accepts a Health Connect envelope (per-type arrays: steps, active_calories, heart_rate, sleep, exercise, …) and stores each datum in `health_record`, deduped on `(metric_type, start_time, end_time)`. Unset preserves the no-inbound-auth posture. | `""` |
| `PLAN_INGEST_KEY` | When set, the coach plan-authoring API (and `POST /api/session-feedback`) requires header `X-Api-Key` matching this value. Plan reads stay open. | `""` |
| `LOG_LEVEL` | Log verbosity: `debug`, `info`, `warn`, `error` | `info` |
| `COLOR` | UI color mode: `light` or `dark` | `dark` |
| `PAGESTEP` | Rows per page on the body weight log | `10` |
| `DISPLAY_DAYS` | Days of workout history shown on the main page (7/30/90/365) | `30` |
| `AUTOFILL` | Pre-fill weight/reps from last performance when adding a set | `true` |
| `CVAUTOLOG` | Accept set writes from the `pump-cv` camera sidecar; toggleable in the UI | `false` |
| `VOLTRA_AUTOLOG` | Accept set writes from the `pump-voltra` trainer sidecar; env-only | `false` |
| `PUSHOVER_USER_KEY` | Pushover user key for low-confidence set notifications; env-only, never in UI | `""` |
| `PUSHOVER_APP_TOKEN` | Pushover app token for low-confidence set notifications; env-only, never in UI | `""` |
| `PUSHOVER_API_URL` | Pushover API endpoint override (testing only) | Pushover |
| `PUBLIC_URL` | Externally-reachable PUMP base URL; used to build deep-links in notifications | `""` |
| `PUMP_CV_URL` | Where to forward reference-clip uploads (e.g. `http://pump-cv:8080`); empty disables the in-browser recorder | `""` |
| `PUMP_CLIPS_DIR` | Local directory of per-set clip mp4s written by `pump-cv` (shared volume), served at `/clips/`; empty disables clip serving | `""` |
| `NODE_PATH` | Path to local `node_modules` directory; empty = use the copies of Bootstrap/Chart.js embedded in the binary | `""` |
| `TREADMILL_MQTT_ENABLED` | Enable treadmill cardio auto-capture: subscribe to the smart-plug wattage feed `zwave-js-ui` publishes to MQTT, detect each workout, and log it as a cardio session (no Home Assistant in the path). | `false` |
| `TREADMILL_MQTT_BROKER` | MQTT broker URL, e.g. `tcp://emqx-headless.home.svc.cluster.local:1883` | `""` |
| `TREADMILL_MQTT_USERNAME` | MQTT broker username | `""` |
| `TREADMILL_MQTT_PASSWORD` | MQTT broker password | `""` |
| `TREADMILL_MQTT_TOPIC` | Topic carrying the plug's instantaneous wattage (Z-Wave Meter CC) | `zwave/Gym/Treadmill/50/0/value/66049` |
| `TREADMILL_WATTS_THRESHOLD` | Watts at/above which the treadmill counts as "in use" | `50` |
| `TREADMILL_OFF_DEBOUNCE_SECONDS` | Sustained sub-threshold time before a session closes (ignores brief dips) | `60` |
| `TREADMILL_MIN_SESSION_SECONDS` | Sessions shorter than this are discarded | `120` |
| `TREADMILL_SESSION_TYPE` | Cardio type label stored with each session | `Treadmill` |
| `WHISPER_WYOMING_ADDR` | `host:port` of a self-hosted [Wyoming](https://github.com/rhasspy/wyoming) whisper (faster-whisper) service. When set, the per-set note mic dictates via `POST /api/stt` → this service (16 kHz mono PCM), so audio never leaves the network. Unset returns `503` and the mic surfaces "not configured". | `""` |
| `WYOMING_WAKE_ADDR` | `host:port` of a Wyoming [openWakeWord](https://github.com/rhasspy/wyoming-openwakeword) service with the `pump` model. With it and `WHISPER_WYOMING_ADDR` set, the `/gym/` kiosk streams its mic over `GET /api/voice` (WebSocket) for wake-word voice commands. Unset hides the kiosk mic. | `""` |
| `VOICE_WAKE_WORD` | Wake model name sent to openWakeWord (the model file's stem) | `pump` |
| `WYOMING_TTS_ADDR` | `host:port` of a Wyoming text-to-speech service (Kokoro). Speaks the kiosk's short voice replies via `GET /api/voice/say`. Unset leaves replies on-screen only. | `""` |
| `WYOMING_TTS_VOICE` | TTS voice name | `af_sky` |
| `TZ` | Timezone | `""` |

`POSTGRES_DSN` must be set or the server will not start:

```
POSTGRES_DSN=postgres://user:password@host:5432/pump
```

The schema is versioned and managed automatically on startup — no manual `CREATE TABLE` needed.

### `pump-cv` (optional camera sidecar)

A separate Python service under [`cv/`](cv/) that watches gym RTSP cameras, detects exercises/reps/sets, and writes them to PUMP via the per-set REST API. Disabled by default — set `CVAUTOLOG=true` (or flip the toggle in PUMP's settings) once cameras are installed and the sidecar is running.

Reads its configuration from a yaml file (mounted as a Kubernetes ConfigMap, default path `/app/configs/default.yaml`) plus a few env overrides. See [`cv/README.md`](cv/README.md) for the full module breakdown.

| Variable | Description | Default |
|---|---|---|
| `PUMP_API_BASE_URL` | Override `pump.base_url` from the yaml | yaml value |
| `PUMP_API_KEY` | Sent as `X-Api-Key` on every PUMP request; **secret, not in yaml** | `""` |
| `PUMP_CV_CONFIG` | Path to the yaml config | `configs/default.yaml` |
| `PUMP_CV_PROTOTYPE_DIR` | Where DTW exercise prototypes are stored | `prototypes` |
| `PUMP_CV_SNAPSHOT_DIR` | Where annotated debug snapshots are written per detected set | `snapshots` |
| `PUMP_CV_CLIPS_DIR` | Where per-set clip mp4s are written (share it with PUMP's `PUMP_CLIPS_DIR`) | `clips` |
| `PUMP_CV_RETENTION_DAYS` | Age cutoff for the snapshot/clip sweep | `30` |
| `PUMP_CV_RETENTION_MAX_BYTES` | Per-directory byte ceiling, oldest deleted first after the age sweep; `0` disables | `5368709120` (5 GiB) |
| `PUMP_CV_CACHE_DIR` | Root for calibration artifacts | `/cache` |
| `PUMP_CV_EXERCISE` | Exercise that drives the rep counter before any prototypes are loaded | `Squat` |
| `PUMP_CV_ALLOW_MODEL_DOWNLOAD` | Let the pose model download its weights when they are missing locally; otherwise startup fails | unset |
| `PUMP_CV_HEALTHD_PORT` | Listen port for `/healthz`, `/readyz`, `/metrics`, and `POST /api/v1/reference` | `8080` |
| `CV_CONFIDENCE_THRESHOLD` | Override the cutoff for marking a CV-detected set pending | yaml value |
| `VOLTRA_ENABLED` | When true, `pump-voltra` owns sets for Voltra-flagged exercises and `pump-cv` writes none of them | `false` |
| `LOG_LEVEL` | `debug` / `info` / `warn` / `error` | `info` |

### `pump-voltra` (optional trainer sidecar)

A separate Python service under [`voltra/`](voltra/) that reads set number, rep count and target load off a **Beyond Power VOLTRA I** cable trainer over BLE — via an ESPHome `bluetooth_proxy` — and logs each set automatically. The trainer's resistance is electronic and invisible to plate detection, so without it every Voltra set needs its weight typed in by hand.

Which exercises use the trainer is a per-exercise checkbox ("Uses Voltra trainer") on the exercise configuration page. Set names are inherited from the day's most recent set for a flagged exercise.

It also drives the motor. Each Voltra set on the workout page has a **LOAD** button beside its ✓. LOAD **arms** the set (so telemetry is attributed to it), writes its weight to the trainer and engages it; on a suggested set it also logs the set. A set logged this way is kept only once the sidecar confirms by read-back that the motor is holding the requested weight. If the load fails, or LOAD is pressed again to cancel before the trainer confirms, that set goes back to being a suggestion. Only one set can be loading at a time. Further sets the trainer records while it is still loaded each get their own row at the trainer's weight, logged with ✓ (also after Unload). If a loaded row's weight is changed, the row says the trainer is at a different weight; Unload, then Load, puts the row's weight on the trainer. Unloading a logged set releases the trainer (Load arms it again); deleting the loaded set, or Mark complete, unloads and disarms it; a release only disarms if that set is still the armed one (`POST /api/voltra/disarm` takes an optional `{"SetID": n}`), so a late release can't drop the next set. Clicking an already-logged Voltra set re-arms it without engaging anything, but never while the trainer is holding a load (that would change the motor's weight under load); clicking a suggestion does nothing, so a stray tap never logs a set. The trainer is driven only from the day being trained (today, or yesterday while a workout runs past midnight); on any other day a Voltra row is an ordinary logged set. Weights sent to the trainer must be whole pounds. An armed-but-unloaded set is drawn as deliberately unfinished rather than looking ready.

Disabled by default — set `VOLTRA_AUTOLOG=true` on PUMP and `VOLTRA_ENABLED=true` on the sidecar. Same yaml + env-override pattern as `pump-cv`. See [`voltra/README.md`](voltra/README.md).

| Variable | Description | Default |
|---|---|---|
| `VOLTRA_ENABLED` | Master switch; false disables all BLE activity | `false` |
| `VOLTRA_ADDRESS` | Trainer BLE MAC; **secret, not in yaml** | `""` |
| `VOLTRA_PROXY_HOST` | ESPHome `bluetooth_proxy` hostname | `""` |
| `VOLTRA_PROXY_PSK` | ESPHome API Noise key; **secret, not in yaml** | `""` |
| `VOLTRA_DEFAULT_EXERCISE` | Name used when no flagged set exists yet today (written `pending`) | `Voltra` |
| `VOLTRA_EXERCISE_REFRESH_SECONDS` | How often to re-read which exercises carry the flag | `300` |
| `VOLTRA_SET_IDLE_SECONDS` | Fallback set-completion timeout, used only if the device's end-of-set summary is lost | `30` |
| `VOLTRA_LOAD_POLL_SECONDS` | Target-load poll interval | `5` |
| `VOLTRA_MAX_LOAD_LB` | Ceiling on any weight written to the motor; requests above it are clamped | `130` |
| `VOLTRA_HEARTBEAT_STALE_SECONDS` | Work-loop tick age before `/healthz` fails and the kubelet restarts a wedged sidecar | `600` |
| `VOLTRA_SSE_READ_TIMEOUT_S` | Read-idle timeout for the PUMP SSE streams; above the 25 s keepalive so idle survives but a half-open connection reconnects instead of hanging | `60` |
| `PUMP_API_BASE_URL` | PUMP base URL | `http://pump-api:8851` |
| `PUMP_API_KEY` | Sent as `X-Api-Key`; **secret, not in yaml** | `""` |
| `PUMP_VOLTRA_CONFIG` | Path to the yaml config | `configs/default.yaml` |
| `LOG_LEVEL` | `debug` / `info` / `warn` / `error` | `info` |

Run **one replica with `strategy: Recreate`** — the trainer accepts a single BLE central, so two replicas would fight over the connection.

#### Architecture sketch

```
┌────────────────────────┐         ┌──────────────────────────┐
│ pump (Go) Deployment   │         │ pump-cv (Python)         │
│  ports: 8080           │         │  ports: 8080 (healthd)   │
│  env: POSTGRES_DSN     │ ──────▶ │  resources: nvidia.com/  │
│       PUMP_CV_URL      │  HTTP   │             gpu: 1       │
│       PUSHOVER_*       │ ◀────── │  env: PUMP_API_BASE_URL  │
│       CVAUTOLOG=true   │ /api/   │       PUMP_API_KEY (Sec) │
└────────────────────────┘  sets   │  vol: /data/pump-cv      │
            │                      │       (prototypes,       │
            ▼                      │        snapshots)        │
   PostgreSQL (Service)            │  config: ConfigMap →     │
                                   │          /app/configs/   │
                                   └──────────────────────────┘
                                              ▲
                                              │ RTSP
                                  ┌───────────┴───────────┐
                                  │     IP cameras        │
                                  └───────────────────────┘

┌────────────────────────┐         ┌──────────────────────────┐
│ pump (Go) Deployment   │ ◀────── │ pump-voltra (Python)     │
│  env: VOLTRA_AUTOLOG   │  /api/  │  replicas: 1, Recreate   │
│            =true       │  sets   │  env: VOLTRA_PROXY_HOST  │
└────────────────────────┘         │       VOLTRA_PROXY_PSK   │
                                   │       VOLTRA_ADDRESS     │
                                   └──────────────────────────┘
                                              ▲
                                              │ ESPHome API (Noise)
                                  ┌───────────┴───────────┐
                                  │ ESP32 bluetooth_proxy │
                                  └───────────┬───────────┘
                                              │ BLE
                                  ┌───────────┴───────────┐
                                  │   VOLTRA I trainer    │
                                  └───────────────────────┘
```

The services are independent Deployments, talk only over HTTP+JSON, and any can be restarted without touching the others. `pump-cv` only needs egress to PUMP and ingress from RTSP cameras — no public-internet egress (Pushover credentials live on the PUMP side, not the sidecar).

`pump-voltra` runs **one replica with `strategy: Recreate`** — the trainer accepts a single BLE central, so two replicas would fight over the connection.

A persistent volume holding `prototypes/` and `snapshots/` is recommended; both directories are write-only from `pump-cv` and survive Pod restarts. Exercise prototypes are loaded once at sidecar startup, so a rolling restart is needed to pick up new prototypes (UI uploads work via the live `POST /api/v1/reference` endpoint without restart, but the next pipeline restart will then see them).
