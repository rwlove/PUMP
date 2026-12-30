// Package voice turns a spoken gym command ("pump, 135 for 8") into a
// structured Intent for the /gym/ kiosk, and runs the wake → listen →
// transcribe session behind GET /api/voice.
//
// The server never acts on an Intent. The kiosk page carries it out through
// the same functions a tap uses, so every guard, autosave and undo path
// applies unchanged.
package voice

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Intent kinds.
const (
	KindLogSet       = "log_set"       // log the next set: weight/reps/num optional
	KindAddSet       = "add_set"       // append a new row to the current exercise
	KindEditSet      = "edit_set"      // change set N (-1 = last logged)
	KindDeleteLast   = "delete_last"   // delete the last logged set
	KindAddExercise  = "add_exercise"  // add an exercise from the catalog
	KindRest         = "rest"          // start the rest timer (secs 0 = default)
	KindRestSkip     = "rest_skip"     // stop the rest timer
	KindRestAdjust   = "rest_adjust"   // add/remove delta seconds
	KindVoltraLoad   = "voltra_load"   // load the Voltra (lb 0 = the row's weight)
	KindVoltraUnload = "voltra_unload" // release the Voltra load
	KindUndo         = "undo"          // reverse the last voice command
	KindCancel       = "cancel"        // dismiss without doing anything
	KindUnknown      = "unknown"       // nothing understood: change nothing
)

// Intent is one parsed command. Weight and Reps are set only when the phrase
// named them ("135 for 8", "10 reps"). Num is a single unlabelled number
// ("pump, 8"), which the page resolves against the row: whichever of weight
// or reps it is closer to.
type Intent struct {
	Kind       string   `json:"kind"`
	Text       string   `json:"text"`
	Set        int      `json:"set,omitempty"`
	Weight     *float64 `json:"weight,omitempty"`
	Reps       *int     `json:"reps,omitempty"`
	Num        *float64 `json:"num,omitempty"`
	Secs       int      `json:"secs,omitempty"`
	Delta      int      `json:"delta,omitempty"`
	LB         int      `json:"lb,omitempty"`
	Candidates []Match  `json:"candidates,omitempty"`
	// Sure is set on add_exercise when the top candidate is clearly the one
	// meant; otherwise the page asks "Did you mean…".
	Sure bool `json:"sure,omitempty"`
}

// Match is one catalog candidate for add_exercise.
type Match struct {
	Name  string  `json:"name"`
	Score float64 `json:"score"`
}

// Sanity bounds. A transcript outside them is a mishearing, not a set.
const (
	maxWeight  = 2000
	maxReps    = 200
	maxSetNum  = 30
	maxRestSec = 600
)

// Parse maps a transcript to an Intent. names is the exercise catalog, used
// only for add_exercise.
func Parse(text string, names []string) Intent {
	s := normalize(text)
	in := Intent{Kind: KindUnknown, Text: strings.TrimSpace(text)}
	if s == "" {
		return in
	}
	for _, r := range rules {
		if m := r.re.FindStringSubmatch(s); m != nil {
			if out, ok := r.fn(m, names); ok {
				out.Text = in.Text
				return out
			}
		}
	}
	return in
}

type rule struct {
	re *regexp.Regexp
	fn func(m []string, names []string) (Intent, bool)
}

func simple(kind string) func([]string, []string) (Intent, bool) {
	return func([]string, []string) (Intent, bool) { return Intent{Kind: kind}, true }
}

const (
	num   = `(\d+(?:\.\d+)?)`
	secU  = `(?:seconds?|secs?)`
	minU  = `(?:minutes?|mins?)`
	timeU = `(seconds?|secs?|minutes?|mins?)`
)

// rules are tried in order; the first match that also validates wins. Order
// matters where phrasings overlap ("add 30" is rest, "add a set" is a row,
// "add incline bench" is an exercise).
var rules = []rule{
	{rx(`^(?:cancel|never ?mind|forget it|nothing|stop listening|no)$`), simple(KindCancel)},
	{rx(`^(?:undo|undo (?:that|it|the last one)|go back|take (?:that|it) back|scratch that|oops)$`), simple(KindUndo)},
	{rx(`^(?:delete|remove|drop|clear|erase) (?:the )?(?:last|that)(?: set)?$`), simple(KindDeleteLast)},

	{rx(`^(?:skip|stop|end|cancel|kill|clear)(?: the)?(?: rest)?(?: timer)?$|^skip rest$|^(?:i m ready|ready|let s go|lets go)$`),
		simple(KindRestSkip)},

	{rx(`^(?:unload|release|deload)(?: it| the voltra| voltra)?$|^(?:voltra|load) off$|^drop the load$`), simple(KindVoltraUnload)},
	{rx(`^(?:voltra )?load(?: it| up| the voltra| voltra)?(?: (?:to |at )?` + num + `(?: ?(?:pounds?|lbs?))?)?$|^voltra (?:to |at )?` + num + `(?: ?(?:pounds?|lbs?))?$`),
		func(m []string, _ []string) (Intent, bool) {
			v := m[1]
			if v == "" {
				v = m[2]
			}
			if v == "" {
				return Intent{Kind: KindVoltraLoad}, true
			}
			f, _ := strconv.ParseFloat(v, 64)
			// The Voltra steps in whole pounds; a fraction is a mishearing.
			if f != float64(int(f)) || f < 1 || f > 200 {
				return Intent{}, false
			}
			return Intent{Kind: KindVoltraLoad, LB: int(f)}, true
		}},

	{rx(`^(?:add|plus|give me|another)(?: an?)? ` + num + `(?: more)?(?: ` + timeU + `)?(?: more)?(?: of)?(?: rest)?$|^` + num + ` more ` + timeU + `$`),
		func(m []string, _ []string) (Intent, bool) {
			v, u := m[1], m[2]
			if v == "" {
				v, u = m[3], m[4]
			}
			d, ok := seconds(v, u)
			return Intent{Kind: KindRestAdjust, Delta: d}, ok
		}},
	{rx(`^(?:minus|subtract|take off|take away|less|cut|remove) ` + num + `(?: ` + timeU + `)?$`),
		func(m []string, _ []string) (Intent, bool) {
			d, ok := seconds(m[1], m[2])
			return Intent{Kind: KindRestAdjust, Delta: -d}, ok
		}},
	{rx(`^(?:start )?(?:the )?(?:rest|timer|rest timer)(?: for)?(?: ` + num + `(?: ` + timeU + `)?)?$|^` + num + `(?: ` + timeU + `)?(?: of)? rest$`),
		func(m []string, _ []string) (Intent, bool) {
			v, u := m[1], m[2]
			if v == "" {
				v, u = m[3], m[4]
			}
			if v == "" {
				return Intent{Kind: KindRest}, true
			}
			if u == "" {
				// "rest 2" means minutes; "rest 90" means seconds.
				if f, _ := strconv.ParseFloat(v, 64); f <= 10 {
					u = "minutes"
				}
			}
			d, ok := seconds(v, u)
			return Intent{Kind: KindRest, Secs: d}, ok
		}},

	{rx(`^(?:add|another|1 more|new|start)(?: a| another| 1 more| new)? set$|^(?:1 more|another)$`), simple(KindAddSet)},

	{rx(`^(?:change|fix|edit|make|update|correct)?(?: the)? ?(?:set|number) (\d+|last|first)(?: to| should be| was| is| as| at)? (.+)$`),
		func(m []string, _ []string) (Intent, bool) {
			n := -1
			switch m[1] {
			case "last":
			case "first":
				n = 1
			default:
				n, _ = strconv.Atoi(m[1])
				if n < 1 || n > maxSetNum {
					return Intent{}, false
				}
			}
			in := Intent{Kind: KindEditSet, Set: n}
			return in, values(m[2], &in)
		}},
	{rx(`^(?:change|fix|edit|make|update|correct) (?:the )?(?:last|that)(?: set| one)?(?: to| should be| was| is)? (.+)$`),
		func(m []string, _ []string) (Intent, bool) {
			in := Intent{Kind: KindEditSet, Set: -1}
			return in, values(m[1], &in)
		}},

	{rx(`^(?:log|record|enter|save|confirm)(?: it| that| this| the set| set| this set)?$|^(?:done|got it|finished|that s it|check|logged|good|same|same again|did it|complete)$`),
		simple(KindLogSet)},
	{rx(`^(?:log|record|enter|save|did|i did|got|that was)(?: it| that| a set of| set)?(?: at| for)? (.+)$`),
		func(m []string, _ []string) (Intent, bool) {
			in := Intent{Kind: KindLogSet}
			return in, values(m[1], &in)
		}},

	// "at" is whisper's frequent mishearing of a clipped "add".
	{rx(`^(?:add|at|start|do|switch to|go to|next(?: exercise)?|let s do|lets do|now)(?: an?| the| some| exercise)* (.+)$`),
		func(m []string, names []string) (Intent, bool) {
			c := matchExercise(m[1], names)
			if len(c) == 0 {
				return Intent{}, false
			}
			sure := c[0].Score >= 0.8 && (len(c) == 1 || c[0].Score-c[1].Score >= 0.15)
			return Intent{Kind: KindAddExercise, Candidates: c, Sure: sure}, true
		}},

	// Bare values: "135 for 8", "10 reps", "8".
	{rx(`^(.+)$`), func(m []string, _ []string) (Intent, bool) {
		in := Intent{Kind: KindLogSet}
		return in, values(m[1], &in)
	}},
	// A bare exercise name, when it clearly is one ("hammer curls").
	{rx(`^(.+)$`), func(m []string, names []string) (Intent, bool) {
		c := matchExercise(m[1], names)
		if len(c) == 0 || c[0].Score < 0.8 || len(c) > 1 && c[0].Score-c[1].Score < 0.15 {
			return Intent{}, false
		}
		return Intent{Kind: KindAddExercise, Candidates: c[:1], Sure: true}, true
	}},
}

func rx(s string) *regexp.Regexp { return regexp.MustCompile(s) }

// seconds converts a duration phrase. A missing unit means seconds.
func seconds(v, unit string) (int, bool) {
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		return 0, false
	}
	if strings.HasPrefix(unit, "m") {
		f *= 60
	}
	d := int(f + 0.5)
	return d, d > 0 && d <= maxRestSec
}

const (
	wU = `(?: ?(?:pounds?|lbs?|lb))`
	rU = `(?: ?(?:reps?|repetitions|times))`
)

var (
	// "135 for 8", "135 pounds for 8 reps", "135 x 8", "135 8", and whisper's
	// "135 4 8" where it heard "for" as a digit.
	reWR = rx(`^` + num + wU + `?(?: (?:for|x|times|by|4))? (\d+)` + rU + `?$`)
	// "8 reps at 135", "8 at 135".
	reRW = rx(`^(\d+)` + rU + `? (?:at|with|of|on) ` + num + wU + `?$`)
	reR  = rx(`^(?:reps? )?(\d+)` + rU + `$|^reps? (\d+)$`)
	reW  = rx(`^(?:weight |pounds )?` + num + wU + `$|^weight ` + num + `$`)
	reN  = rx(`^` + num + `$`)
)

// values fills Weight/Reps/Num from a values phrase.
func values(s string, in *Intent) bool {
	s = strings.TrimSpace(s)
	setW := func(v string) bool {
		f, err := strconv.ParseFloat(v, 64)
		if err != nil || f < 0 || f > maxWeight {
			return false
		}
		in.Weight = &f
		return true
	}
	setR := func(v string) bool {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 || n > maxReps {
			return false
		}
		in.Reps = &n
		return true
	}
	if m := reWR.FindStringSubmatch(s); m != nil {
		return setW(m[1]) && setR(m[2])
	}
	if m := reRW.FindStringSubmatch(s); m != nil {
		return setR(m[1]) && setW(m[2])
	}
	if m := reR.FindStringSubmatch(s); m != nil {
		v := m[1]
		if v == "" {
			v = m[2]
		}
		return setR(v)
	}
	if m := reW.FindStringSubmatch(s); m != nil {
		v := m[1]
		if v == "" {
			v = m[2]
		}
		return setW(v)
	}
	if m := reN.FindStringSubmatch(s); m != nil {
		f, err := strconv.ParseFloat(m[1], 64)
		if err != nil || f < 0 || f > maxWeight {
			return false
		}
		in.Num = &f
		return true
	}
	return false
}

// ---- exercise matching ----

var nameStop = map[string]bool{"the": true, "a": true, "an": true, "some": true, "exercise": true, "please": true}

// foldName mirrors the picker's normalizeExName (index.js): lower-case, the
// catalog's "Dumbbell"/"Dumbell" spellings folded, punctuation to spaces.
func foldName(s string) string {
	s = strings.ToLower(s)
	s = strings.ReplaceAll(s, "dumbbell", "dumbell")
	return strings.Join(strings.FieldsFunc(s, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9')
	}), " ")
}

func nameTokens(s string) []string {
	var out []string
	for _, t := range strings.Fields(foldName(s)) {
		if nameStop[t] {
			continue
		}
		// Plurals: "curls" ≈ "curl", "presses" ≈ "press".
		if len(t) > 4 && strings.HasSuffix(t, "es") && strings.HasSuffix(t[:len(t)-2], "s") {
			t = t[:len(t)-2]
		} else if len(t) > 3 && strings.HasSuffix(t, "s") && !strings.HasSuffix(t, "ss") {
			t = t[:len(t)-1]
		}
		out = append(out, t)
	}
	return out
}

// matchExercise scores every catalog name against the spoken one (Dice
// coefficient over tokens, a token matching at edit distance ≤1 when it is
// long enough for that to be a mishearing rather than a different word) and
// returns the best three at ≥0.5.
func matchExercise(spoken string, names []string) []Match {
	st := nameTokens(spoken)
	if len(st) == 0 {
		return nil
	}
	var out []Match
	for _, name := range names {
		nt := nameTokens(name)
		if len(nt) == 0 {
			continue
		}
		var score float64
		// "lat pull down" is "Lat Pulldown": compare with the spaces gone too.
		if strings.Join(st, "") == strings.Join(nt, "") {
			score = 1
		} else {
			used := make([]bool, len(nt))
			hits := 0
			for _, a := range st {
				for j, b := range nt {
					if !used[j] && tokenEq(a, b) {
						used[j] = true
						hits++
						break
					}
				}
			}
			score = 2 * float64(hits) / float64(len(st)+len(nt))
		}
		if score >= 0.5 {
			out = append(out, Match{Name: name, Score: float64(int(score*100+0.5)) / 100})
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Score != out[j].Score {
			return out[i].Score > out[j].Score
		}
		return len(out[i].Name) < len(out[j].Name)
	})
	if len(out) > 3 {
		out = out[:3]
	}
	return out
}

func tokenEq(a, b string) bool {
	if a == b {
		return true
	}
	if len(a) < 5 || len(b) < 5 {
		return false
	}
	return editDistance(a, b) <= 1
}

// editDistance is the optimal-string-alignment distance: Levenshtein plus
// adjacent transpositions, so "deadlfit" is one edit from "deadlift".
func editDistance(a, b string) int {
	d := make([][]int, len(a)+1)
	for i := range d {
		d[i] = make([]int, len(b)+1)
		d[i][0] = i
	}
	for j := range d[0] {
		d[0][j] = j
	}
	for i := 1; i <= len(a); i++ {
		for j := 1; j <= len(b); j++ {
			c := 1
			if a[i-1] == b[j-1] {
				c = 0
			}
			d[i][j] = min(d[i-1][j]+1, d[i][j-1]+1, d[i-1][j-1]+c)
			if i > 1 && j > 1 && a[i-1] == b[j-2] && a[i-2] == b[j-1] {
				d[i][j] = min(d[i][j], d[i-2][j-2]+1)
			}
		}
	}
	return d[len(a)][len(b)]
}
