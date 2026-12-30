package voice

import (
	"regexp"
	"strconv"
	"strings"
)

var (
	reClock    = regexp.MustCompile(`\b(\d{1,2}):([0-5]\d)\b`)
	reSetDot   = regexp.MustCompile(`\bset (\d{1,2})[.,](\d+)\b`) // whisper's "Set 2.10 reps"
	reDecimal  = regexp.MustCompile(`(\d)\.(\d)`)
	reDigitLtr = regexp.MustCompile(`(\d)([a-z])`)
	reLtrDigit = regexp.MustCompile(`([a-z])(\d)`)
	reNonWord  = regexp.MustCompile(`[^a-z0-9\x00]+`)

	phrases = []struct{ from, to string }{
		{"a minute and a half", "90 seconds"},
		{"minute and a half", "90 seconds"},
		{"half a minute", "30 seconds"},
		{"a minute", "1 minute"},
		{"a couple of minutes", "2 minutes"},
		{"a couple minutes", "2 minutes"},
		{"thank you", "thanks"},
	}
)

// Words the transcript may carry around the command: the wake word itself
// (and whisper's near-misses of it), fillers, politeness.
var (
	leadStrip  = map[string]bool{"pump": true, "pumps": true, "bump": true, "pomp": true, "hey": true, "ok": true, "okay": true, "um": true, "uh": true, "so": true, "and": true, "yeah": true, "alright": true, "oh": true}
	trailStrip = map[string]bool{"please": true, "thanks": true, "now": true}
)

// normalize lower-cases a transcript, flattens punctuation, rewrites number
// words as digits ("one thirty five" → "135") and strips the wake word and
// fillers. The result is single-space separated, e.g. "135 for 8".
func normalize(text string) string {
	s := strings.ToLower(text)
	s = reClock.ReplaceAllStringFunc(s, func(m string) string {
		p := reClock.FindStringSubmatch(m)
		mm, _ := strconv.Atoi(p[1])
		ss, _ := strconv.Atoi(p[2])
		return strconv.Itoa(mm*60+ss) + " seconds"
	})
	s = reSetDot.ReplaceAllString(s, "set $1 $2")
	s = reDecimal.ReplaceAllString(s, "$1\x00$2") // keep "12.5" through the punctuation pass
	s = reNonWord.ReplaceAllString(s, " ")
	s = strings.ReplaceAll(s, "\x00", ".")
	s = reDigitLtr.ReplaceAllString(s, "$1 $2") // "135lbs", "135x8"
	s = reLtrDigit.ReplaceAllString(s, "$1 $2")
	s = " " + strings.Join(strings.Fields(s), " ") + " "
	for _, p := range phrases {
		s = strings.ReplaceAll(s, " "+p.from+" ", " "+p.to+" ")
	}
	toks := wordsToDigits(strings.Fields(s))
	for len(toks) > 1 && leadStrip[toks[0]] {
		toks = toks[1:]
	}
	if len(toks) == 1 && leadStrip[toks[0]] {
		return ""
	}
	for len(toks) > 1 && trailStrip[toks[len(toks)-1]] {
		toks = toks[:len(toks)-1]
	}
	if len(toks) == 1 && trailStrip[toks[0]] {
		return ""
	}
	return strings.Join(toks, " ")
}

var (
	unitWords = map[string]int{
		"zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5,
		"six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
		"eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14,
		"fifteen": 15, "sixteen": 16, "seventeen": 17, "eighteen": 18,
		"nineteen": 19,
	}
	tensWords = map[string]int{
		"twenty": 20, "thirty": 30, "forty": 40, "fourty": 40, "fifty": 50,
		"sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
	}
)

type numKind int

const (
	kDigit   numKind = iota // written as digits by the transcriber
	kSmall                  // 0–19 word
	kTens                   // 20–99 word(s)
	kOh                     // "oh five" → 05
	kHundred                // already a hundreds value
)

type group struct {
	v    float64
	kind numKind
}

func isDigits(t string) bool {
	_, err := strconv.ParseFloat(t, 64)
	return err == nil && t[0] >= '0' && t[0] <= '9'
}

func unit19(t string) (int, bool) {
	v, ok := unitWords[t]
	return v, ok && v >= 1 && v <= 9
}

func startsNumber(toks []string, i int) bool {
	t := toks[i]
	if isDigits(t) {
		return true
	}
	if _, ok := unitWords[t]; ok {
		return true
	}
	if _, ok := tensWords[t]; ok {
		return true
	}
	return t == "a" && i+1 < len(toks) && toks[i+1] == "hundred"
}

// wordsToDigits rewrites every run of number words as digits.
func wordsToDigits(toks []string) []string {
	var out []string
	for i := 0; i < len(toks); {
		if !startsNumber(toks, i) {
			out = append(out, toks[i])
			i++
			continue
		}
		// "set two ten reps" is set 2, ten reps — not 210.
		noMergeFirst := i > 0 && (toks[i-1] == "set" || toks[i-1] == "number")
		groups, next := parseRun(toks, i)
		for _, g := range mergeGroups(groups, noMergeFirst) {
			out = append(out, strconv.FormatFloat(g.v, 'f', -1, 64))
		}
		i = next
	}
	return out
}

// parseRun reads one run of number words/digits starting at i.
func parseRun(toks []string, i int) ([]group, int) {
	var gs []group
	n := len(toks)
	word := func(j int) (group, int, bool) { // a 0–99 word group at j
		if j >= n {
			return group{}, j, false
		}
		if v, ok := tensWords[toks[j]]; ok {
			if j+1 < n {
				if u, ok := unit19(toks[j+1]); ok {
					return group{float64(v + u), kTens}, j + 2, true
				}
			}
			return group{float64(v), kTens}, j + 1, true
		}
		if v, ok := unitWords[toks[j]]; ok {
			return group{float64(v), kSmall}, j + 1, true
		}
		return group{}, j, false
	}
	for i < n {
		t := toks[i]
		last := len(gs) - 1
		switch {
		case isDigits(t):
			f, _ := strconv.ParseFloat(t, 64)
			gs = append(gs, group{f, kDigit})
			i++
		case t == "a" && i+1 < n && toks[i+1] == "hundred" && len(gs) == 0:
			gs = append(gs, group{1, kSmall})
			i++
		case t == "hundred" && last >= 0 && gs[last].kind != kHundred:
			gs[last].v *= 100
			gs[last].kind = kHundred
			i++
			j := i
			if j < n && toks[j] == "and" {
				j++
			}
			if g, nj, ok := word(j); ok {
				gs[last].v += g.v
				i = nj
			}
		case (t == "oh" || t == "o") && last >= 0 && i+1 < n:
			u, ok := unit19(toks[i+1])
			if !ok {
				return gs, i
			}
			gs = append(gs, group{float64(u), kOh})
			i += 2
		case t == "point" && last >= 0 && i+1 < n:
			var frac strings.Builder
			j := i + 1
			for j < n {
				if v, ok := unitWords[toks[j]]; ok && v <= 9 {
					frac.WriteString(strconv.Itoa(v))
				} else if isDigits(toks[j]) && !strings.Contains(toks[j], ".") {
					frac.WriteString(toks[j])
				} else {
					break
				}
				j++
			}
			if frac.Len() == 0 {
				return gs, i
			}
			whole := strconv.FormatFloat(gs[last].v, 'f', -1, 64)
			gs[last].v, _ = strconv.ParseFloat(whole+"."+frac.String(), 64)
			i = j
		case t == "and" && last >= 0 && i+1 < n && (toks[i+1] == "half" || i+2 < n && toks[i+1] == "a" && toks[i+2] == "half"):
			gs[last].v += 0.5
			if toks[i+1] == "half" {
				i += 2
			} else {
				i += 3
			}
		default:
			g, nj, ok := word(i)
			if !ok {
				return gs, i
			}
			gs = append(gs, g)
			i = nj
		}
	}
	return gs, i
}

// mergeGroups applies the gym shorthand for weights: "one thirty five" →
// 135, "two twenty five" → 225, "one oh five" → 105, "one fifteen" → 115.
func mergeGroups(gs []group, noMergeFirst bool) []group {
	var out []group
	for i := 0; i < len(gs); i++ {
		g := gs[i]
		if i+1 < len(gs) && !(i == 0 && noMergeFirst) &&
			g.kind == kSmall && g.v >= 1 && g.v <= 9 && g.v == float64(int(g.v)) {
			nx := gs[i+1]
			if nx.kind == kTens || nx.kind == kOh || nx.kind == kSmall && nx.v >= 10 {
				out = append(out, group{g.v*100 + nx.v, kHundred})
				i++
				continue
			}
		}
		out = append(out, g)
	}
	return out
}
