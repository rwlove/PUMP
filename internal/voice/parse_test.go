package voice

import (
	"fmt"
	"testing"
)

var catalog = []string{
	"Bench Press", "Incline Dumbbell Press", "Incline Bench Press",
	"Dumbell Curl", "Hammer Curl", "Lat Pulldown", "Seated Cable Row",
	"Squat", "Romanian Deadlift", "Unilateral Cable Lateral Raise",
	"Face Pull", "Leg Press",
}

func f(v float64) *float64 { return &v }
func i(v int) *int         { return &v }

// sig flattens an Intent into a comparable string.
func sig(in Intent) string {
	s := in.Kind
	if in.Set != 0 {
		s += fmt.Sprintf(" set=%d", in.Set)
	}
	if in.Weight != nil {
		s += fmt.Sprintf(" w=%g", *in.Weight)
	}
	if in.Reps != nil {
		s += fmt.Sprintf(" r=%d", *in.Reps)
	}
	if in.Num != nil {
		s += fmt.Sprintf(" n=%g", *in.Num)
	}
	if in.Secs != 0 {
		s += fmt.Sprintf(" secs=%d", in.Secs)
	}
	if in.Delta != 0 {
		s += fmt.Sprintf(" delta=%d", in.Delta)
	}
	if in.LB != 0 {
		s += fmt.Sprintf(" lb=%d", in.LB)
	}
	if len(in.Candidates) > 0 {
		s += " ex=" + in.Candidates[0].Name
		if in.Sure {
			s += " sure"
		}
	}
	return s
}

func TestParse(t *testing.T) {
	cases := []struct{ in, want string }{
		// log_set: weight for reps, in every shape the transcriber produces
		{"Pump, 135 for 8.", "log_set w=135 r=8"},
		{"pump one thirty five for eight", "log_set w=135 r=8"},
		{"One thirty-five for eight.", "log_set w=135 r=8"},
		{"135 x 8", "log_set w=135 r=8"},
		{"135x8", "log_set w=135 r=8"},
		{"135 by 8", "log_set w=135 r=8"},
		{"135 times 8", "log_set w=135 r=8"},
		{"135 pounds for 8 reps", "log_set w=135 r=8"},
		{"135 lbs for 8", "log_set w=135 r=8"},
		{"135 4 8", "log_set w=135 r=8"},
		{"one thirty five four eight", "log_set w=135 r=8"},
		{"135 8", "log_set w=135 r=8"},
		{"two twenty five for five", "log_set w=225 r=5"},
		{"a hundred and five for ten", "log_set w=105 r=10"},
		{"one hundred five for ten", "log_set w=105 r=10"},
		{"one oh five for ten", "log_set w=105 r=10"},
		{"one fifteen for twelve", "log_set w=115 r=12"},
		{"ninety five for twelve", "log_set w=95 r=12"},
		{"forty-five for 12", "log_set w=45 r=12"},
		{"twelve and a half for fifteen", "log_set w=12.5 r=15"},
		{"twelve point five for fifteen", "log_set w=12.5 r=15"},
		{"12.5 for 15", "log_set w=12.5 r=15"},
		{"8 reps at 135", "log_set w=135 r=8"},
		{"eight at one thirty five", "log_set w=135 r=8"},
		{"10 reps", "log_set r=10"},
		{"ten reps", "log_set r=10"},
		{"reps 10", "log_set r=10"},
		{"140 pounds", "log_set w=140"},
		{"weight 140", "log_set w=140"},
		{"8", "log_set n=8"},
		{"pump eight", "log_set n=8"},
		{"log it", "log_set"},
		{"Log the set.", "log_set"},
		{"done", "log_set"},
		{"Done.", "log_set"},
		{"got it", "log_set"},
		{"that's it", "log_set"},
		{"same again", "log_set"},
		{"log 135 for 8", "log_set w=135 r=8"},
		{"did 8 reps", "log_set r=8"},
		{"I did 10", "log_set n=10"},
		{"okay pump 135 for 8 please", "log_set w=135 r=8"},

		// add_set
		{"add a set", "add_set"},
		{"another set", "add_set"},
		{"one more set", "add_set"},
		{"new set", "add_set"},
		{"one more", "add_set"},

		// edit_set
		{"set 2 ten reps", "edit_set set=2 r=10"},
		{"set two ten reps", "edit_set set=2 r=10"},
		{"set two, ten reps", "edit_set set=2 r=10"},
		{"Set 2.10 reps", "edit_set set=2 r=10"},
		{"Set 2, 10 reps.", "edit_set set=2 r=10"},
		{"change set 3 to 140", "edit_set set=3 n=140"},
		{"change set 3 to 140 pounds", "edit_set set=3 w=140"},
		{"set 1 135 for 8", "edit_set set=1 w=135 r=8"},
		{"set one, one thirty five for eight", "edit_set set=1 w=135 r=8"},
		{"fix set 2 8 reps", "edit_set set=2 r=8"},
		{"set 2 was 10 reps", "edit_set set=2 r=10"},
		{"change the last set to 8 reps", "edit_set set=-1 r=8"},
		{"change last to 140", "edit_set set=-1 n=140"},
		{"set last 9 reps", "edit_set set=-1 r=9"},
		{"first set 135", "unknown"},

		// delete_last
		{"delete the last set", "delete_last"},
		{"delete last", "delete_last"},
		{"remove that set", "delete_last"},

		// rest
		{"rest", "rest"},
		{"start rest", "rest"},
		{"rest 90", "rest secs=90"},
		{"rest ninety", "rest secs=90"},
		{"rest for 90 seconds", "rest secs=90"},
		{"rest 2 minutes", "rest secs=120"},
		{"rest two minutes", "rest secs=120"},
		{"rest 2", "rest secs=120"},
		{"rest a minute", "rest secs=60"},
		{"rest a minute and a half", "rest secs=90"},
		{"rest one and a half minutes", "rest secs=90"},
		{"rest 1:30", "rest secs=90"},
		{"timer 60", "rest secs=60"},
		{"90 seconds rest", "rest secs=90"},
		{"two minutes rest", "rest secs=120"},
		{"rest 20 minutes", "unknown"},
		{"skip rest", "rest_skip"},
		{"stop the timer", "rest_skip"},
		{"skip", "rest_skip"},
		{"I'm ready", "rest_skip"},
		{"let's go", "rest_skip"},
		{"add 30", "rest_adjust delta=30"},
		{"add thirty seconds", "rest_adjust delta=30"},
		{"add a minute", "rest_adjust delta=60"},
		{"plus 15", "rest_adjust delta=15"},
		{"30 more seconds", "rest_adjust delta=30"},
		{"give me 30 more", "rest_adjust delta=30"},
		{"minus 15", "rest_adjust delta=-15"},
		{"take off 30 seconds", "rest_adjust delta=-30"},

		// voltra
		{"load 40", "voltra_load lb=40"},
		{"load forty", "voltra_load lb=40"},
		{"load 40 pounds", "voltra_load lb=40"},
		{"load to 40 lbs", "voltra_load lb=40"},
		{"voltra 40", "voltra_load lb=40"},
		{"load it", "voltra_load"},
		{"load", "voltra_load"},
		{"load 40.5", "unknown"},
		{"unload", "voltra_unload"},
		{"release", "voltra_unload"},
		{"voltra off", "voltra_unload"},
		{"drop the load", "voltra_unload"},

		// add_exercise
		{"add bench press", "add_exercise ex=Bench Press sure"},
		{"add incline dumbbell press", "add_exercise ex=Incline Dumbbell Press sure"},
		{"add incline dumbell press", "add_exercise ex=Incline Dumbbell Press sure"},
		{"add hammer curls", "add_exercise ex=Hammer Curl sure"},
		{"add lat pull down", "add_exercise ex=Lat Pulldown sure"},
		{"add lat pulldown", "add_exercise ex=Lat Pulldown sure"},
		{"switch to face pulls", "add_exercise ex=Face Pull sure"},
		{"next exercise squat", "add_exercise ex=Squat sure"},
		{"add the leg press", "add_exercise ex=Leg Press sure"},
		{"add romanian deadlifts", "add_exercise ex=Romanian Deadlift sure"},
		{"add romanian deadlfit", "add_exercise ex=Romanian Deadlift sure"},
		{"add incline press", "add_exercise ex=Incline Bench Press"},
		{"add curl", "add_exercise ex=Hammer Curl"},
		{"add underwater basket weaving", "unknown"},
		{"at Hammer Curls.", "add_exercise ex=Hammer Curl sure"},
		{"hammer curls", "add_exercise ex=Hammer Curl sure"},
		{"incline press", "unknown"},
		{"at 135", "unknown"},

		// undo / cancel
		{"undo", "undo"},
		{"Undo that.", "undo"},
		{"scratch that", "undo"},
		{"go back", "undo"},
		{"cancel", "cancel"},
		{"never mind", "cancel"},
		{"nevermind", "cancel"},

		// noise and whisper hallucinations change nothing
		{"", "unknown"},
		{"pump", "unknown"},
		{"Pump.", "unknown"},
		{"Thank you.", "unknown"},
		{"thanks for watching", "unknown"},
		{"you", "unknown"},
		{"pump it up", "unknown"},
		{"bump", "unknown"},
		{"what time is it", "unknown"},
		{"9000 for 8", "unknown"},
		{"135 for 900", "unknown"},
		{"set 40 10 reps", "unknown"},
	}
	for _, c := range cases {
		got := sig(Parse(c.in, catalog))
		if got != c.want {
			t.Errorf("Parse(%q) = %q, want %q (normalized %q)", c.in, got, c.want, normalize(c.in))
		}
	}
}

func TestParseKeepsText(t *testing.T) {
	in := Parse("  Pump, 135 for 8. ", catalog)
	if in.Text != "Pump, 135 for 8." {
		t.Fatalf("Text = %q", in.Text)
	}
}

func TestMatchExerciseCandidates(t *testing.T) {
	c := matchExercise("incline press", catalog)
	if len(c) < 2 {
		t.Fatalf("want ≥2 candidates for an ambiguous name, got %v", c)
	}
	if len(matchExercise("press", catalog)) > 3 {
		t.Fatal("candidates must be capped at 3")
	}
}
