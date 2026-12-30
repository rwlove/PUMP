# Gym touchscreen kiosk

A wall-mounted 32" 1920×1080 capacitive touch monitor in the gym, driven by a
small Linux PC running a browser in kiosk mode, pointed at PUMP's `/gym/` page.

The PC is a **thin client** of the one PUMP deployment. It runs no PUMP
instance and no database: a second instance would either split the data or
double the MQTT treadmill and Voltra consumers, and both of those duplicate
auto-logged rows.

```
touch monitor ──HDMI + USB──▶ kiosk PC (sway + Chromium --kiosk)
                                   │  https
                                   ▼
                     auth proxy ──▶ pump :8080 ──▶ PostgreSQL
```

## The page

`/gym/` renders the workout page's own templates (`internal/web/templates/workout.html`)
and runs its scripts (`index.js`, `voltra.js`) unchanged, so every logging
operation behaves exactly as on `/`. `gym.css` lays the pieces out as the log
under a rest timer, the picker in a drawer off a rail at the left edge, and
the progress charts in a panel off a rail at the right edge. `gym.js` adds the
kiosk extras:

| Feature | Behaviour |
|---|---|
| Number entry | Tapping a set's weight or reps opens a **value grid** beside the touch point (clear of the row's number boxes, so reps stays tappable while weight is open; flipped at the screen edge; it follows the row on scroll). Reps: 1–20. Weight: 16 values in the field's step (5 lb, 1 lb on a Voltra exercise) around the current value, fixed while the grid is open. Last time's value for that set and the plan's are tagged. One tap sets the value; **Log set** taps the row's ✓; **Keypad…** switches to the keypad. Other number fields (dialogs) open the keypad: digits, −/+ steps, **Next** to the set's next field, **Log set**. Both write the field and fire real `input`/`change` events, so index.js's own handlers save the value. Fields ask for no soft keyboard (`inputmode="none"`); a USB keyboard still works. |
| Rest timer | Starts when a set is logged with ✓ or a Voltra set completes, and shows the next set ("Rest · next 135 × 10 · set 3 of 4"; after an exercise's last set, the next planned exercise). −30 / +30 adjusts it; the length chosen for an exercise is remembered on that screen (`localStorage`). At zero it beeps three times through the monitor's speakers and turns solid green: **Go** with the next set, counting the overtime up (+0:23) until the next set is logged or **OK** is tapped (or 10 minutes pass). After the session's last set it just goes back to idle. The running timer is kept in `sessionStorage`, so a reload carries on with it. |
| Picker drawer | The exercise picker, the plan card and the 7-day strip live in a drawer that slides over the log from the **Exercises** rail. It covers exactly the log column, so the rail stays visible and turns into a **Close** button while it's open. It opens by itself when the day has no rows (once per day viewed, so closing it sticks), and closes after an exercise is added. Tapping the dimmed log or charts closes it too. |
| Current exercise | Picks, in order: the set armed on the Voltra; an exercise picked or a row touched in the last two minutes; the row index.js marks as the next set (`.is-next`); the last set logged; the first unfinished planned exercise. Its group in the log gets an outline, and the progress charts are about it. |
| Charts panel | The **Progress** rail at the right edge opens and closes the charts. It's a panel beside the log (the right 59%), not an overlay, so sets can still be logged with it open; closed, the log takes the width. It stays as last left on that screen (`localStorage`), open the first time. Its rail turns into **Close** while it's open. |
| Progress charts | `gym-charts.js` draws them from `GET /api/gym/context` (full history) plus the day's rows as they are typed. The first page is the current exercise's **moment**: *resting* while the rest timer runs; *before a set* while planned sets are still unlogged; otherwise *done*. Before: this set vs last time, rep maxes with today's sets as dots, rep records to beat, est. 1RM over 90 days. Resting (also while the timer shows **Go**): the next set in large type, with that set last time, over today's est. 1RM against the record. Done: today vs last vs best, change since last session, set by set, 26-week frequency. Then **Strength**, **Sets & volume** and **Records** pages, by swipe or the buttons under the deck. Rows not logged yet, or a planned exercise's prescription before it's in the log, are drawn as an outlined **plan**. They never count as today's lift, so they stay out of trends, bests and records. An exercise with no weighted sets gets reps-based charts only; one with no earlier session gets a single first-time page. On a day the plan was met, a drop against last time shows grey, not red, and the caption says "plan met". Lines are straight between sessions, and the small trend lines span at least 30% of their top value, so small changes look small. The caption names the exercise and where you are in it (e.g. "Before set 2 of 3"). |
| Session complete | Once every planned exercise has its planned sets logged, with no unlogged rows left (or the day is marked complete), the panel shows the session: each exercise's sets and top set, est. 1RM against last time, **Record** and **Plan met** marks, and buttons for the session RPE (6–10, in halves). A tap saves it through the same `/feedback/` form as the phone's *Rate session*. The panel opens for this once, even if it was closed. A tap on a row shows that exercise's charts for two minutes. |
| Tap targeting | A tap on a row (moving less than 10 px), or moving into one of its number fields, makes its exercise current. A drag to scroll the log doesn't. |
| Standby | `POST /api/wall/sleep` blacks the page out; `POST /api/wall/wake` or a tap brings it back, switching to today if the day has changed. The same stream's `build_changed` event reloads the page when a new image is deployed, but not mid-task: it waits (checking every 5 s) until no rest is running, no number is being entered and no row is unsaved. |

### Exercise context API

`GET /api/gym/context?name=<exercise>[&date=YYYY-MM-DD]` returns, from full
history, what the context column needs about one exercise. The workout page
itself only carries its display window. `date` is the day being viewed and
defaults to the server's today. Nothing dated after it counts, and neither do
pending (unconfirmed camera) sets.

| Field | Contents | Same as |
|---|---|---|
| `Exercise` | Catalog entry and its focus muscles (primary first) | Library |
| `History` | The last 5 earlier sessions' sets, newest first | — |
| `Sessions` | Every earlier session's sets, oldest first (the progress charts) | — |
| `Records` | All-time best estimated 1RM (Epley, `w × (1 + r/30)`) and heaviest set | Stats › Records |
| `Trend` | Each day's best e1RM over the last 90 days | Stats › Overload |
| `Body` | Sets credited to each of the exercise's muscles by any exercise over 7 days, primary ×1, secondary ×0.5 | Stats › Balance (muscles) |
| `Recovery` | Days since, typical interval (median of the last 8 gaps, from 3 sessions) and Fresh / Due / Overdue / New | Stats › Recovery |

The name is matched exactly, so stray whitespace in a catalog name must be
sent as stored. Read-only, and not gated: like the rest of `/api/`, it sits
behind the gateway's auth.

## Kiosk PC

**Hardware.** Any x86-64 box with an Intel 6th-gen-or-newer iGPU, 4–8 GB RAM,
a 64 GB+ SSD, HDMI or DisplayPort, USB-A for the touch cable, and wired
Ethernet. Fanless or near-silent preferred. ARM Kodi-style boxes are a poor
fit: Chromium on their GPU stacks is slow. Set **power on after AC loss** in the
firmware so the kiosk comes back by itself after an outage.

**OS.** A minimal Debian or Fedora install with an auto-login kiosk user, the
`sway` Wayland compositor and Chromium. No desktop environment.

`~/.config/sway/config` for the kiosk user:

```
# One full-screen app on black; no bar, no window borders.
output * bg #000000 solid_color
default_border none
# Touch maps onto the monitor it belongs to (check the name: swaymsg -t get_outputs).
input type:touch map_to_output HDMI-A-1
# Hide the pointer; touches don't need one.
seat * hide_cursor 1000
# No swayidle: the screen is switched by Home Assistant (below), not by idleness.

# The browser, restarted if it ever exits.
exec sh -c 'while true; do chromium \
  --kiosk --ozone-platform=wayland \
  --noerrdialogs --disable-session-crashed-bubble --disable-infobars \
  --disable-pinch --overscroll-history-navigation=0 \
  --autoplay-policy=no-user-gesture-required \
  --check-for-update-interval=31536000 \
  https://pump.example.com/gym/; sleep 2; done'
```

`--autoplay-policy` lets the rest-timer beep play even when the first tap of
the session wasn't on the page.

**Signing in.** PUMP has no auth of its own; the gateway's auth proxy fronts
it. Plug in a USB keyboard once, sign in with "remember me", and unplug it. The
Chromium profile persists the session. If it ever expires (the proxy's
remember-me lifetime), the page shows the login screen until you sign in again.

## Panel power: off when the gym is empty

The screen follows Home Assistant's gym state (`input_boolean.gym`), not the
page. Leave the PC running all the time; only the panel is switched, so waking
is instant.

1. **On the kiosk:** expose a switch to Home Assistant that runs
   `swaymsg 'output * power on'` / `swaymsg 'output * power off'` (sway ≥ 1.8;
   older releases call it `dpms`), with its state read back from
   `swaymsg -t get_outputs`. Either use a Linux Home Assistant agent with
   custom MQTT commands (e.g. go-hass-agent), or a small MQTT loop as the kiosk
   user:

   ```sh
   mosquitto_sub -h <broker> -t gym/display/set | while read -r cmd; do
     case "$cmd" in
       ON)  swaymsg 'output * power on'  ;;
       OFF) swaymsg 'output * power off' ;;
       *)   continue ;;
     esac
     mosquitto_pub -h <broker> -r -t gym/display/state -m "$cmd"
   done
   ```

   with a matching `mqtt` switch in Home Assistant (`command_topic:
   gym/display/set`, `state_topic: gym/display/state`).

2. **In Home Assistant:** an automation turns that switch on and off with
   `input_boolean.gym`:

   ```yaml
   - alias: Gym display follows the gym
     triggers:
       - trigger: state
         entity_id: input_boolean.gym
         to: ["on", "off"]
     actions:
       - action: "switch.turn_{{ trigger.to_state.state }}"
         target:
           entity_id: switch.gym_display
   ```

**Check the panel really goes dark.** Some signage monitors keep their
backlight on with a "No signal" card when the input stops. If this one does,
in order of preference:

1. `ddcutil setvcp D6 04` (DDC/CI power off), if the monitor supports DDC/CI.
2. Black instead of off: move Chromium to sway's scratchpad
   (`swaymsg '[app_id="chromium"] move scratchpad'`) over the black background,
   and `scratchpad show` it back on wake.
3. A smart plug on the monitor, once you've confirmed the monitor powers back
   on by itself when AC returns.

## Dependencies

The screen needs the cluster, the auth proxy and the gateway, the same as a
phone. Switching the panel also needs Home Assistant, the MQTT broker, and
whatever sets `input_boolean.gym`. If PUMP is down, the page shows the
browser's error until it's back; `keepOpen` reconnects its live streams when it
is.

## Status

- **`/gym/` page:** built and verified in headless Chrome at 1920×1080 with
  touch emulation, on a copy of the production database. Verified: plan
  loading, keypad entry, Log set, rest timer (Go, overtime, reload),
  next-set card, session complete and RPE save, current-exercise tracking,
  the picker drawer, the progress charts in each moment, standby, and
  self-reload on deploy.
- **Exercise context API:** checked against the Stats page's own functions on
  the same production copy. Records, trend, muscle sets and recovery agree for
  every trained exercise. The progress charts use it.
- **Kiosk PC and panel power:** not yet set up. The hardware isn't chosen, and
  the DPMS behaviour of this monitor hasn't been checked.
